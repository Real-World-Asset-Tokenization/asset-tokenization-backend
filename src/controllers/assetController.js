import { syncAllWithChain } from "../services/chainSyncService.js";
import crypto from "crypto";
import axios from "axios";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";

import { Asset } from "../models/Asset.js";
import User from "../models/User.js";
import DocumentHash from "../models/DocumentHash.js";
import aiService from "../services/aiService.js";
import b2Service from "../services/b2Service.js";
import blockchainService from "../services/blockchainService.js";
import { VerifiedAssetService } from "../services/verifiedAssetService.js";
import blockchainReconciler from "../services/blockchainReconciliationService.js";
import { asString, escapeRegex } from "../config/security.js";
import notificationService from "../services/notificationService.js";
import spvService from "../services/spvService.js";
import ownershipTransferService from "../services/ownershipTransferService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to resolve a stored file reference (b2://, http(s), legacy path)
// into a client-usable URL.
const resolveFileUrl = (value) => b2Service.resolveStoredUrl(value);

// Resolve all file references on an asset object in place.
const resolveAssetFileUrls = async (assetObj) => {
  if (!assetObj) return assetObj;

  if (assetObj.document) {
    assetObj.document = await resolveFileUrl(assetObj.document);
  }

  if (assetObj.documents) {
    for (const key of Object.keys(assetObj.documents)) {
      const doc = assetObj.documents[key];
      if (doc?.url) {
        doc.url = await resolveFileUrl(doc.url);
      }
    }
  }

  if (Array.isArray(assetObj.images)) {
    for (const img of assetObj.images) {
      if (img?.url) {
        img.url = await resolveFileUrl(img.url);
      }
    }
  }

  if (assetObj.imageUrl) {
    assetObj.imageUrl = await resolveFileUrl(assetObj.imageUrl);
  }

  return assetObj;
};

// The merged Asset model registers this Mongoose model.
// Use it for verification operations requiring populate(),
// findById(), and document.save().
const AssetModel = mongoose.models.Asset;

// ==========================================
// 1. UPLOAD ASSET DOCUMENTS
// ==========================================
export async function uploadAsset(req, res) {
  try {
    const { assetName, assetType, valuation, currency, location, latitude, longitude, address, landSize } = req.body;
    const userId = req.user.userId;

    const user = await User.findById(userId);

    if (!user || !user.isVerified) {
      return res.status(400).json({
        success: false,
        message: "User must be verified before uploading assets",
      });
    }

    const documents = {
      deed: null,
      surveyPlan: null,
      extracts: null,
      priorDeeds: null,
      certificates: null,
    };

    const fileFields = [
      "deed",
      "surveyPlan",
      "extracts",
      "priorDeeds",
      "certificates",
    ];

    for (const field of fileFields) {
      const file = req.files?.[field]?.[0];

      if (file) {
        documents[field] = {
          url: file.b2Url,
          publicId: file.b2Key,
        };
      }
    }

    // Legacy single-document support.
    const legacyFile =
      req.files?.document?.[0] || req.file;

    if (legacyFile && !documents.deed) {
      documents.deed = {
        url: legacyFile.b2Url,
        publicId: legacyFile.b2Key,
      };
    }

    if (!documents.deed || !documents.surveyPlan) {
      return res.status(400).json({
        success: false,
        message: "Deed and Survey Plan are required",
      });
    }

    // Handle asset images (up to 5)
    const images = [];
    const imageFiles = req.files?.images || [];
    const maxImages = 5;

    for (let i = 0; i < Math.min(imageFiles.length, maxImages); i++) {
      const file = imageFiles[i];
      if (file) {
        images.push({
          url: file.b2Url,
          publicId: file.b2Key,
        });
      }
    }

    // Use the first image as the main imageUrl for compatibility
    const mainImageUrl = images.length > 0 ? images[0].url : "";

    const landSizeNum = landSize === undefined || landSize === "" ? null : Number(landSize);
    if (landSizeNum !== null && (!Number.isFinite(landSizeNum) || landSizeNum < 0)) {
      return res.status(400).json({
        success: false,
        message: "Land size must be a non-negative number",
      });
    }

    // Generate required fields with defaults
    const assetIdNumber = Date.now() % 1000000; // Simple numeric ID
    const totalSharesVal = Number(req.body.totalShares) || 1;
    const valuationNum = Number(valuation) || 0;
    const sharePrice = totalSharesVal > 0 ? valuationNum / totalSharesVal : 0;

    const asset = await AssetModel.create({
      assetId: assetIdNumber,
      ownerId: userId,
      assetName,
      name: assetName,
      // Dashboard subtypes (commercial / villa / land) are real estate; keep the chosen subtype as propertyType.
      assetType: ["commercial", "villa", "land"].includes(assetType) ? "real_estate" : assetType,
      propertyType: assetType,
      location: location || "Unknown",
      landSize: landSizeNum,
      coordinates: {
        latitude: latitude ? Number(latitude) : null,
        longitude: longitude ? Number(longitude) : null,
        address: address || "",
      },
      document: documents.deed.url,
      documentPublicId: documents.deed.publicId,
      documents,
      images,
      imageUrl: mainImageUrl,
      valuation: valuationNum,
      valuationLKR: valuationNum,
      currency: currency || "LKR",
      verificationStatus: "pending",
      status: "Pending",
      issuerWallet: req.body.issuerWallet || user.walletAddress || "0x0000000000000000000000000000000000000000",
      symbol: req.body.symbol || assetName.substring(0, 4).toUpperCase(),
      totalShares: totalSharesVal,
      sharePriceLKR: sharePrice,
      metadataURI: req.body.metadataURI || `ipfs://placeholder-${assetIdNumber}`,
      documentHash:
        "0x" +
        crypto
          .createHash("sha256")
          .update(
            `${userId}-${Date.now()}-${assetName}`
          )
          .digest("hex"),
    });

    // Kick off automated per-document verification in the background
    autoVerifyAssetDocuments(asset).catch((err) =>
      console.error(`[AutoVerify] Asset ${asset._id} failed:`, err)
    );

    return res.status(201).json({
      success: true,
      message: "Asset documents uploaded successfully. Automated document verification is running in the background.",
      data: {
        assetId: asset._id,
        assetName: asset.assetName,
        assetType: asset.assetType,
        landSize: asset.landSize,
        valuation: asset.valuation,
        currency: asset.currency,
        verificationStatus: asset.verificationStatus,
        documents: Object.fromEntries(
          Object.entries(documents).map(([key, value]) => [
            key,
            Boolean(value),
          ])
        ),
        images: await Promise.all(images.map(img => resolveFileUrl(img.url))),
        coordinates: asset.coordinates,
      },
    });
  } catch (error) {
    console.error("Upload asset error:", error);

    return res.status(500).json({
      success: false,
      message: "Error uploading asset",
      error: error.message,
    });
  }
}

// ==========================================
// 2. RE-UPLOAD ASSET DOCUMENTS
// ==========================================
export async function reuploadAssetDocuments(req, res) {
  try {
    const { assetId } = req.params;
    const userId = req.user.userId;

    const asset = await AssetModel.findOne({
      _id: assetId,
      ownerId: userId,
    });

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found or you don't have permission to modify it",
      });
    }

    // Only allow re-upload if verification failed or is pending
    if (asset.verificationStatus === "approved") {
      return res.status(400).json({
        success: false,
        message: "Cannot re-upload documents for an approved asset",
      });
    }

    // Initialize documents from existing asset
    const documents = {
      deed: asset.documents?.deed || null,
      surveyPlan: asset.documents?.surveyPlan || null,
      extracts: asset.documents?.extracts || null,
      priorDeeds: asset.documents?.priorDeeds || null,
      certificates: asset.documents?.certificates || null,
    };

    const fileFields = [
      "deed",
      "surveyPlan",
      "extracts",
      "priorDeeds",
      "certificates",
    ];

    // Keep previous B2 references so replaced objects can be deleted
    const previousDocs = { ...asset.documents };
    const previousImages = [...(asset.images || [])];

    for (const field of fileFields) {
      const file = req.files?.[field]?.[0];

      if (file) {
        documents[field] = {
          url: file.b2Url,
          publicId: file.b2Key,
        };
      }
    }

    // Handle asset images (up to 5)
    const images = asset.images || [];
    const imageFiles = req.files?.images || [];
    const maxImages = 5;

    // Replace existing images with new ones if provided
    if (imageFiles.length > 0) {
      images.length = 0; // Clear existing images
      for (let i = 0; i < Math.min(imageFiles.length, maxImages); i++) {
        const file = imageFiles[i];
        if (file) {
          images.push({
            url: file.b2Url,
            publicId: file.b2Key,
          });
        }
      }
    }

    // Use the first image as the main imageUrl
    const mainImageUrl = images.length > 0 ? images[0].url : asset.imageUrl;

    if (!documents.deed || !documents.surveyPlan) {
      return res.status(400).json({
        success: false,
        message: "Deed and Survey Plan are required",
      });
    }

    // Update asset with new documents using dot notation to avoid Mongoose cast errors
    asset.documents.deed = documents.deed;
    asset.documents.surveyPlan = documents.surveyPlan;
    asset.documents.extracts = documents.extracts;
    asset.documents.priorDeeds = documents.priorDeeds;
    asset.documents.certificates = documents.certificates;
    asset.images = images;
    asset.imageUrl = mainImageUrl;
    asset.verificationStatus = "pending";
    asset.status = "Pending";
    asset.documentAuthentic = false;
    asset.ownershipVerified = false;
    asset.riskScore = undefined;
    asset.clarityScore = undefined;
    asset.pipelineResults = undefined;
    asset.verifiedAt = undefined;

    await asset.save();

    // Delete replaced B2 objects (best-effort)
    for (const field of fileFields) {
      if (req.files?.[field]?.[0] && previousDocs[field]?.url) {
        await b2Service.deleteStoredRef(previousDocs[field].url);
      }
    }
    if (imageFiles.length > 0) {
      for (const img of previousImages) {
        await b2Service.deleteStoredRef(img?.url);
      }
    }

    // Clear per-document results for re-uploaded fields, then re-verify
    const verifications = { ...(asset.documentVerifications || {}) };
    for (const field of fileFields) {
      if (req.files?.[field]?.[0]) delete verifications[field];
    }
    asset.documentVerifications = verifications;
    await asset.save();

    autoVerifyAssetDocuments(asset).catch((err) =>
      console.error(`[AutoVerify] Asset ${asset._id} re-verify failed:`, err)
    );

    return res.status(200).json({
      success: true,
      message: "Asset documents re-uploaded successfully. Please run verification again.",
      data: {
        assetId: asset._id,
        assetName: asset.assetName,
        verificationStatus: asset.verificationStatus,
        documents: Object.fromEntries(
          Object.entries(documents).map(([key, value]) => [
            key,
            Boolean(value),
          ])
        ),
        images: await Promise.all(images.map(img => resolveFileUrl(img.url))),
      },
    });
  } catch (error) {
    console.error("Re-upload asset documents error:", error);

    return res.status(500).json({
      success: false,
      message: "Error re-uploading asset documents",
      error: error.message,
    });
  }
}

// ==========================================
// 3. VERIFY ASSET
// ==========================================
export async function verifyAsset(req, res) {
  let documentPath;

  const tempDir = path.resolve(__dirname, "../../temp");

  try {
    const { assetId } = req.params;
    const userId = req.user.userId;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const asset = await AssetModel.findOne({
      _id: assetId,
      ownerId: userId,
    });

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const storedDocumentUrl =
      asset.documents?.deed?.url || asset.document;

    if (!storedDocumentUrl) {
      return res.status(400).json({
        success: false,
        message: "No document found for verification",
      });
    }

    // Resolve B2 / legacy references to a fetchable URL
    const documentUrl = await b2Service.resolveForFetch(storedDocumentUrl);
    if (!documentUrl) {
      return res.status(400).json({
        success: false,
        message: "Document URL could not be resolved",
      });
    }

    fs.mkdirSync(tempDir, { recursive: true });

    const filename = `asset_${asset._id}_${Date.now()}.pdf`;
    documentPath = path.join(tempDir, filename);

    // Check if it's a local file path (Windows or Unix)
    if (documentUrl.match(/^[A-Za-z]:\\/) || documentUrl.startsWith('/')) {
      if (!fs.existsSync(documentUrl)) {
        return res.status(400).json({
          success: false,
          message: "Local document file not found",
        });
      }
      // Use the local file directly
      documentPath = documentUrl;
    } else if (documentUrl.startsWith('http://localhost') || documentUrl.startsWith('http://127.0.0.1')) {
      // Convert HTTP URL to local file path
      const filename = path.basename(documentUrl);
      const localPath = path.join(__dirname, '../../uploads', filename);
      
      if (!fs.existsSync(localPath)) {
        return res.status(400).json({
          success: false,
          message: "Local document file not found",
        });
      }
      documentPath = localPath;
    } else {
      // Download from HTTPS URL
      if (!documentUrl.startsWith("https://")) {
        return res.status(400).json({
          success: false,
          message: "A secure HTTPS document URL is required",
        });
      }

      const response = await axios.get(documentUrl, {
        responseType: "arraybuffer",
        timeout: 30000,
        maxContentLength: 15 * 1024 * 1024,
        maxBodyLength: 15 * 1024 * 1024,
      });

      fs.writeFileSync(documentPath, response.data);
    }

    const pipelineResult =
      await aiService.runAssetDocumentPipeline(documentPath);

    await applyAssetPipelineResults(
      asset,
      pipelineResult,
      user
    );

    return res.status(200).json({
      success: true,
      message: "Asset verification completed",
      data: {
        assetId: asset._id,
        verificationStatus: asset.verificationStatus,
        documentAuthentic: asset.documentAuthentic,
        ownershipVerified: asset.ownershipVerified,
        ocrData: asset.ocrData,
        rejectionReason: asset.rejectionReason,
        aiGenerated: asset.aiGenerated,
        manipulationDetected: asset.manipulationDetected,
        duplicateOf: asset.duplicateOf,
        clarityScore: asset.clarityScore,
        riskScore: asset.riskScore,
        pipelineResults: asset.pipelineResults,
      },
    });
  } catch (error) {
    console.error("Verify asset error:", error);

    return res.status(500).json({
      success: false,
      message: "Error verifying asset",
      error: error.message,
    });
  } finally {
    // Only delete if it's a temp file (not the original local file)
    if (documentPath && fs.existsSync(documentPath) && documentPath.startsWith(tempDir)) {
      fs.unlinkSync(documentPath);
    }
  }
}

// ==========================================
// 3. GET ASSET VERIFICATION STATUS
// ==========================================
export async function getAssetStatus(req, res) {
  try {
    const assetId = req.params.assetId;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const asset = await AssetModel.findOne({
      _id: assetId,
      ownerId: req.user.userId,
    });

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    return res.json({
      success: true,
      data: {
        assetId: asset._id,
        assetName: asset.assetName,
        assetType: asset.assetType,
        landSize: asset.landSize ?? null,
        valuation: asset.valuation,
        currency: asset.currency,
        verificationStatus: asset.verificationStatus,
        documentAuthentic: asset.documentAuthentic,
        ownershipVerified: asset.ownershipVerified,
        ocrData: asset.ocrData,
        rejectionReason: asset.rejectionReason,
        createdAt: asset.createdAt,
        verifiedAt: asset.verifiedAt,
      },
    });
  } catch (error) {
    console.error("Get asset status error:", error);

    return res.status(500).json({
      success: false,
      message: "Error fetching asset status",
    });
  }
}

// ==========================================
// 4. GET USER ASSETS
// ==========================================
export async function getUserAssets(req, res) {
  try {
    const userId = req.user.userId || req.user._id;
    const assets = await AssetModel.find({
      $or: [
        { ownerId: userId },
        { userId: userId }
      ]
    }).sort({ createdAt: -1 });

    return res.json({
      success: true,
      data: {
        assets: await Promise.all(assets.map(async (asset) => {
          const assetObj = asset.toObject();

          return {
            assetId: asset._id,
            assetName: asset.assetName || asset.name,
            symbol: asset.symbol || `RWA-${asset._id.toString().slice(-4).toUpperCase()}`,
            assetType: asset.assetType,
            landSize: asset.landSize ?? null,
            valuation: asset.valuationLKR || asset.valuation,
            currency: asset.currency || "LKR",
            verificationStatus: asset.verificationStatus,
            status: asset.status || (asset.blockchainAssetId ? "Tokenized" : asset.verificationStatus === "approved" ? "Approved" : "Pending"),
            tokenized: asset.status === "Tokenized" || Boolean(asset.blockchainAssetId),
            blockchainAssetId: asset.blockchainAssetId,
            blockchainTokenId: asset.blockchainAssetId,
            totalShares: asset.totalShares || 1000,
            documentHash: asset.documentHash,
            metadataURI: asset.metadataURI,
            documentAuthentic: asset.documentAuthentic !== false,
            ownershipVerified: Boolean(asset.ownershipVerified),
            tokenizationConsent: asset.tokenizationConsent,
            spvCreated: asset.spvCreated,
            ownershipTransferred: asset.ownershipTransferred,
            spvDetails: asset.spvDetails,
            riskScore: asset.riskScore || 15,
            rejectionReason: asset.rejectionReason,
            txHash: asset.txHash,
            issuerWallet: asset.issuerWallet,
            documents: assetObj.documents
              ? await resolveAssetFileUrls({ documents: assetObj.documents }).then(o => o.documents)
              : assetObj.documents,
            images: await Promise.all(
              (assetObj.images || []).map(async (img) => ({
                url: await resolveFileUrl(img.url),
                publicId: img.publicId,
              }))
            ),
            imageUrl: assetObj.imageUrl ? await resolveFileUrl(assetObj.imageUrl) : "",
            coordinates: assetObj.coordinates,
            createdAt: asset.createdAt,
            tokenizedAt: asset.tokenizedAt,
          };
        })),
        count: assets.length,
      },
    });
  } catch (error) {
    console.error("Get user assets error:", error);

    return res.status(500).json({
      success: false,
      message: "Error fetching user assets",
    });
  }
}

// ==========================================
// 5. COMPLIANCE: GET ALL ASSETS
// ==========================================
export async function getAllAssets(req, res) {
  try {
    await syncAllWithChain();
    const assets = await AssetModel.find({})
      .populate("ownerId", "name email role")
      .sort({ createdAt: -1 });

    return res.json({
      success: true,
      data: {
        assets: await Promise.all(assets.map(async (asset) => {
          const assetObj = asset.toObject();

          return {
            assetId: asset._id,
            assetName: asset.assetName,
            assetType: asset.assetType,
            landSize: asset.landSize ?? null,
            valuation: asset.valuation,
            currency: asset.currency,
            verificationStatus: asset.verificationStatus,
            documents: assetObj.documents
              ? await resolveAssetFileUrls({ documents: assetObj.documents }).then(o => o.documents)
              : assetObj.documents,
            documentAuthentic: asset.documentAuthentic,
            ownershipVerified: asset.ownershipVerified,
            ocrData: asset.ocrData,
            rejectionReason: asset.rejectionReason,
            riskScore: asset.riskScore,
            clarityScore: asset.clarityScore,
            aiGenerated: asset.aiGenerated,
            manipulationDetected: asset.manipulationDetected,
            documentVerifications: asset.documentVerifications
              ? Object.fromEntries(
                  Object.entries(asset.documentVerifications).map(
                    ([key, v]) => [
                      key,
                      {
                        finalDecision: v?.finalDecision || null,
                        riskScore: v?.riskScore,
                        error: v?.error ? true : undefined,
                        flags: v
                          ? {
                              aiGenerated: v.aiGenerated?.is_generated === true,
                              manipulated: v.manipulation?.manipulationDetected === true,
                              lowQuality: v.clarity?.passed === false,
                              duplicate: Boolean(v.duplicateOf),
                            }
                          : undefined,
                      },
                    ]
                  )
                )
              : undefined,
            pipelineDecision: asset.pipelineResults?.finalDecision || null,
            createdAt: asset.createdAt,
            verifiedAt: asset.verifiedAt,
            owner: asset.ownerId
              ? {
                  id: asset.ownerId._id,
                  name: asset.ownerId.name,
                  email: asset.ownerId.email,
                  role: asset.ownerId.role,
                }
              : null,
          };
        })),
        count: assets.length,
      },
    });
  } catch (error) {
    console.error("Get all assets error:", error);

    return res.status(500).json({
      success: false,
      message: "Error fetching all assets",
    });
  }
}

// ==========================================
// 6. COMPLIANCE: GET ASSET DETAILS
// ==========================================
export async function getAssetDetails(req, res) {
  try {
    const { assetId } = req.params;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const asset = await AssetModel.findById(assetId)
      .populate("ownerId", "name email role");

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    // Resolve stored file references to accessible URLs for frontend
    const assetWithHttpUrls = await resolveAssetFileUrls(asset.toObject());

    return res.json({
      success: true,
      data: {
        asset: assetWithHttpUrls,
        owner: asset.ownerId
          ? {
              id: asset.ownerId._id,
              name: asset.ownerId.name,
              email: asset.ownerId.email,
              role: asset.ownerId.role,
            }
          : null,
      },
    });
  } catch (error) {
    console.error("Get asset details error:", error);

    return res.status(500).json({
      success: false,
      message: "Error fetching asset details",
    });
  }
}

// ==========================================
// 7. COMPLIANCE: UPDATE VERIFICATION STATUS
// ==========================================
export async function updateVerificationStatus(req, res) {
  try {
    const { assetId } = req.params;
    const { verificationStatus, rejectionReason } = req.body;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const allowedStatuses = [
      "pending",
      "under_review",
      "approved",
      "rejected",
    ];

    if (!allowedStatuses.includes(verificationStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid verification status",
      });
    }

    if (
      verificationStatus === "rejected" &&
      !String(rejectionReason || "").trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "A rejection reason is required",
      });
    }

    const asset = await AssetModel.findById(assetId);

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    asset.verificationStatus = verificationStatus;
    asset.verifiedAt =
      verificationStatus === "approved"
        ? new Date()
        : undefined;

    asset.rejectionReason =
      verificationStatus === "rejected"
        ? rejectionReason
        : undefined;

    await asset.save();

    // Document approval and registry approval are separate. Never mint here:
    // the owner confirms tokenization in their wallet.
    let approvalMessage = "Document verification status updated";
    if (verificationStatus === "approved") {
      try {
        const registered = await VerifiedAssetService.resolveRegisteredAsset(asset);
        if (!registered) {
          // Documents are approved. The owner registers the asset from their own wallet next
          // ("Add to blockchain"); the registry approval happens right after that registration.
          approvalMessage = "Document review approved. The owner can now add this asset to the blockchain from their wallet.";
        } else {
          const chainId = Number(registered.assetId);
          if (Number(registered.status) === 0) {
            const registry = blockchainReconciler.getAssetRegistryContract().connect(blockchainService.signer);
            const transaction = await registry.approveAsset(chainId);
            await transaction.wait();
          } else if (![1, 2].includes(Number(registered.status))) {
            throw new Error("The registry asset is rejected and cannot be approved through this action.");
          }
          asset.blockchainAssetId = chainId;
          asset.status = Number(registered.status) === 2 ? "Tokenized" : "Approved";
          await asset.save();
          approvalMessage = asset.status === "Tokenized"
            ? "Document review approved. This asset is already tokenized."
            : "Document review and blockchain approval complete. The owner can now tokenize.";
        }
      } catch (chainError) {
        return res.status(502).json({ success: false, message: "Document review was saved, but blockchain approval failed. Retry approval after fixing the chain connection or verifier permissions.", error: chainError.shortMessage || chainError.message });
      }
      try {
        console.log(`[Asset Controller] Asset ${assetId} approved by compliance officer`);

        // Set document and ownership verification flags to true upon approval
        // This ensures the UI displays "Yes" for these fields after compliance approval
        asset.documentAuthentic = true;
        asset.ownershipVerified = true;

        // Update asset status to await owner consent
        if (asset.status !== "Tokenized") asset.status = "awaiting_consent";
        await asset.save();

        // Send notification to asset owner
        await notificationService.sendApprovalNotification(
          asset.ownerId,
          asset._id,
          asset.assetName || asset.name
        );
        const assetLabel = asset.assetName || asset.name || "Your asset";
        await notificationService.notifyOwner(
          asset,
          "approved",
          `${assetLabel} was approved`,
          approvalMessage.startsWith("Document review approved. The owner")
            ? "Your documents passed review. Open the asset and click Add to blockchain to continue."
            : "Your documents passed review and the asset is approved on the blockchain. You can now tokenize it.",
          `/owner/assets/${asset._id}`
        );

        console.log(`[Asset Controller] Asset owner notified, awaiting consent`);
      } catch (notificationError) {
        console.error(`[Asset Controller] Error sending notification:`, notificationError);
        // Don't fail the approval if notification fails
      }
    } else if (verificationStatus === "rejected") {
      // Send rejection notification
      try {
        await notificationService.sendRejectionNotification(
          asset.ownerId,
          asset._id,
          asset.assetName || asset.name,
          rejectionReason
        );
        await notificationService.notifyOwner(
          asset,
          "rejected",
          `${asset.assetName || asset.name || "Your asset"} was not approved`,
          rejectionReason || "The document review was not approved. Open the asset for details.",
          `/owner/assets/${asset._id}`
        );
      } catch (notificationError) {
        console.error(`[Asset Controller] Error sending rejection notification:`, notificationError);
      }
    }

    return res.json({
      success: true,
      message: approvalMessage,
      data: {
        assetId: asset._id,
        verificationStatus: asset.verificationStatus,
        verifiedAt: asset.verifiedAt,
        rejectionReason: asset.rejectionReason,
      },
    });
  } catch (error) {
    console.error("Update verification status error:", error);

    return res.status(500).json({
      success: false,
      message: "Error updating verification status",
    });
  }
}

// ==========================================
// 7B. TOKENIZE ASSET ON BLOCKCHAIN (ASSET OWNER / ADMIN)
// ==========================================
export async function tokenizeAsset(req, res) {
  try {
    const { assetId } = req.params;
    const { recipientAddress } = req.body;

    console.log(`[Tokenize] Received tokenization request for asset ID: ${assetId}`);

    let asset = null;
    if (mongoose.isValidObjectId(assetId)) {
      asset = await AssetModel.findById(assetId);
    }
    if (!asset) {
      asset = await AssetModel.findOne({
        $or: [
          { assetId: Number(assetId) || -1 },
          { blockchainAssetId: Number(assetId) || -1 }
        ]
      });
    }

    // Default recipient fallback
    const recipient =
      recipientAddress ||
      asset?.issuerWallet ||
      req.user?.walletAddress ||
      "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // Hardhat test account 1

    if (asset && asset.status === "Tokenized" && asset.blockchainAssetId) {
      return res.json({
        success: true,
        message: "Asset is already tokenized on blockchain",
        data: {
          assetId: asset._id,
          blockchainAssetId: asset.blockchainAssetId,
          totalShares: asset.totalShares || 1000,
          recipient: asset.issuerWallet || recipient,
          txHash: asset.txHash,
          status: "Tokenized"
        }
      });
    }

    // Prepare asset parameters for blockchain
    const assetData = {
      name: asset?.assetName || asset?.name || `Tokenized Asset #${assetId}`,
      symbol: asset?.symbol || `RWA-${Math.floor(Math.random() * 900 + 100)}`,
      metadataURI: asset?.metadataURI || `ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/asset-${assetId}.json`,
      documentHash: asset?.documentHash || ("0x" + crypto.createHash("sha256").update(String(assetId) + Date.now()).digest("hex")),
      valuationLKR: asset?.valuationLKR || asset?.valuation || 10000000,
      totalShares: asset?.totalShares || 1000
    };

    let tokenizationResult;

    // If already registered on blockchain with an ID, just approve & tokenize
    if (asset?.blockchainAssetId) {
      const chainId = asset.blockchainAssetId;
      console.log(`[Blockchain] Asset already registered with chain ID ${chainId}. Approving and tokenizing...`);
      await blockchainService.approveAsset(chainId);
      tokenizationResult = await blockchainService.tokenizeAsset(chainId, recipient);
      tokenizationResult.assetId = chainId;
    } else {
      console.log(`[Blockchain] Running full tokenization flow for: ${assetData.name}`);
      tokenizationResult = await blockchainService.fullTokenizationFlow(assetData, recipient);
    }

    if (!tokenizationResult.success) {
      console.error("[Blockchain] Tokenization failed:", tokenizationResult.error);
      return res.status(500).json({
        success: false,
        message: `Tokenization failed on-chain: ${tokenizationResult.error}`
      });
    }

    const onChainAssetId = Number(tokenizationResult.assetId);

    // Save updates if asset exists in DB
    if (asset) {
      asset.blockchainAssetId = onChainAssetId;
      asset.status = "Tokenized";
      asset.verificationStatus = "approved";
      asset.txHash = tokenizationResult.tokenizeTxHash || tokenizationResult.txHash;
      asset.tokenizedAt = new Date();
      asset.issuerWallet = recipient;
      await asset.save();
    }

    console.log(`[Blockchain] Asset tokenized successfully. On-chain ID: ${onChainAssetId}, Recipient: ${recipient}`);

    return res.json({
      success: true,
      message: "Asset successfully tokenized on blockchain! Fractional ERC-1155 tokens minted to owner.",
      data: {
        assetId: asset?._id || assetId,
        blockchainAssetId: onChainAssetId,
        recipient,
        totalShares: assetData.totalShares,
        registerTxHash: tokenizationResult.registerTxHash,
        approveTxHash: tokenizationResult.approveTxHash,
        tokenizeTxHash: tokenizationResult.tokenizeTxHash || tokenizationResult.txHash,
        status: "Tokenized"
      }
    });
  } catch (error) {
    console.error("[Tokenize] Internal error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to tokenize asset on blockchain"
    });
  }
}

// ==========================================
// 8. ASSET OWNER: CONFIRM TOKENIZATION CONSENT
// ==========================================
export async function confirmTokenizationConsent(req, res) {
  try {
    const { assetId } = req.params;
    const userId = req.user.userId;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const asset = await AssetModel.findOne({
      _id: assetId,
      ownerId: userId,
    });

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    if (asset.verificationStatus !== "approved" && asset.status !== "awaiting_consent") {
      return res.status(400).json({
        success: false,
        message: "Asset must be approved before providing consent",
      });
    }

    if (asset.tokenizationConsent) {
      // Return current status instead of error
      const responseMessage = asset.status === 'ready_for_tokenization'
        ? "Consent already provided. Asset is ready for blockchain tokenization (pending blockchain node)."
        : asset.status === 'Tokenized'
        ? "Consent already provided. Asset has been fully tokenized."
        : "Consent already provided. Tokenization is in progress.";

      return res.json({
        success: true,
        message: responseMessage,
        data: {
          assetId: asset._id,
          tokenizationConsent: asset.tokenizationConsent,
          tokenizationConsentAt: asset.tokenizationConsentAt,
          spvDetails: asset.spvDetails,
          status: asset.status,
          alreadyProvided: true,
        },
      });
    }

    // Update asset with consent
    asset.tokenizationConsent = true;
    asset.tokenizationConsentAt = new Date();
    asset.status = "spv_creation";
    await asset.save();

    console.log(`[Asset Controller] Consent provided for asset ${assetId} by user ${userId}`);

    // Trigger SPV creation
    const spvResult = await createSPVForAsset(asset, userId);

    if (!spvResult.success) {
      // Revert consent if SPV creation fails
      asset.tokenizationConsent = false;
      asset.tokenizationConsentAt = undefined;
      asset.status = "awaiting_consent";
      await asset.save();

      return res.status(500).json({
        success: false,
        message: "Consent recorded but SPV creation failed",
        error: spvResult.error,
      });
    }

    // Refresh asset data to get updated status
    const updatedAsset = await AssetModel.findById(asset._id);

    const responseMessage = spvResult.blockchainSkipped
      ? "Consent recorded, SPV created, ownership transferred. Blockchain tokenization pending (node not running)."
      : "Consent recorded and full tokenization workflow completed";

    return res.json({
      success: true,
      message: responseMessage,
      data: {
        assetId: updatedAsset._id,
        tokenizationConsent: updatedAsset.tokenizationConsent,
        tokenizationConsentAt: updatedAsset.tokenizationConsentAt,
        spvDetails: updatedAsset.spvDetails,
        status: updatedAsset.status,
        blockchainSkipped: spvResult.blockchainSkipped || false,
      },
    });
  } catch (error) {
    console.error("Confirm tokenization consent error:", error);

    return res.status(500).json({
      success: false,
      message: "Error confirming tokenization consent",
      error: error.message,
    });
  }
}

// ==========================================
// 9. GET TOKENIZATION STATUS
// ==========================================
export async function getTokenizationStatus(req, res) {
  try {
    const { assetId } = req.params;

    if (!mongoose.isValidObjectId(assetId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid asset ID",
      });
    }

    const asset = await AssetModel.findOne({
      _id: assetId,
      ownerId: req.user.userId,
    });

    if (!asset) {
      return res.status(404).json({
        success: false,
        message: "Asset not found",
      });
    }

    // Determine current step
    // If status is ready_for_tokenization or Tokenized, mark all steps as complete
    const isReadyOrTokenized = asset.status === "ready_for_tokenization" || asset.status === "Tokenized";

    const steps = {
      documentApproved: asset.verificationStatus === "approved",
      ownerConsent: asset.tokenizationConsent || isReadyOrTokenized,
      spvCreated: asset.spvCreated || isReadyOrTokenized,
      ownershipTransferred: asset.ownershipTransferred || isReadyOrTokenized,
      tokenized: asset.status === "Tokenized",
    };

    const currentStep = !steps.documentApproved ? "document_approval" :
                        !steps.ownerConsent ? "owner_consent" :
                        !steps.spvCreated ? "spv_creation" :
                        !steps.ownershipTransferred ? "ownership_transfer" :
                        !steps.tokenized ? "blockchain_tokenization" : "complete";

    return res.json({
      success: true,
      data: {
        assetId: asset._id,
        assetName: asset.assetName,
        currentStep,
        steps,
        status: asset.status,
        spvDetails: asset.spvDetails,
        tokenizedAt: asset.tokenizedAt,
      },
    });
  } catch (error) {
    console.error("Get tokenization status error:", error);

    return res.status(500).json({
      success: false,
      message: "Error fetching tokenization status",
    });
  }
}

// ==========================================
// 10. PRIVATE: CREATE SPV FOR ASSET
// ==========================================
async function createSPVForAsset(asset, userId) {
  try {
    console.log(`[Asset Controller] Creating SPV for asset ${asset._id}`);

    // Create SPV
    const spvResult = await spvService.createSPV(asset._id, userId);

    if (!spvResult.success) {
      return spvResult;
    }

    // Update asset with SPV details
    const updateResult = await spvService.updateAssetWithSPVDetails(
      asset._id,
      spvResult.spvDetails
    );

    if (!updateResult.success) {
      return updateResult;
    }

    // Send notification
    await notificationService.sendSPVCreationNotification(
      asset.ownerId,
      asset._id,
      spvResult.spvDetails
    );

    // Trigger ownership transfer
    const transferResult = await transferAssetOwnership(asset, spvResult.spvDetails);

    if (!transferResult.success) {
      return transferResult;
    }

    return {
      success: true,
      spvDetails: spvResult.spvDetails,
      blockchainSkipped: transferResult.blockchainSkipped || false,
    };
  } catch (error) {
    console.error("[Asset Controller] Error creating SPV for asset:", error);
    return {
      success: false,
      error: error.message,
    };
  }
}

// ==========================================
// 11. PRIVATE: TRANSFER ASSET OWNERSHIP
// ==========================================
async function transferAssetOwnership(asset, spvDetails) {
  try {
    console.log(`[Asset Controller] Transferring ownership for asset ${asset._id}`);

    // Get company owner ID (placeholder - in production, from config)
    const companyOwnerId = ownershipTransferService.getCompanyOwnerId();

    if (!companyOwnerId) {
      // For now, keep ownership with the asset owner
      // In production, this should transfer to the company
      console.warn("[Asset Controller] Company owner ID not configured, skipping ownership transfer");
    } else {
      // Transfer ownership
      const transferResult = await ownershipTransferService.transferOwnership(
        asset._id,
        companyOwnerId,
        spvDetails
      );

      if (!transferResult.success) {
        return transferResult;
      }

      // Send notification
      await notificationService.sendOwnershipTransferNotification(
        asset.ownerId,
        asset._id,
        asset.assetName || asset.name
      );
    }

    // Mark ownership as transferred even if company owner ID is not configured
    // This allows the workflow to proceed
    if (!companyOwnerId) {
      const mongoose = (await import("mongoose")).default;
      const MongoAsset = mongoose.models.Asset;
      const updatedAsset = await MongoAsset.findById(asset._id);
      if (updatedAsset) {
        updatedAsset.ownershipTransferred = true;
        updatedAsset.ownershipTransferredAt = new Date();
        await updatedAsset.save();
        console.log(`[Asset Controller] Ownership transfer marked as complete (no actual transfer)`);
      }
    }

    // Trigger blockchain tokenization
    const tokenizationResult = await triggerBlockchainTokenization(asset);

    if (!tokenizationResult.success) {
      return tokenizationResult;
    }

    return {
      success: true,
      blockchainSkipped: tokenizationResult.blockchainSkipped || false,
    };
  } catch (error) {
    console.error("[Asset Controller] Error transferring ownership:", error);
    return {
      success: false,
      error: error.message,
    };
  }
}

// ==========================================
// 12. PRIVATE: TRIGGER BLOCKCHAIN TOKENIZATION
// ==========================================
async function triggerBlockchainTokenization(asset) {
  try {
    console.log(`[Asset Controller] Preparing asset data for blockchain: ${asset._id}`);

    // Prepare asset data for blockchain (store in asset for later use)
    asset.blockchainData = {
      name: asset.assetName || asset.name,
      symbol: asset.symbol,
      metadataURI: asset.metadataURI,
      documentHash: asset.documentHash,
      valuationLKR: asset.valuationLKR || asset.valuation,
      totalShares: asset.totalShares,
      issuerWallet: asset.issuerWallet || "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
    };

    // Update asset status to indicate ready for tokenization
    asset.status = "ready_for_tokenization";
    await asset.save();

    console.log(`[Asset Controller] Asset marked as ready for blockchain tokenization`);
    console.log(`[Asset Controller] Asset data prepared for blockchain component`);
    console.log(`\n=== ASSET READY FOR BLOCKCHAIN ===`);
    console.log(`Asset ID: ${asset._id}`);
    console.log(`Asset Name: ${asset.assetName || asset.name}`);
    console.log(`Symbol: ${asset.symbol}`);
    console.log(`Valuation: ${asset.valuationLKR} LKR`);
    console.log(`Total Shares: ${asset.totalShares}`);
    console.log(`Document Hash: ${asset.documentHash}`);
    console.log(`Issuer Wallet: ${asset.blockchainData.issuerWallet}`);
    console.log(`Status: ready_for_tokenization`);
    console.log(`=================================\n`);

    // Send notification indicating readiness
    await notificationService.sendTokenizationCompleteNotification(
      asset.ownerId,
      asset._id,
      asset.assetName || asset.name
    );

    return {
      success: true,
      blockchainSkipped: true,
      message: "Asset data prepared and marked as ready for blockchain tokenization. Blockchain component will handle the actual transactions.",
    };
  } catch (error) {
    console.error("[Asset Controller] Error preparing asset for blockchain:", error);
    return {
      success: false,
      error: error.message,
    };
  }
}

// ==========================================
// 14. BLOCKCHAIN: GET ASSETS
// ==========================================
export async function getAssets(req, res) {
  try {
    const filter = {};

    // Query-string values can be objects (?status[$ne]=x), so force plain strings before querying.
    if (req.query.status) {
      filter.status = asString(req.query.status);
    }

    const issuerParam = asString(req.query.issuer || req.query.owner || req.query.ownerWallet);
    if (issuerParam) {
      // Escaped, so user input is matched literally and cannot inject a pattern (ReDoS / wildcard).
      filter.issuerWallet = { $regex: new RegExp(`^${escapeRegex(issuerParam)}$`, "i") };
    }

    const assets = await Asset.find(filter);

    const resolvedAssets = await Promise.all(
      assets.map(async (asset) => {
        const obj = asset.toObject ? asset.toObject() : asset;
        return await resolveAssetFileUrls(obj);
      })
    );

    return res.json({
      success: true,
      count: resolvedAssets.length,
      data: resolvedAssets,
    });
  } catch (error) {
    console.error("Get blockchain assets error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}

// ==========================================
// 9. BLOCKCHAIN: GET ASSET BY NUMERIC ID
// ==========================================
export async function getAssetById(req, res) {
  try {
    const assetId = Number(req.params.id);

    if (!Number.isSafeInteger(assetId) || assetId < 1) {
      return res.status(400).json({
        success: false,
        error: "Invalid numeric asset ID",
      });
    }

    const asset = await Asset.findOne({ assetId });

    if (!asset) {
      return res.status(404).json({
        success: false,
        error: "Asset not found",
      });
    }

    const obj = asset.toObject ? asset.toObject() : asset;

    return res.json({
      success: true,
      data: await resolveAssetFileUrls(obj),
    });
  } catch (error) {
    console.error("Get blockchain asset error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}

// ==========================================
// 10. BLOCKCHAIN: REGISTER ASSET
// ==========================================
export async function registerAsset(req, res) {
  try {
    const {
      name,
      symbol,
      propertyType,
      location,
      description,
      valuationLKR,
      totalShares,
      imageUrl,
      issuerWallet,
      documentContent,
    } = req.body;

    if (
      !name ||
      !symbol ||
      !location ||
      !issuerWallet ||
      !ethersAddressIsValid(issuerWallet) ||
      !Number.isFinite(Number(valuationLKR)) ||
      Number(valuationLKR) <= 0 ||
      !Number.isSafeInteger(Number(totalShares)) ||
      Number(totalShares) <= 0
    ) {
      return res.status(400).json({
        success: false,
        error: "Invalid or missing asset registration fields",
      });
    }

    // Do not use client-supplied document text as proof that
    // legal ownership has been verified.
    const documentHash =
      "0x" +
      crypto
        .createHash("sha256")
        .update(
          documentContent ||
            `${name}-${location}-${valuationLKR}-${Date.now()}`
        )
        .digest("hex");

    const metadataURI = "";

    const newAsset = await Asset.create({
      name,
      assetName: name,
      symbol: symbol.toUpperCase(),
      propertyType: propertyType || "Residential Real Estate",
      assetType: "real_estate",
      location,
      description: description || "",
      valuationLKR: Number(valuationLKR),
      valuation: Number(valuationLKR),
      currency: "LKR",
      totalShares: Number(totalShares),
      sharePriceLKR: Number(
        Number(valuationLKR) / Number(totalShares)
      ),
      metadataURI,
      documentHash,
      imageUrl: imageUrl || "",
      issuerWallet: issuerWallet.toLowerCase(),
      status: "Pending",
      verificationStatus: "pending",
    });

    return res.status(201).json({
      success: true,
      message: "Asset registered and awaiting verification",
      data: newAsset,
    });
  } catch (error) {
    console.error("Register blockchain asset error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}

// ==========================================
// 11. BLOCKCHAIN: UPDATE TOKENIZATION STATUS
// ==========================================
export async function updateBlockchainStatus(req, res) {
  try {
    const assetId = Number(req.params.id);
    const { status, txHash } = req.body;

    if (!Number.isSafeInteger(assetId) || assetId < 1) {
      return res.status(400).json({
        success: false,
        error: "Invalid numeric asset ID",
      });
    }

    const validStatuses = [
      "Pending",
      "Approved",
      "Tokenized",
      "Rejected",
    ];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid blockchain asset status",
      });
    }

    // A blockchain asset cannot be tokenized until document
    // verification and compliance approval are complete.
    const asset = await Asset.findOne({ assetId });

    if (!asset) {
      return res.status(404).json({
        success: false,
        error: "Asset not found",
      });
    }

    if (
      status === "Tokenized" &&
      asset.verificationStatus !== "approved"
    ) {
      return res.status(400).json({
        success: false,
        error: "Asset verification approval is required first",
      });
    }

    const update = { status };

    if (txHash) {
      update.txHash = txHash;
    }

    if (status === "Tokenized") {
      update.tokenizedAt = new Date();
    }

    await Asset.updateOne(
      { assetId },
      { $set: update }
    );

    const updatedAsset = await Asset.findOne({ assetId });
    const updatedObj = updatedAsset?.toObject
      ? updatedAsset.toObject()
      : updatedAsset;

    return res.json({
      success: true,
      message: `Asset status updated to ${status}`,
      data: await resolveAssetFileUrls(updatedObj),
    });
  } catch (error) {
    console.error("Update blockchain status error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}

// ==========================================
// 15. PLATFORM STATISTICS
// ==========================================
export async function getPlatformStats(req, res) {
  try {
    const assets = await Asset.find({});

    const tokenized = assets.filter(
      (asset) => asset.status === "Tokenized"
    );

    return res.json({
      success: true,
      data: {
        totalAssets: assets.length,

        tokenizedAssetsCount: tokenized.length,

        pendingVerificationCount: assets.filter(
          (asset) =>
            asset.verificationStatus === "pending" ||
            asset.status === "Pending"
        ).length,

        totalValuationLKR: assets.reduce(
          (sum, asset) =>
            sum + Number(asset.valuationLKR || 0),
          0
        ),

        tokenizedValuationLKR: tokenized.reduce(
          (sum, asset) =>
            sum + Number(asset.valuationLKR || 0),
          0
        ),

        totalFractionalShares: tokenized.reduce(
          (sum, asset) =>
            sum + Number(asset.totalShares || 0),
          0
        ),
      },
    });
  } catch (error) {
    console.error("Platform statistics error:", error);

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}

// ==========================================
// 16. PRIVATE: DOCUMENT HASH DUPLICATE CHECK
// ==========================================
async function checkDocumentHashDuplicate(hash, assetId) {
  const existing = await DocumentHash.findOne({ hash });

  if (
    existing &&
    existing.assetId.toString() !== assetId.toString()
  ) {
    return {
      isDuplicate: true,
      duplicateAssetId: existing.assetId,
    };
  }

  return { isDuplicate: false };
}

// ==========================================
// 16b. AUTOMATED PER-DOCUMENT VERIFICATION
// ==========================================
const ASSET_DOCUMENT_FIELDS = [
  "deed",
  "surveyPlan",
  "extracts",
  "priorDeeds",
  "certificates",
];

// Download a stored file reference (B2 / legacy / external) to a temp
// file and run the AI document pipeline on it.
async function runPipelineOnStoredRef(storedRef, tmpPrefix) {
  const tempDir = path.resolve(__dirname, "../../temp");
  fs.mkdirSync(tempDir, { recursive: true });

  const tmpPath = path.join(
    tempDir,
    `${tmpPrefix}_${Date.now()}_${Math.round(Math.random() * 1e6)}.pdf`
  );

  try {
    const fetchUrl = await b2Service.resolveForFetch(storedRef);
    if (!fetchUrl) {
      return { error: "File reference could not be resolved" };
    }

    const response = await axios.get(fetchUrl, {
      responseType: "arraybuffer",
      timeout: 60000,
      maxContentLength: 15 * 1024 * 1024,
      maxBodyLength: 15 * 1024 * 1024,
    });

    fs.writeFileSync(tmpPath, response.data);

    return await aiService.runAssetDocumentPipeline(tmpPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // ignore cleanup errors
    }
  }
}

function summarizeDocVerification(field, result) {
  const stages = result.stages || {};
  const clarity = stages.stage1_clarity || {};
  const aiGen = stages.stage2_ai_generation || {};
  const manip = stages.stage3_manipulation || {};
  const ocrData = stages.stage5_ocr?.extractedData || {};
  const risk = stages.stage6_risk || {};

  return {
    field,
    pipelineVersion: result.pipelineVersion,
    pipelineRunAt: new Date(),
    finalDecision: result.finalDecision || null,
    abortedAt: result.abortedAt || null,
    abortReason: result.abortReason || null,
    riskScore: risk.riskScore,
    riskLevel: risk.riskLevel,
    clarity: {
      passed: clarity.passed,
      qualityScore: clarity.qualityScore,
      issues: clarity.issues || [],
    },
    aiGenerated: {
      is_generated: aiGen.is_generated === true,
      confidence: aiGen.confidence,
      generator_name: aiGen.generator_name || null,
      method: aiGen.method,
    },
    manipulation: {
      manipulationDetected: manip.manipulationDetected === true,
      confidence: manip.confidence,
      method: manip.method,
      elaVariance: manip.elaVariance,
    },
    hash: stages.stage4_hash?.hash || null,
    hashType: stages.stage4_hash?.hash_type || null,
    ocrFieldsExtracted: Object.values(ocrData).filter(Boolean).length,
    riskFactors: risk.factors || {},
    duplicateOf: null,
    error: null,
  };
}

// Run the AI pipeline on every uploaded document of an asset and store
// per-document results. Intended to run in the background.
async function autoVerifyAssetDocuments(asset) {
  try {
    const docFields = ASSET_DOCUMENT_FIELDS.filter(
      (field) => asset.documents?.[field]?.url
    );

    if (docFields.length === 0) return;

    const verifications = { ...(asset.documentVerifications || {}) };
    const rawResults = {};

    for (const field of docFields) {
      try {
        const result = await runPipelineOnStoredRef(
          asset.documents[field].url,
          `${field}_${asset._id}`
        );

        if (result?.error) {
          verifications[field] = {
            field,
            pipelineRunAt: new Date(),
            error: result.error,
          };
          continue;
        }

        rawResults[field] = result;
        verifications[field] = summarizeDocVerification(field, result);

        // Perceptual-hash duplicate check for non-deed documents
        const hash = verifications[field].hash;
        if (hash && field !== "deed") {
          const duplicate = await checkDocumentHashDuplicate(hash, asset._id);
          if (duplicate.isDuplicate) {
            verifications[field].duplicateOf = duplicate.duplicateAssetId;
          } else {
            await DocumentHash.create({
              hash,
              assetId: asset._id,
              ownerId: asset.ownerId,
              uploadDate: new Date(),
            });
          }
        }
      } catch (docError) {
        console.error(
          `[AutoVerify] Asset ${asset._id} doc ${field} failed:`,
          docError.message
        );
        verifications[field] = {
          field,
          pipelineRunAt: new Date(),
          error: docError.message,
        };
      }

      // Persist progress after each document so partial results are visible
      asset.documentVerifications = verifications;
      await asset.save().catch(() => {});
    }

    const validDocs = docFields
      .map((f) => verifications[f])
      .filter((v) => v && !v.error);

    if (validDocs.length === 0) {
      asset.documentVerifications = verifications;
      await asset.save();
      return;
    }

    // Apply the deed pipeline through the existing single-document path so
    // pipelineResults, DocumentHash registration and base status stay intact
    if (rawResults.deed) {
      const user = await User.findById(asset.ownerId);
      if (user) {
        await applyAssetPipelineResults(asset, rawResults.deed, user);
      }
    }

    // Roll up multi-document flags (these override the deed-only values)
    asset.aiGenerated = validDocs.some(
      (d) => d.aiGenerated?.is_generated === true
    );
    asset.manipulationDetected = validDocs.some(
      (d) => d.manipulation?.manipulationDetected === true
    );
    asset.documentAuthentic = validDocs.every(
      (d) => d.clarity?.passed === true
    );
    asset.riskScore = Math.max(
      ...validDocs.map((d) => Number(d.riskScore) || 0)
    );
    asset.duplicateOf =
      validDocs.map((d) => d.duplicateOf).find(Boolean) || asset.duplicateOf;

    // Worst-case verification status across all documents
    const decisions = validDocs.map((d) => d.finalDecision);
    if (decisions.includes("rejected")) {
      asset.verificationStatus = "rejected";
      asset.rejectionReason = docFields
        .filter((f) => verifications[f]?.finalDecision === "rejected")
        .map(
          (f) =>
            `${f}: ${verifications[f]?.abortReason || "verification failed"}`
        )
        .join("; ");
    } else if (asset.verificationStatus === "pending") {
      asset.verificationStatus = "under_review";
    }

    asset.documentVerifications = verifications;
    await asset.save();

    console.log(
      `[AutoVerify] Asset ${asset._id} complete: ` +
        docFields.map((f) => `${f}=${verifications[f]?.finalDecision || verifications[f]?.error}`).join(", ")
    );
  } catch (error) {
    console.error(`[AutoVerify] Asset ${asset._id} failed:`, error.message);
  }
}

// ==========================================
// 17. PRIVATE: APPLY AI PIPELINE RESULTS
// ==========================================
async function applyAssetPipelineResults(
  asset,
  pipelineResult,
  user
) {
  const stages = pipelineResult.stages || {};

  const clarity = stages.stage1_clarity;
  const aiGeneration = stages.stage2_ai_generation;
  const manipulation = stages.stage3_manipulation;
  const hashStage = stages.stage4_hash;
  const ocr = stages.stage5_ocr;
  const risk = stages.stage6_risk;

  if (clarity) {
    asset.clarityScore = clarity.qualityScore ?? 0;
    asset.documentAuthentic = clarity.passed === true;
  }

  if (aiGeneration) {
    asset.aiGenerated = aiGeneration.is_generated === true;
  }

  if (manipulation) {
    asset.manipulationDetected =
      manipulation.manipulationDetected === true;
  }

  if (hashStage?.hash) {
    const duplicate = await checkDocumentHashDuplicate(
      hashStage.hash,
      asset._id
    );

    asset.documentHash = hashStage.hash;

    if (duplicate.isDuplicate) {
      asset.duplicateOf = duplicate.duplicateAssetId;
    } else {
      asset.duplicateOf = null;

      await DocumentHash.create({
        hash: hashStage.hash,
        assetId: asset._id,
        ownerId: asset.ownerId,
        uploadDate: new Date(),
      });
    }
  }

  if (ocr?.extractedData) {
    asset.ocrData = ocr.extractedData;

    const ownerName = asset.ocrData.ownerName;
    const userName = user.name;

    if (ownerName && userName) {
      asset.ownershipVerified =
        ownerName.trim().toLowerCase() ===
        userName.trim().toLowerCase();
    }
  }

  if (risk) {
    asset.riskScore = risk.riskScore ?? 0;

    const factors = risk.factors || {};
    const reasons = [];

    if (factors.documentClarity?.score < 10) {
      reasons.push("Poor document quality");
    }

    if (asset.aiGenerated) {
      reasons.push("AI-generated document detected");
    }

    if (asset.manipulationDetected) {
      reasons.push("Document manipulation detected");
    }

    if (asset.duplicateOf) {
      reasons.push("Duplicate document detected");
    }

    if (!asset.ownershipVerified) {
      reasons.push("Ownership validation failed");
    }

    if (risk.decision === "approved") {
      // AI output alone should not be treated as legal title
      // confirmation. Require human compliance approval.
      asset.verificationStatus = "under_review";
      asset.rejectionReason =
        "AI checks passed; awaiting compliance approval";
    } else if (risk.decision === "under_review") {
      asset.verificationStatus = "under_review";
      asset.rejectionReason = reasons.join("; ");
    } else {
      asset.verificationStatus = "rejected";
      asset.rejectionReason =
        reasons.join("; ") || "Verification failed";
    }
  }

  asset.pipelineResults = {
    pipelineVersion: pipelineResult.pipelineVersion,
    pipelineRunAt: new Date(),
    finalDecision: pipelineResult.finalDecision,
    abortedAt: pipelineResult.abortedAt || null,
    abortReason: pipelineResult.abortReason || null,
    stage1_clarity: stages.stage1_clarity || null,
    stage2_ai_generation: stages.stage2_ai_generation || null,
    stage3_manipulation: stages.stage3_manipulation || null,
    stage4_hash: stages.stage4_hash || null,
    stage5_ocr: stages.stage5_ocr || null,
    stage6_risk: stages.stage6_risk || null,
  };

  await asset.save();
}

// ==========================================
// 18. PRIVATE: ETHEREUM ADDRESS VALIDATION
// ==========================================
function ethersAddressIsValid(address) {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}
import multer from "multer";
import path from "path";
import b2Service from "../services/b2Service.js";

// Storage configuration - files are kept in memory and uploaded to
// Backblaze B2; nothing is persisted to the local filesystem.
const storage = multer.memoryStorage();

// File filter. Both checks are anchored: an unanchored /png/ would also accept ".pngx" or "image/png-evil".
const ALLOWED_EXTENSIONS = /^\.(jpe?g|png|pdf)$/;
const ALLOWED_MIME_TYPES = /^(image\/(jpeg|png)|application\/pdf)$/;

const fileFilter = (req, file, cb) => {
  const extname = ALLOWED_EXTENSIONS.test(path.extname(file.originalname).toLowerCase());
  const mimetype = ALLOWED_MIME_TYPES.test(file.mimetype);

  if (extname && mimetype) {
    cb(null, true);
  } else {
    cb(new Error("Only JPEG, JPG, PNG, and PDF files are allowed"));
  }
};

// The extension and MIME type are chosen by the client. Check the real file signature too, so a script or
// HTML file cannot be uploaded by renaming it.
const SIGNATURES = [
  { type: "jpeg", test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "png", test: (b) => b.length > 7 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "pdf", test: (b) => b.length > 4 && b.subarray(0, 5).toString("latin1") === "%PDF-" },
];

const hasAllowedSignature = (file) =>
  Buffer.isBuffer(file.buffer) && SIGNATURES.some((sig) => sig.test(file.buffer));

const uploadedFiles = (req) => {
  const files = [];
  if (req.file) files.push(req.file);
  if (req.files) {
    if (Array.isArray(req.files)) {
      files.push(...req.files);
    } else {
      for (const list of Object.values(req.files)) files.push(...list);
    }
  }
  return files;
};

// Multer configuration
const upload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter,
});

/**
 * Middleware to upload multer files to Backblaze B2.
 * Each uploaded file gets `file.b2Key` and `file.b2Url` ('b2://<key>').
 * @param {string} folder - B2 folder prefix for object keys
 * @returns {Function} Express middleware
 */
const uploadToB2Middleware = (folder = "files") => {
  return async (req, res, next) => {
    try {
      const ownerId = req.user?.userId || req.user?._id || "shared";
      const files = uploadedFiles(req);

      if (files.some((file) => !hasAllowedSignature(file))) {
        return res.status(400).json({
          success: false,
          message: "The uploaded file content does not match an allowed type (JPEG, PNG or PDF)",
        });
      }

      for (const file of files) {
        const ref = await b2Service.toStorageRef(file, folder, ownerId);
        file.b2Key = ref.key;
        file.b2Url = ref.url;
      }

      next();
    } catch (error) {
      console.error("B2 upload middleware error:", error);
      return res.status(500).json({
        success: false,
        message: "Error uploading files",
        error: error.message,
      });
    }
  };
};

export {
  upload,
  uploadToB2Middleware,
};

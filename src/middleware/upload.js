import multer from "multer";
import path from "path";
import b2Service from "../services/b2Service.js";

// Storage configuration - files are kept in memory and uploaded to
// Backblaze B2; nothing is persisted to the local filesystem.
const storage = multer.memoryStorage();

// File filter
const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|pdf/;
  const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
  const mimetype = allowedTypes.test(file.mimetype);

  if (extname && mimetype) {
    cb(null, true);
  } else {
    cb(new Error("Only JPEG, JPG, PNG, and PDF files are allowed"));
  }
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
      const files = [];

      if (req.file) files.push(req.file);
      if (req.files) {
        if (Array.isArray(req.files)) {
          files.push(...req.files);
        } else {
          for (const fieldFiles of Object.values(req.files)) {
            files.push(...fieldFiles);
          }
        }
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

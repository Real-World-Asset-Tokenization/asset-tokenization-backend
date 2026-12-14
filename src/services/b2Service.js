import B2 from "backblaze-b2";
import path from "path";

// Read env lazily — dotenv.config() runs after module imports are evaluated.
const getBucketName = () => process.env.B2_BUCKET_NAME;
const getDownloadUrlTtl = () =>
  Number(process.env.B2_DOWNLOAD_URL_TTL_SECONDS || 604800); // 7 days

let b2 = null;
let bucketId = null;
let authPromise = null;

function getClient() {
  if (!b2) {
    if (!process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY) {
      throw new Error(
        "Backblaze B2 credentials are not configured (B2_KEY_ID / B2_APPLICATION_KEY)"
      );
    }
    if (!getBucketName()) {
      throw new Error("B2_BUCKET_NAME is not configured");
    }
    b2 = new B2({
      applicationKeyId: process.env.B2_KEY_ID,
      applicationKey: process.env.B2_APPLICATION_KEY,
    });
  }
  return b2;
}

async function authorize() {
  const client = getClient();
  if (!authPromise) {
    authPromise = client.authorize().finally(() => {
      authPromise = null;
    });
  }
  await authPromise;
  return client;
}

async function ensureBucketId() {
  if (!bucketId) bucketId = process.env.B2_BUCKET_ID || null;
  if (bucketId) return bucketId;
  const client = await authorize();
  const res = await client.listBuckets();
  const bucketName = getBucketName();
  const bucket = (res.data.buckets || []).find(
    (b) => b.bucketName === bucketName
  );
  if (!bucket) {
    throw new Error(`Backblaze B2 bucket not found: ${bucketName}`);
  }
  bucketId = bucket.bucketId;
  return bucketId;
}

function isAuthError(error) {
  const status = error?.response?.status || error?.status;
  return status === 401 || status === 403;
}

async function withAuthRetry(fn) {
  try {
    return await fn(await authorize());
  } catch (error) {
    if (!isAuthError(error)) throw error;
    // Token may have expired — re-authorize once and retry
    const client = getClient();
    authPromise = client.authorize().finally(() => {
      authPromise = null;
    });
    await authPromise;
    return await fn(client);
  }
}

function sanitizeFileName(name) {
  return String(name || "file")
    .replace(/[^\w.\- ]/g, "_")
    .replace(/\s+/g, "_")
    .slice(-120);
}

function buildObjectKey({ folder, ownerId, fileName, ext }) {
  const safeFolder = sanitizeFileName(folder || "files").replace(/[^\w-]/g, "");
  const owner = ownerId ? String(ownerId) : "shared";
  const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  const base = sanitizeFileName(
    path.parse(fileName || "file").name
  );
  const extension = ext || path.extname(fileName || "").toLowerCase() || "";
  return `${safeFolder}/${owner}/${unique}-${base}${extension}`;
}

/**
 * Upload a buffer to B2.
 * @returns {Promise<{key: string, fileId: string, contentSha1: string}>}
 */
async function uploadBuffer(buffer, { folder, ownerId, fileName, contentType } = {}) {
  const key = buildObjectKey({
    folder,
    ownerId,
    fileName,
    ext: path.extname(fileName || "").toLowerCase(),
  });

  const result = await withAuthRetry(async (client) => {
    const id = await ensureBucketId();
    const { data: uploadAuth } = await client.getUploadUrl({ bucketId: id });
    return client.uploadFile({
      uploadUrl: uploadAuth.uploadUrl,
      uploadAuthToken: uploadAuth.authorizationToken,
      fileName: key,
      data: buffer,
      contentLength: buffer.length,
      mime: contentType || "b2/x-auto",
    });
  });

  return {
    key,
    fileId: result.data?.fileId,
    contentSha1: result.data?.contentSha1,
  };
}

/**
 * Build an authorized (temporary) download URL for a private B2 object.
 * Equivalent to a presigned URL.
 */
async function getAuthorizedDownloadUrl(
  key,
  { ttlSeconds = getDownloadUrlTtl(), downloadFileName } = {}
) {
  if (!key) return null;

  const { authorizationToken } = await withAuthRetry(async (client) => {
    const id = await ensureBucketId();
    const res = await client.getDownloadAuthorization({
      bucketId: id,
      fileNamePrefix: key,
      validDurationInSeconds: Math.min(
        Math.max(1, ttlSeconds),
        604800 // B2 maximum: 7 days
      ),
      b2ContentDisposition: downloadFileName
        ? `attachment; filename="${sanitizeFileName(downloadFileName)}"`
        : undefined,
    });
    return res.data;
  });

  const client = await authorize();
  const separator = key.includes("?") ? "&" : "?";
  return `${client.downloadUrl}/file/${getBucketName()}/${key}${separator}Authorization=${authorizationToken}`;
}

/**
 * Resolve a stored file reference to a URL the client can use.
 * - 'b2://<key>'  → fresh authorized B2 download URL
 * - 'http(s)://'  → returned as-is (external URLs & legacy /uploads links)
 * - bare local path → legacy '/uploads/<basename>' URL
 */
async function resolveStoredUrl(value, options = {}) {
  if (!value || typeof value !== "string") return value || null;

  if (value.startsWith("b2://")) {
    return getAuthorizedDownloadUrl(value.slice(5), options);
  }

  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  // Legacy local filesystem path → absolute /uploads URL
  const base = process.env.BACKEND_PUBLIC_URL || "http://localhost:5001";
  const baseName = value.split(/[\\/]/).pop();
  return `${base}/uploads/${baseName}`;
}

/**
 * Resolve a stored reference to a directly fetchable http(s) URL
 * (used by verification pipelines that download the file).
 */
async function resolveForFetch(value, options = {}) {
  const resolved = await resolveStoredUrl(value, options);
  if (!resolved) return null;
  if (/^https?:\/\//i.test(resolved)) return resolved;
  const base = process.env.BACKEND_PUBLIC_URL || "http://localhost:5001";
  return resolved.startsWith("/") ? `${base}${resolved}` : resolved;
}

/**
 * Download a B2 object to a local temp path.
 */
async function downloadToFile(key, destPath) {
  await withAuthRetry(async (client) => {
    const response = await client.downloadFileByName({
      bucketName: getBucketName(),
      fileName: key,
      responseType: "stream",
    });
    const { createWriteStream } = await import("fs");
    const writer = createWriteStream(destPath);
    response.data.pipe(writer);
    await new Promise((resolve, reject) => {
      writer.on("finish", resolve);
      writer.on("error", reject);
      response.data.on("error", reject);
    });
  });
  return destPath;
}

/**
 * Delete a B2 object by key (best-effort; swallows errors).
 */
async function deleteByKey(key) {
  if (!key || typeof key !== "string") return false;
  const cleanKey = key.startsWith("b2://") ? key.slice(5) : key;
  try {
    await withAuthRetry(async (client) => {
      const id = await ensureBucketId();
      const list = await client.listFileNames({
        bucketId: id,
        startFileName: cleanKey,
        maxFileCount: 1,
      });
      const file = (list.data.files || []).find(
        (f) => f.fileName === cleanKey
      );
      if (!file) return;
      await client.deleteFileVersion({
        fileId: file.fileId,
        fileName: cleanKey,
      });
    });
    return true;
  } catch (error) {
    console.error(`[B2] Failed to delete ${cleanKey}:`, error.message);
    return false;
  }
}

/**
 * Delete a stored reference if it points to B2.
 */
async function deleteStoredRef(value) {
  if (!value || typeof value !== "string" || !value.startsWith("b2://")) {
    return false;
  }
  return deleteByKey(value.slice(5));
}

/**
 * Multer-file → B2 upload helper used by the upload middleware.
 * @returns {{ url: string, publicId: string, key: string }}
 */
async function toStorageRef(file, folder, ownerId) {
  const { key } = await uploadBuffer(file.buffer, {
    folder,
    ownerId,
    fileName: file.originalname,
    contentType: file.mimetype,
  });
  return {
    url: `b2://${key}`,
    publicId: key,
    key,
  };
}

export default {
  uploadBuffer,
  getAuthorizedDownloadUrl,
  resolveStoredUrl,
  resolveForFetch,
  downloadToFile,
  deleteByKey,
  deleteStoredRef,
  toStorageRef,
};

export {
  uploadBuffer,
  getAuthorizedDownloadUrl,
  resolveStoredUrl,
  resolveForFetch,
  downloadToFile,
  deleteByKey,
  deleteStoredRef,
  toStorageRef,
};

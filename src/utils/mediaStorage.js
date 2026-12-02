import crypto from 'crypto';
import { Storage } from '@google-cloud/storage';

let storageClient = null;
const STORAGE_RETRY_DELAYS_MS = [250, 800, 1800];
const MAX_MEDIA_UPLOAD_BYTES = 6 * 1024 * 1024;

function trimString(value = '') {
  return String(value || '').trim();
}

function normalizeBucketName(value = '') {
  return trimString(value).replace(/^gs:\/\//i, '').replace(/^\/+|\/+$/g, '');
}

function escapeFileSegment(value = '') {
  return trimString(value)
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function isHttpUrl(value = '') {
  return /^https?:\/\//i.test(trimString(value));
}

function isSignedMediaUrl(value = '') {
  return /[?&](x-goog-algorithm|googleaccessid|signature)=/i.test(trimString(value));
}

export function isDataUrl(value = '') {
  return /^data:[^;,]+;base64,/i.test(trimString(value));
}

function getMimeExtension(mimeType = '') {
  const mime = trimString(mimeType).toLowerCase();
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'application/pdf': 'pdf'
  };
  if (map[mime]) return map[mime];
  const parts = mime.split('/');
  return escapeFileSegment(parts[1] || 'bin') || 'bin';
}

function parseDataUrl(dataUrl = '') {
  const raw = trimString(dataUrl);
  const match = raw.match(/^data:([^;,]+);base64,(.+)$/i);
  if (!match) {
    throw new Error('Unsupported media format');
  }
  const mimeType = trimString(match[1]).toLowerCase() || 'application/octet-stream';
  const base64 = trimString(match[2]);
  return {
    mimeType,
    buffer: Buffer.from(base64, 'base64')
  };
}

function getProjectId() {
  return trimString(process.env.GCS_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '');
}

function getBucketName() {
  const envBucket = normalizeBucketName(process.env.GCS_BUCKET_NAME || process.env.GOOGLE_CLOUD_STORAGE_BUCKET || '');
  if (envBucket) return envBucket;
  const projectId = getProjectId();
  return projectId ? `${projectId}.firebasestorage.app` : '';
}

function getCredentials() {
  const clientEmail = trimString(process.env.GCS_CLIENT_EMAIL || process.env.GOOGLE_CLIENT_EMAIL || '');
  const privateKey = String(process.env.GCS_PRIVATE_KEY || process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  return {
    client_email: clientEmail,
    private_key: privateKey
  };
}

export function isMediaStorageConfigured() {
  const projectId = getProjectId();
  const bucketName = getBucketName();
  const credentials = getCredentials();
  return !!(projectId && bucketName && credentials.client_email && credentials.private_key);
}

function resetStorageClient() {
  storageClient = null;
}

function sleep(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStorageError(error) {
  const message = trimString(error?.message || '').toLowerCase();
  const code = trimString(error?.code || error?.name || '').toLowerCase();
  const status = Number(error?.statusCode || error?.status || 0);
  if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  if (['econnreset', 'etimedout', 'eai_again', 'enotfound', 'und_err_socket'].includes(code)) return true;
  return [
    'premature close',
    'stream was destroyed',
    'cannot call write after a stream was destroyed',
    'socket hang up',
    'connection reset',
    'fetch failed',
    'deadline exceeded',
    'timed out',
    'temporarily unavailable'
  ].some((token) => message.includes(token));
}

async function withStorageRetry(work) {
  let lastError = null;
  for (let attempt = 0; attempt <= STORAGE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (!isRetryableStorageError(error) || attempt === STORAGE_RETRY_DELAYS_MS.length) {
        throw error;
      }
      resetStorageClient();
      await sleep(STORAGE_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError || new Error('Media upload failed');
}

const MEDIA_STORAGE_TIMEOUT_MS = 12000;

function withMediaTimeout(work, label = 'Media storage') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} did not respond`));
    }, MEDIA_STORAGE_TIMEOUT_MS);
    Promise.resolve()
      .then(work)
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function getStorageClient() {
  if (storageClient) return storageClient;
  if (!isMediaStorageConfigured()) {
    throw new Error('Google Cloud Storage is not fully configured');
  }
  storageClient = new Storage({
    projectId: getProjectId(),
    credentials: getCredentials(),
    timeout: MEDIA_STORAGE_TIMEOUT_MS,
    retryOptions: { autoRetry: false, maxRetries: 0 }
  });
  return storageClient;
}

function getSignedUrlExpiry() {
  const ttlDays = Number(process.env.GCS_SIGNED_URL_TTL_DAYS || 3650);
  const safeDays = Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : 3650;
  return Date.now() + (safeDays * 24 * 60 * 60 * 1000);
}

function extractObjectPathFromUrl(value = '') {
  const raw = trimString(value);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const bucketName = getBucketName();
    const host = trimString(parsed.hostname).toLowerCase();
    const pathname = trimString(parsed.pathname).replace(/^\/+/, '');
    if (host === 'storage.googleapis.com') {
      const parts = pathname.split('/');
      if (parts[0] !== bucketName) return '';
      return decodeURIComponent(parts.slice(1).join('/'));
    }
    if (host === `${bucketName}.storage.googleapis.com`) {
      return decodeURIComponent(pathname);
    }
    return '';
  } catch {
    return '';
  }
}

function buildObjectPath({
  tenantId = '',
  folder = 'media',
  originalName = '',
  mimeType = ''
} = {}) {
  const safeTenant = escapeFileSegment(tenantId) || 'shared';
  const safeFolder = escapeFileSegment(folder) || 'media';
  const safeBase = escapeFileSegment(originalName) || 'file';
  const extension = getMimeExtension(mimeType);
  const stamp = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  return `${safeTenant}/${safeFolder}/${safeBase}-${stamp}.${extension}`;
}

async function buildSignedReadUrl(objectPath = '') {
  const safeObjectPath = trimString(objectPath);
  if (!safeObjectPath) return '';
  const [signedUrl] = await withStorageRetry(async () => withMediaTimeout(() => {
    const bucket = getStorageClient().bucket(getBucketName());
    const file = bucket.file(safeObjectPath);
    return file.getSignedUrl({
      version: 'v2',
      action: 'read',
      expires: getSignedUrlExpiry()
    });
  }, 'Media storage'));
  return signedUrl;
}

export async function signMediaUrl(value) {
  const raw = trimString(value);
  if (!raw || !isHttpUrl(raw) || isSignedMediaUrl(raw)) return raw;
  const objectPath = extractObjectPathFromUrl(raw);
  if (!objectPath) return raw;
  if (!isMediaStorageConfigured()) {
    throw new Error('Media storage is not configured. Add Google Cloud Storage environment values.');
  }
  return buildSignedReadUrl(objectPath);
}

export async function uploadMediaString(value, options = {}) {
  const raw = trimString(value);
  if (!raw) return '';
  if (isHttpUrl(raw)) return signMediaUrl(raw);
  if (!isDataUrl(raw)) return raw;
  if (!isMediaStorageConfigured()) {
    throw new Error('Media storage is not configured. Add Google Cloud Storage environment values.');
  }
  const { mimeType, buffer } = parseDataUrl(raw);
  if (buffer.length > MAX_MEDIA_UPLOAD_BYTES) {
    throw new Error('Upload is too large (max 6MB)');
  }
  const objectPath = buildObjectPath({
    tenantId: options.tenantId,
    folder: options.folder,
    originalName: options.originalName,
    mimeType
  });
  await withStorageRetry(async () => withMediaTimeout(async () => {
    const bucket = getStorageClient().bucket(getBucketName());
    const file = bucket.file(objectPath);
    await file.save(buffer, {
      resumable: false,
      timeout: MEDIA_STORAGE_TIMEOUT_MS,
      metadata: {
        contentType: mimeType,
        cacheControl: 'public, max-age=31536000, immutable'
      }
    });
  }, 'Media upload'));
  return buildSignedReadUrl(objectPath);
}

export async function uploadMediaArray(values, buildOptions) {
  const items = Array.isArray(values) ? values : [];
  return Promise.all(items.map((value, index) => uploadMediaString(
    value,
    typeof buildOptions === 'function' ? (buildOptions(value, index) || {}) : (buildOptions || {})
  )));
}

export function sanitizeMediaForLogs(value) {
  if (typeof value === 'string') {
    const raw = trimString(value);
    if (isDataUrl(raw)) return '[media-data-url]';
    return raw.length > 4000 ? `${raw.slice(0, 4000)}...[truncated]` : raw;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeMediaForLogs(item));
  if (value && typeof value === 'object') {
    const out = {};
    Object.entries(value).forEach(([key, item]) => {
      out[key] = sanitizeMediaForLogs(item);
    });
    return out;
  }
  return value;
}

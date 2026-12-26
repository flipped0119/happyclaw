import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import sharp from 'sharp';

import { DATA_DIR, MAX_CHUNKED_UPLOAD_BYTES } from './config.js';
import { logger } from './logger.js';
import { isRealpathInside } from './utils.js';

/**
 * Content-addressed binary attachment storage and chunked resumable uploads
 * (inspired by Alma G161):
 * - Files are written once under `data/attachments/<userDir>/<sha256_16>.<ext>`
 *   using atomic link / O_EXCL so identical payloads deduplicate cleanly.
 * - Large uploads stream chunks into `data/attachments/.uploads/<userDir>/<uploadId>.part`
 *   with offset verification (HTTP 409 returns `{ size }` for resumption) and
 *   atomic finalization without buffering full files in RAM.
 */

export const ATTACHMENT_REF_RE = /^[a-f0-9]{16}\.[a-z0-9]{1,10}$/;
export const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per chunk
export const MAX_SINGLE_UPLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB single-shot
export const STALE_PART_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_IMAGE_PROBE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_PROBE_PIXELS = 40_000_000;

const SAFE_USER_DIR_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  json: 'application/json',
  zip: 'application/zip',
  gz: 'application/gzip',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
};

export interface StoredAttachmentMeta {
  ref: string;
  sha256: string;
  mimeType: string;
  name?: string;
  size: number;
  width?: number;
  height?: number;
}

export interface ResolvedAttachmentFile {
  absolutePath: string;
  size: number;
  mtimeMs: number;
  ino: number;
  mimeType: string;
}

export class ChunkedUploadError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 413,
    message: string,
    public readonly size?: number,
  ) {
    super(message);
    this.name = 'ChunkedUploadError';
  }
}

export function defaultAttachmentsRoot(): string {
  return path.join(DATA_DIR, 'attachments');
}

function safeUserDirName(userId: string): string {
  const trimmed = userId.trim();
  if (
    SAFE_USER_DIR_RE.test(trimmed) &&
    trimmed !== '.uploads' &&
    trimmed !== '.' &&
    trimmed !== '..'
  ) {
    return trimmed;
  }
  const hash = crypto.createHash('sha256').update(userId).digest('hex');
  return `u_${hash.slice(0, 24)}`;
}

function userAttachmentsDir(userId: string, rootDir?: string): string {
  return path.join(
    rootDir ?? defaultAttachmentsRoot(),
    safeUserDirName(userId),
  );
}

function userUploadsDir(userId: string, rootDir?: string): string {
  return path.join(
    rootDir ?? defaultAttachmentsRoot(),
    '.uploads',
    safeUserDirName(userId),
  );
}

export function normalizeMimeType(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return 'application/octet-stream';
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    !base ||
    base.length > 128 ||
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base)
  ) {
    return 'application/octet-stream';
  }
  return base;
}

export function sanitizeDisplayFilename(
  raw?: string | null,
): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let decoded = raw.trim();
  if (!decoded) return undefined;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw value when caller sent an unencoded literal '%'
  }
  const base = path.posix.basename(decoded.replace(/\\/g, '/')).trim();
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255);
  if (!cleaned || cleaned === '.' || cleaned === '..') return undefined;
  return cleaned;
}

export function deriveAttachmentExt(
  mimeType?: string | null,
  filename?: string | null,
): string {
  const normMime = normalizeMimeType(mimeType);
  const fromMime = MIME_TO_EXT[normMime];
  if (fromMime) return fromMime;

  const cleanName = sanitizeDisplayFilename(filename);
  if (cleanName) {
    const ext = path.posix.extname(cleanName).slice(1).toLowerCase();
    if (/^[a-z0-9]{1,10}$/.test(ext)) return ext;
  }
  return 'bin';
}

export function mimeTypeFromRef(ref: string): string {
  const dot = ref.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = ref.slice(dot + 1).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

function writeBufferWriteOnceSync(targetPath: string, buffer: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) return;

  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o640 });
    try {
      fs.linkSync(tmpPath, targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      // Filesystem without hard links: fall back to exclusive write.
      try {
        const fd = fs.openSync(
          targetPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o640,
        );
        try {
          fs.writeFileSync(fd, buffer);
        } finally {
          fs.closeSync(fd);
        }
      } catch (fallbackErr) {
        if ((fallbackErr as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw fallbackErr;
        }
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already removed or never created */
    }
  }
}

async function linkOrCopyExclusive(
  srcPath: string,
  dstPath: string,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
  try {
    await fs.promises.link(srcPath, dstPath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return;
  }
  // Fallback when hard links are unsupported across devices/filesystems.
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(
      dstPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o640,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw err;
  }
  try {
    await pipeline(fs.createReadStream(srcPath), handle.createWriteStream());
  } catch (err) {
    await fs.promises.rm(dstPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function probeImageDimensions(
  input: Buffer | string,
  mimeType: string,
  size: number,
): Promise<{ width?: number; height?: number }> {
  if (
    !mimeType.startsWith('image/') ||
    size <= 0 ||
    size > MAX_IMAGE_PROBE_BYTES
  ) {
    return {};
  }
  try {
    const meta = await sharp(input, {
      limitInputPixels: MAX_IMAGE_PROBE_PIXELS,
      failOn: 'none',
    }).metadata();
    const width =
      typeof meta.width === 'number' && meta.width > 0 ? meta.width : undefined;
    const height =
      typeof meta.height === 'number' && meta.height > 0
        ? meta.height
        : undefined;
    return { width, height };
  } catch {
    return {};
  }
}

export function storeAttachmentBufferSync(params: {
  userId: string;
  buffer: Buffer;
  mimeType?: string | null;
  filename?: string | null;
  rootDir?: string;
}): StoredAttachmentMeta {
  const mimeType = normalizeMimeType(params.mimeType);
  const name = sanitizeDisplayFilename(params.filename);
  const ext = deriveAttachmentExt(mimeType, name);
  const sha256 = crypto
    .createHash('sha256')
    .update(params.buffer)
    .digest('hex');
  const ref = `${sha256.slice(0, 16)}.${ext}`;
  const targetPath = path.join(
    userAttachmentsDir(params.userId, params.rootDir),
    ref,
  );
  writeBufferWriteOnceSync(targetPath, params.buffer);
  return {
    ref,
    sha256,
    mimeType:
      mimeType === 'application/octet-stream' ? mimeTypeFromRef(ref) : mimeType,
    ...(name ? { name } : {}),
    size: params.buffer.length,
  };
}

export async function storeAttachmentBuffer(params: {
  userId: string;
  buffer: Buffer;
  mimeType?: string | null;
  filename?: string | null;
  rootDir?: string;
}): Promise<StoredAttachmentMeta> {
  const meta = storeAttachmentBufferSync(params);
  const dims = await probeImageDimensions(
    params.buffer,
    meta.mimeType,
    meta.size,
  );
  return {
    ...meta,
    ...(dims.width ? { width: dims.width } : {}),
    ...(dims.height ? { height: dims.height } : {}),
  };
}

export function resolveAttachmentPath(
  userId: string,
  ref: string,
  rootDir?: string,
): ResolvedAttachmentFile | null {
  if (!userId || typeof ref !== 'string' || !ATTACHMENT_REF_RE.test(ref)) {
    return null;
  }
  const userDir = userAttachmentsDir(userId, rootDir);
  const targetPath = path.join(userDir, ref);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch {
    return null;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
  if (!isRealpathInside(targetPath, userDir)) return null;
  return {
    absolutePath: targetPath,
    size: lstat.size,
    mtimeMs: lstat.mtimeMs,
    ino: lstat.ino,
    mimeType: mimeTypeFromRef(ref),
  };
}

export function readAttachmentBuffer(
  userId: string,
  ref: string,
  rootDir?: string,
): { buffer: Buffer; mimeType: string; size: number } | null {
  const resolved = resolveAttachmentPath(userId, ref, rootDir);
  if (!resolved) return null;
  try {
    const buffer = fs.readFileSync(resolved.absolutePath);
    return {
      buffer,
      mimeType: resolved.mimeType,
      size: buffer.length,
    };
  } catch {
    return null;
  }
}

// Per-(userId, uploadId) async mutex so concurrent chunk requests never interleave.
const uploadLocks = new Map<string, Promise<void>>();

async function withUploadLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = uploadLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  uploadLocks.set(key, tail);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (uploadLocks.get(key) === tail) {
      uploadLocks.delete(key);
    }
  }
}

function uploadPartPath(
  userId: string,
  uploadId: string,
  rootDir?: string,
): string {
  if (!UPLOAD_ID_RE.test(uploadId)) {
    throw new ChunkedUploadError(400, 'Invalid upload id');
  }
  return path.join(userUploadsDir(userId, rootDir), `${uploadId}.part`);
}

async function currentPartSize(partPath: string): Promise<number> {
  try {
    const st = await fs.promises.lstat(partPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new ChunkedUploadError(400, 'Invalid upload part');
    }
    return st.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

export async function appendUploadChunk(params: {
  userId: string;
  uploadId: string;
  offset: number;
  chunk: Buffer;
  maxTotalBytes?: number;
  rootDir?: string;
}): Promise<{ size: number }> {
  const { userId, uploadId, offset, chunk, rootDir } = params;
  const maxTotalBytes = params.maxTotalBytes ?? MAX_CHUNKED_UPLOAD_BYTES;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new ChunkedUploadError(400, 'Invalid chunk offset');
  }
  if (chunk.length === 0) {
    throw new ChunkedUploadError(400, 'Chunk body is empty');
  }
  if (chunk.length > MAX_CHUNK_BYTES) {
    throw new ChunkedUploadError(413, `Chunk exceeds ${MAX_CHUNK_BYTES} bytes`);
  }
  const partPath = uploadPartPath(userId, uploadId, rootDir);
  const lockKey = `${userId}\0${uploadId}\0${rootDir ?? ''}`;

  return withUploadLock(lockKey, async () => {
    await fs.promises.mkdir(path.dirname(partPath), { recursive: true });
    let size = await currentPartSize(partPath);

    if (offset === 0 && size > 0) {
      await fs.promises.truncate(partPath, 0);
      size = 0;
    }
    if (offset !== size) {
      throw new ChunkedUploadError(
        409,
        `Upload is at offset ${size}, not ${offset}`,
        size,
      );
    }
    if (size + chunk.length > maxTotalBytes) {
      throw new ChunkedUploadError(
        413,
        `Upload exceeds maximum size of ${maxTotalBytes} bytes`,
      );
    }

    const handle = await fs.promises.open(
      partPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
      0o640,
    );
    try {
      await handle.write(chunk);
    } finally {
      await handle.close();
    }
    return { size: size + chunk.length };
  });
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

export async function pruneStaleUploadParts(
  uploadsDir: string,
  maxAgeMs = STALE_PART_TTL_MS,
  nowMs = Date.now(),
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(uploadsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.part')) continue;
    const full = path.join(uploadsDir, entry.name);
    try {
      const st = await fs.promises.stat(full);
      if (nowMs - st.mtimeMs > maxAgeMs) {
        await fs.promises.unlink(full);
        removed += 1;
      }
    } catch {
      /* ignore race */
    }
  }
  return removed;
}

export async function finishChunkedUpload(params: {
  userId: string;
  uploadId: string;
  expectedSize: number;
  filename?: string | null;
  mimeType?: string | null;
  rootDir?: string;
}): Promise<StoredAttachmentMeta> {
  const { userId, uploadId, expectedSize, filename, mimeType, rootDir } =
    params;
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new ChunkedUploadError(400, 'Invalid expected size');
  }
  const partPath = uploadPartPath(userId, uploadId, rootDir);
  const lockKey = `${userId}\0${uploadId}\0${rootDir ?? ''}`;

  return withUploadLock(lockKey, async () => {
    const have = await currentPartSize(partPath);
    if (have !== expectedSize) {
      throw new ChunkedUploadError(
        409,
        `Upload has ${have} of ${expectedSize} bytes`,
        have,
      );
    }

    const sha256 = await hashFileSha256(partPath);
    const cleanName = sanitizeDisplayFilename(filename);
    const normMime = normalizeMimeType(mimeType);
    const ext = deriveAttachmentExt(normMime, cleanName);
    const ref = `${sha256.slice(0, 16)}.${ext}`;
    const targetPath = path.join(userAttachmentsDir(userId, rootDir), ref);

    await linkOrCopyExclusive(partPath, targetPath);
    await fs.promises.rm(partPath, { force: true }).catch(() => {});

    void pruneStaleUploadParts(path.dirname(partPath)).catch((err) => {
      logger.debug({ err }, 'Failed to prune stale attachment upload parts');
    });

    const finalMime =
      normMime === 'application/octet-stream' ? mimeTypeFromRef(ref) : normMime;
    const dims = await probeImageDimensions(targetPath, finalMime, have);
    return {
      ref,
      sha256,
      mimeType: finalMime,
      ...(cleanName ? { name: cleanName } : {}),
      size: have,
      ...(dims.width ? { width: dims.width } : {}),
      ...(dims.height ? { height: dims.height } : {}),
    };
  });
}

export async function consumeChunkedUploadPart<T>(
  params: {
    userId: string;
    uploadId: string;
    expectedSize: number;
    rootDir?: string;
  },
  consume: (partPath: string, size: number) => Promise<T>,
): Promise<T> {
  const { userId, uploadId, expectedSize, rootDir } = params;
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new ChunkedUploadError(400, 'Invalid expected size');
  }
  const partPath = uploadPartPath(userId, uploadId, rootDir);
  const lockKey = `${userId}\0${uploadId}\0${rootDir ?? ''}`;

  return withUploadLock(lockKey, async () => {
    const have = await currentPartSize(partPath);
    if (have !== expectedSize) {
      throw new ChunkedUploadError(
        409,
        `Upload has ${have} of ${expectedSize} bytes`,
        have,
      );
    }
    const result = await consume(partPath, have);
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    void pruneStaleUploadParts(path.dirname(partPath)).catch((err) => {
      logger.debug({ err }, 'Failed to prune stale attachment upload parts');
    });
    return result;
  });
}

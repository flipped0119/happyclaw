import {
  ATTACHMENT_REF_RE,
  normalizeMimeType,
  readAttachmentBuffer,
  resolveAttachmentPath,
  sanitizeDisplayFilename,
  storeAttachmentBufferSync,
} from './attachment-store.js';
import { detectImageMimeTypeFromBase64Strict } from './image-detector.js';
import { logger } from './logger.js';

/** Inline images at or above this decoded size are auto-externalized out of SQLite. */
export const EXTERNALIZE_IMAGE_MIN_BYTES = 4 * 1024;

export interface ImageAttachmentInput {
  type?: unknown;
  data?: unknown;
  ref?: unknown;
  ownerId?: unknown;
  mimeType?: unknown;
  name?: unknown;
  size?: unknown;
  width?: unknown;
  height?: unknown;
}

export interface NormalizedImageAttachment {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface StoredExternalAttachment {
  type: 'image' | 'file';
  ref: string;
  ownerId: string;
  mimeType: string;
  name?: string;
  size: number;
  width?: number;
  height?: number;
}

export type PersistedMessageAttachment =
  | NormalizedImageAttachment
  | StoredExternalAttachment;

interface NormalizeOptions {
  onMimeMismatch?: (ctx: {
    declaredMime: string;
    detectedMime: string;
  }) => void;
  attachmentRootDir?: string;
}

const DATA_URL_BASE64_RE = /^\s*data:([^;,]+);base64,(.*)\s*$/is;

function normalizeImageMimeType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lowered = raw.trim().toLowerCase();
  if (!lowered.startsWith('image/')) return undefined;
  return lowered;
}

function unwrapBase64Payload(raw: string): {
  base64: string;
  hintedMime?: string;
} {
  const match = DATA_URL_BASE64_RE.exec(raw);
  if (!match) return { base64: raw.replace(/\s+/g, '') };
  return {
    hintedMime: normalizeImageMimeType(match[1]),
    base64: match[2].replace(/\s+/g, ''),
  };
}

function resolveImageMimeType(
  declaredMime: string | undefined,
  detectedMime: string | null,
  options?: NormalizeOptions,
): string {
  if (declaredMime && detectedMime && declaredMime !== detectedMime) {
    options?.onMimeMismatch?.({ declaredMime, detectedMime });
    return detectedMime;
  }
  if (declaredMime) return declaredMime;
  if (detectedMime) return detectedMime;
  return 'image/jpeg';
}

export function normalizeImageAttachment(
  input: ImageAttachmentInput,
  options?: NormalizeOptions,
): NormalizedImageAttachment | null {
  // 历史附件数据可能缺少 type 字段，缺失时默认视为 image
  if ((input.type ?? 'image') !== 'image') return null;

  // Content-addressed externalized image reference
  if (
    typeof input.ref === 'string' &&
    ATTACHMENT_REF_RE.test(input.ref) &&
    typeof input.ownerId === 'string' &&
    input.ownerId.length > 0 &&
    (typeof input.data !== 'string' || input.data.length === 0)
  ) {
    const loaded = readAttachmentBuffer(
      input.ownerId,
      input.ref,
      options?.attachmentRootDir,
    );
    if (!loaded) return null;
    const base64 = loaded.buffer.toString('base64');
    const declared =
      normalizeImageMimeType(input.mimeType) ||
      normalizeImageMimeType(loaded.mimeType);
    const detected = detectImageMimeTypeFromBase64Strict(base64);
    const mimeType = resolveImageMimeType(declared, detected, options);
    return {
      type: 'image',
      data: base64,
      mimeType,
    };
  }

  if (typeof input.data !== 'string' || input.data.length === 0) return null;

  const { base64, hintedMime } = unwrapBase64Payload(input.data);
  if (base64.length === 0) return null;

  const declared = normalizeImageMimeType(input.mimeType) || hintedMime;
  const detected = detectImageMimeTypeFromBase64Strict(base64);
  const mimeType = resolveImageMimeType(declared, detected, options);

  return {
    type: 'image',
    data: base64,
    mimeType,
  };
}

export function normalizeImageAttachments(
  inputs: unknown,
  options?: NormalizeOptions,
): NormalizedImageAttachment[] {
  if (!Array.isArray(inputs)) return [];
  const normalized: NormalizedImageAttachment[] = [];
  for (const item of inputs) {
    if (!item || typeof item !== 'object') continue;
    const out = normalizeImageAttachment(item as ImageAttachmentInput, options);
    if (out) normalized.push(out);
  }
  return normalized;
}

export function toAgentImages(
  attachments: NormalizedImageAttachment[] | undefined,
): Array<{ data: string; mimeType: string }> | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((att) => ({
    data: att.data,
    mimeType: att.mimeType,
  }));
}

export type PreparedAttachmentsResult =
  | {
      ok: true;
      storedAttachments: PersistedMessageAttachment[];
      agentImages: NormalizedImageAttachment[];
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validate and prepare incoming Web/App message attachments for durable storage:
 * - Content-addressed `ref` entries are verified against `userId`'s attachment store
 *   and kept as lightweight references in SQLite (images are also loaded into
 *   `agentImages` for the active turn).
 * - Inline base64 images >= 4 KiB are automatically externalized to the
 *   content-addressed attachment store so SQLite `messages.attachments` does not
 *   bloat with megabytes of base64. Falls back to inline storage if disk write fails.
 */
export function prepareMessageAttachmentsForStorage(
  userId: string,
  inputs: unknown,
  options?: NormalizeOptions & { externalizeMinBytes?: number },
): PreparedAttachmentsResult {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return { ok: true, storedAttachments: [], agentImages: [] };
  }

  const externalizeMinBytes =
    options?.externalizeMinBytes ?? EXTERNALIZE_IMAGE_MIN_BYTES;
  const storedAttachments: PersistedMessageAttachment[] = [];
  const agentImages: NormalizedImageAttachment[] = [];

  for (const raw of inputs) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as ImageAttachmentInput;

    // 1. Pre-uploaded content-addressed reference
    if (typeof item.ref === 'string' && item.ref.length > 0) {
      if (!ATTACHMENT_REF_RE.test(item.ref)) {
        return {
          ok: false,
          error: `Invalid attachment reference: ${item.ref}`,
        };
      }
      const resolved = resolveAttachmentPath(
        userId,
        item.ref,
        options?.attachmentRootDir,
      );
      if (!resolved) {
        return { ok: false, error: `Attachment not found: ${item.ref}` };
      }
      const kind = item.type === 'file' ? 'file' : 'image';
      const cleanName = sanitizeDisplayFilename(
        typeof item.name === 'string' ? item.name : undefined,
      );
      const width =
        typeof item.width === 'number' &&
        Number.isInteger(item.width) &&
        item.width > 0
          ? item.width
          : undefined;
      const height =
        typeof item.height === 'number' &&
        Number.isInteger(item.height) &&
        item.height > 0
          ? item.height
          : undefined;

      if (kind === 'image') {
        const loaded = readAttachmentBuffer(
          userId,
          item.ref,
          options?.attachmentRootDir,
        );
        if (!loaded) {
          return { ok: false, error: `Attachment not readable: ${item.ref}` };
        }
        const base64 = loaded.buffer.toString('base64');
        const declared =
          normalizeImageMimeType(item.mimeType) ||
          normalizeImageMimeType(loaded.mimeType);
        const detected = detectImageMimeTypeFromBase64Strict(base64);
        const mimeType = resolveImageMimeType(declared, detected, options);
        agentImages.push({ type: 'image', data: base64, mimeType });
        storedAttachments.push({
          type: 'image',
          ref: item.ref,
          ownerId: userId,
          mimeType,
          ...(cleanName ? { name: cleanName } : {}),
          size: loaded.size,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        });
      } else {
        const mimeType =
          typeof item.mimeType === 'string' && item.mimeType.trim()
            ? normalizeMimeType(item.mimeType)
            : resolved.mimeType;
        storedAttachments.push({
          type: 'file',
          ref: item.ref,
          ownerId: userId,
          mimeType,
          ...(cleanName ? { name: cleanName } : {}),
          size: resolved.size,
        });
      }
      continue;
    }

    // 2. Legacy inline base64 image
    const normalized = normalizeImageAttachment(item, options);
    if (!normalized) continue;
    agentImages.push(normalized);

    const decoded = Buffer.from(normalized.data, 'base64');
    if (decoded.length >= externalizeMinBytes && userId) {
      try {
        const cleanName = sanitizeDisplayFilename(
          typeof item.name === 'string' ? item.name : undefined,
        );
        const stored = storeAttachmentBufferSync({
          userId,
          buffer: decoded,
          mimeType: normalized.mimeType,
          filename: cleanName,
          rootDir: options?.attachmentRootDir,
        });
        storedAttachments.push({
          type: 'image',
          ref: stored.ref,
          ownerId: userId,
          mimeType: normalized.mimeType,
          ...(stored.name ? { name: stored.name } : {}),
          size: stored.size,
        });
        continue;
      } catch (err) {
        logger.warn(
          { err, userId },
          'Failed to externalize inline image attachment; falling back to inline DB storage',
        );
      }
    }

    storedAttachments.push(normalized);
  }

  return { ok: true, storedAttachments, agentImages };
}

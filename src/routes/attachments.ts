import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { Hono, type Context } from 'hono';

import {
  ChunkedUploadError,
  MAX_CHUNK_BYTES,
  MAX_SINGLE_UPLOAD_BYTES,
  appendUploadChunk,
  consumeChunkedUploadPart,
  finishChunkedUpload,
  normalizeMimeType,
  resolveAttachmentPath,
  sanitizeDisplayFilename,
  storeAttachmentBuffer,
} from '../attachment-store.js';
import { checkStorageLimit, isBillingEnabled } from '../billing.js';
import { getRegisteredGroup } from '../db.js';
import {
  getFileRoot,
  getGroupStorageUsage,
  invalidateGroupStorageUsage,
  isSystemPath,
  validateAndResolvePath,
} from '../file-manager.js';
import { canAccessGroup } from '../group-acl.js';
import { logger } from '../logger.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  resolveWorkspaceProjectRoot,
  workspaceSessionFromQuery,
} from '../session-worktree.js';
import type { AuthUser, RegisteredGroup } from '../types.js';
import { isRealpathInside } from '../utils.js';
import {
  hasHostExecutionPermission,
  isHostExecutionGroup,
  type Variables,
} from '../web-context.js';
import { workspaceDirOf } from '../workspace-dir.js';

const attachmentRoutes = new Hono<{ Variables: Variables }>();

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

async function readBoundedRawBody(
  request: Request,
  maxBytes: number,
): Promise<Buffer> {
  const contentLengthRaw = request.headers.get('content-length');
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }
  const stream = request.body;
  if (!stream) return Buffer.alloc(0);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function parseSingleRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | null {
  if (fileSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return null;
    if (suffixLength >= fileSize) return { start: 0, end: fileSize - 1 };
    return { start: fileSize - suffixLength, end: fileSize - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isInteger(start) || start < 0 || start >= fileSize) return null;
  const parsedEnd = rawEnd ? Number(rawEnd) : fileSize - 1;
  if (!Number.isInteger(parsedEnd) || parsedEnd < start) return null;
  return { start, end: Math.min(parsedEnd, fileSize - 1) };
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
  return header
    .split(',')
    .some((tag) => tag.trim() === '*' || opaque(tag) === opaque(etag));
}

function parseNonNegativeSafeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function getFileRootOverride(
  group: RegisteredGroup,
  agentId: string | null,
): string | undefined {
  const root = resolveWorkspaceProjectRoot(group, { agentId });
  return root === workspaceDirOf(group.folder) ? undefined : root;
}

function handleChunkError(c: Context, err: unknown): Response {
  if (err instanceof ChunkedUploadError) {
    const payload: Record<string, unknown> = { error: err.message };
    if (err.size !== undefined) payload.size = err.size;
    return c.json(payload, err.status);
  }
  if (err instanceof BodyTooLargeError) {
    return c.json({ error: err.message }, 413);
  }
  logger.error({ err }, 'Attachment upload failed');
  return c.json({ error: 'Attachment upload failed' }, 500);
}

// POST /api/attachments/upload - 单次原始字节上传（内容寻址去重）
attachmentRoutes.post('/upload', authMiddleware, async (c) => {
  const authUser = c.get('user') as AuthUser;
  try {
    const buffer = await readBoundedRawBody(c.req.raw, MAX_SINGLE_UPLOAD_BYTES);
    if (buffer.length === 0) {
      return c.json({ error: 'No file bytes in request body' }, 400);
    }
    const mimeType = normalizeMimeType(c.req.header('content-type'));
    const filename = sanitizeDisplayFilename(c.req.header('x-filename'));
    const stored = await storeAttachmentBuffer({
      userId: authUser.id,
      buffer,
      mimeType,
      filename,
    });
    return c.json({
      ...stored,
      url: `/api/attachments/${stored.ref}`,
    });
  } catch (err) {
    return handleChunkError(c, err);
  }
});

// POST /api/attachments/chunk - 分片追加上传（断点续传，409 返回已收字节数）
attachmentRoutes.post('/chunk', authMiddleware, async (c) => {
  const authUser = c.get('user') as AuthUser;
  const uploadId = c.req.header('x-upload-id')?.trim() ?? '';
  const offset = parseNonNegativeSafeInt(c.req.header('x-offset'));
  if (!uploadId) {
    return c.json({ error: 'X-Upload-Id header is required' }, 400);
  }
  if (offset === null) {
    return c.json(
      { error: 'Valid non-negative X-Offset header is required' },
      400,
    );
  }
  try {
    const chunk = await readBoundedRawBody(c.req.raw, MAX_CHUNK_BYTES);
    const result = await appendUploadChunk({
      userId: authUser.id,
      uploadId,
      offset,
      chunk,
    });
    return c.json(result);
  } catch (err) {
    return handleChunkError(c, err);
  }
});

// POST /api/attachments/chunk/finish - 完成分片上传（落内容寻址附件库，或直写工作区）
attachmentRoutes.post('/chunk/finish', authMiddleware, async (c) => {
  const authUser = c.get('user') as AuthUser;
  const body = (await c.req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const uploadId =
    typeof body.uploadId === 'string' ? body.uploadId.trim() : '';
  const size = typeof body.size === 'number' ? body.size : NaN;
  const filename =
    typeof body.filename === 'string' ? body.filename : undefined;
  const mimeType =
    typeof body.mimeType === 'string' ? body.mimeType : undefined;
  const workspaceJid =
    typeof body.workspaceJid === 'string' && body.workspaceJid.trim()
      ? body.workspaceJid.trim()
      : undefined;
  const targetPath =
    typeof body.targetPath === 'string' ? body.targetPath.trim() : '';
  const agentId =
    typeof body.agentId === 'string' && body.agentId.trim()
      ? body.agentId.trim()
      : null;

  if (!uploadId || !Number.isSafeInteger(size) || size <= 0) {
    return c.json(
      { error: 'uploadId and positive integer size are required' },
      400,
    );
  }

  try {
    if (!workspaceJid) {
      const stored = await finishChunkedUpload({
        userId: authUser.id,
        uploadId,
        expectedSize: size,
        filename,
        mimeType,
      });
      return c.json({
        ...stored,
        url: `/api/attachments/${stored.ref}`,
      });
    }

    // Workspace destination mode: stream finalized part directly into workspace.
    const cleanName = sanitizeDisplayFilename(filename);
    if (!cleanName || cleanName.includes('..') || cleanName.includes('/')) {
      return c.json(
        { error: 'Valid filename is required for workspace upload' },
        400,
      );
    }

    const group = getRegisteredGroup(workspaceJid);
    if (!group) return c.json({ error: 'Group not found' }, 404);
    if (!canAccessGroup(authUser, group)) {
      return c.json({ error: 'Group not found' }, 404);
    }
    if (isHostExecutionGroup(group) && !hasHostExecutionPermission(authUser)) {
      return c.json(
        { error: 'Insufficient permissions for host execution mode' },
        403,
      );
    }

    const rawAgentId = agentId ?? c.req.query('agentId');
    const effectiveAgentId = workspaceSessionFromQuery(
      rawAgentId,
      workspaceJid,
    );
    if (effectiveAgentId === undefined) {
      return c.json({ error: 'Agent not found' }, 404);
    }
    const rootOverride = getFileRootOverride(group, effectiveAgentId);
    const workspaceRoot = path.resolve(getFileRoot(group.folder, rootOverride));
    if (!fs.existsSync(workspaceRoot)) {
      return c.json({ error: 'Workspace directory not initialized yet' }, 409);
    }

    const fullRelativePath = targetPath
      ? path.posix.join(targetPath.replace(/\\/g, '/'), cleanName)
      : cleanName;
    if (isSystemPath(targetPath) || isSystemPath(fullRelativePath)) {
      return c.json({ error: 'Cannot upload to system path' }, 403);
    }

    let absolutePath: string;
    try {
      absolutePath = validateAndResolvePath(
        group.folder,
        fullRelativePath,
        rootOverride,
      );
    } catch {
      const lexicalTarget = path.resolve(workspaceRoot, fullRelativePath);
      try {
        if (fs.lstatSync(lexicalTarget).isSymbolicLink()) {
          return c.json({ error: 'Cannot overwrite symbolic link' }, 403);
        }
      } catch {
        /* ignore */
      }
      return c.json({ error: 'Invalid upload destination path' }, 400);
    }

    let existingSize = 0;
    try {
      const st = fs.lstatSync(absolutePath);
      if (st.isSymbolicLink()) {
        return c.json({ error: 'Cannot overwrite symbolic link' }, 403);
      }
      if (!st.isFile()) {
        return c.json({ error: 'Upload target is not a regular file' }, 400);
      }
      existingSize = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (isBillingEnabled() && group.created_by) {
      const additionalBytes = Math.max(0, size - existingSize);
      if (additionalBytes > 0) {
        const currentUsage = getGroupStorageUsage(group.folder, rootOverride);
        const storageCheck = checkStorageLimit(
          group.created_by,
          authUser.role,
          currentUsage,
          additionalBytes,
        );
        if (!storageCheck.allowed) {
          return c.json({ error: storageCheck.reason }, 403);
        }
      }
    }

    const result = await consumeChunkedUploadPart(
      { userId: authUser.id, uploadId, expectedSize: size },
      async (partPath, verifiedSize) => {
        const destDir = path.dirname(absolutePath);
        await fs.promises.mkdir(destDir, { recursive: true });
        if (!isRealpathInside(destDir, workspaceRoot)) {
          throw new ChunkedUploadError(
            400,
            'Destination escapes workspace root',
          );
        }
        // Re-check destination symlink right before atomic replacement.
        try {
          const st = fs.lstatSync(absolutePath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new ChunkedUploadError(
              400,
              'Destination is not a regular file',
            );
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        const tmpDest = path.join(
          destDir,
          `.happyclaw-upload-${process.pid}-${crypto.randomUUID()}.tmp`,
        );
        try {
          await pipeline(
            fs.createReadStream(partPath),
            fs.createWriteStream(tmpDest, { mode: 0o644 }),
          );
          await fs.promises.rename(tmpDest, absolutePath);
        } catch (err) {
          await fs.promises.rm(tmpDest, { force: true }).catch(() => {});
          throw err;
        }
        invalidateGroupStorageUsage(group.folder, rootOverride);
        return {
          name: cleanName,
          path: fullRelativePath,
          size: verifiedSize,
        };
      },
    );

    return c.json({ file: result });
  } catch (err) {
    return handleChunkError(c, err);
  }
});

// GET /api/attachments/:ref - 读取本人已上传的内容寻址附件（支持 ETag/304 与 Range/206）
attachmentRoutes.get('/:ref', authMiddleware, (c) => {
  const authUser = c.get('user') as AuthUser;
  const ref = c.req.param('ref');
  const resolved = resolveAttachmentPath(authUser.id, ref);
  if (!resolved) {
    return c.json({ error: 'Attachment not found' }, 404);
  }

  const etag = `W/"${resolved.ino}-${resolved.size}-${Math.trunc(resolved.mtimeMs)}"`;
  const commonHeaders: Record<string, string> = {
    'Content-Type': resolved.mimeType,
    'Cache-Control': 'private, max-age=31536000, immutable',
    ETag: etag,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };

  const rangeHeader = c.req.header('range');
  if (!rangeHeader && matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: commonHeaders });
  }

  if (rangeHeader) {
    const normalizedRange = rangeHeader.trim();
    const isBytesRange = normalizedRange.toLowerCase().startsWith('bytes=');
    const isMultiRange = isBytesRange && normalizedRange.includes(',');
    if (isBytesRange && !isMultiRange) {
      const parsedRange = parseSingleRange(normalizedRange, resolved.size);
      if (!parsedRange) {
        return new Response(null, {
          status: 416,
          headers: {
            ...commonHeaders,
            'Content-Range': `bytes */${resolved.size}`,
          },
        });
      }
      const { start, end } = parsedRange;
      const stream = Readable.toWeb(
        fs.createReadStream(resolved.absolutePath, { start, end }),
      ) as ReadableStream<Uint8Array>;
      return new Response(stream, {
        status: 206,
        headers: {
          ...commonHeaders,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${resolved.size}`,
        },
      });
    }
  }

  const stream = Readable.toWeb(
    fs.createReadStream(resolved.absolutePath),
  ) as ReadableStream<Uint8Array>;
  return new Response(stream, {
    status: 200,
    headers: {
      ...commonHeaders,
      'Content-Length': String(resolved.size),
    },
  });
});

export default attachmentRoutes;

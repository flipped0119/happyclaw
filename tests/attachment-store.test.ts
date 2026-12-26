import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-att-store-'));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: dataDir,
  STORE_DIR: path.join(dataDir, 'db'),
  GROUPS_DIR: path.join(dataDir, 'groups'),
}));

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const {
  ChunkedUploadError,
  appendUploadChunk,
  finishChunkedUpload,
  pruneStaleUploadParts,
  readAttachmentBuffer,
  resolveAttachmentPath,
  storeAttachmentBuffer,
} = await import('../src/attachment-store.js');
const {
  normalizeImageAttachment,
  prepareMessageAttachmentsForStorage,
  toAgentImages,
} = await import('../src/message-attachments.js');
const { buildPresentedAttachments, readOriginalAttachment } =
  await import('../src/attachment-thumbnails.js');

async function makeTestPng(width: number, height: number): Promise<Buffer> {
  // Noisy gradient-like buffer so compressed size crosses 64 KiB when large.
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 3) {
    const px = i / 3;
    raw[i] = (px * 13 + Math.floor(px / width) * 7) & 0xff;
    raw[i + 1] = (px * 29 + 11) & 0xff;
    raw[i + 2] = (px * 53 + Math.floor(px / width) * 19) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('attachment-store', () => {
  test('stores content-addressed buffers once and deduplicates identical bytes', async () => {
    const png = await makeTestPng(32, 24);
    const first = await storeAttachmentBuffer({
      userId: 'user-a',
      buffer: png,
      mimeType: 'image/png',
      filename: 'shot.png',
    });
    const second = await storeAttachmentBuffer({
      userId: 'user-a',
      buffer: png,
      mimeType: 'image/png',
      filename: 'shot-copy.png',
    });

    expect(first.ref).toBe(second.ref);
    expect(first.sha256).toBe(second.sha256);
    expect(first.width).toBe(32);
    expect(first.height).toBe(24);
    expect(first.size).toBe(png.length);

    // Other users cannot resolve user-a's ref
    expect(resolveAttachmentPath('user-b', first.ref)).toBeNull();
    expect(resolveAttachmentPath('user-a', '../etc/passwd')).toBeNull();

    const loaded = readAttachmentBuffer('user-a', first.ref);
    expect(loaded?.buffer.equals(png)).toBe(true);
  });

  test('supports chunked resumable upload, 409 offset conflict recovery, offset=0 restart, and 413 limit', async () => {
    const payload = Buffer.concat([
      Buffer.from('hello-chunk-1-'),
      Buffer.from('hello-chunk-2-'),
      Buffer.from('hello-chunk-3!'),
    ]);
    const c1 = payload.subarray(0, 14);
    const c2 = payload.subarray(14, 28);
    const c3 = payload.subarray(28);

    // Chunk 1
    const r1 = await appendUploadChunk({
      userId: 'user-chunk',
      uploadId: 'upload_test_001',
      offset: 0,
      chunk: c1,
    });
    expect(r1.size).toBe(c1.length);

    // Wrong offset returns 409 with current server size for resumption
    await expect(
      appendUploadChunk({
        userId: 'user-chunk',
        uploadId: 'upload_test_001',
        offset: 999,
        chunk: c2,
      }),
    ).rejects.toMatchObject({
      name: 'ChunkedUploadError',
      status: 409,
      size: c1.length,
    });

    // Resume from server-reported offset
    const r2 = await appendUploadChunk({
      userId: 'user-chunk',
      uploadId: 'upload_test_001',
      offset: c1.length,
      chunk: c2,
    });
    expect(r2.size).toBe(c1.length + c2.length);

    // Finish with wrong size -> 409 with current size
    await expect(
      finishChunkedUpload({
        userId: 'user-chunk',
        uploadId: 'upload_test_001',
        expectedSize: payload.length,
        filename: 'report.txt',
        mimeType: 'text/plain',
      }),
    ).rejects.toMatchObject({
      status: 409,
      size: c1.length + c2.length,
    });

    // Final chunk + finish
    await appendUploadChunk({
      userId: 'user-chunk',
      uploadId: 'upload_test_001',
      offset: c1.length + c2.length,
      chunk: c3,
    });
    const finalized = await finishChunkedUpload({
      userId: 'user-chunk',
      uploadId: 'upload_test_001',
      expectedSize: payload.length,
      filename: 'report.txt',
      mimeType: 'text/plain',
    });
    expect(finalized.size).toBe(payload.length);
    expect(finalized.ref).toMatch(/^[a-f0-9]{16}\.txt$/);
    expect(
      readAttachmentBuffer('user-chunk', finalized.ref)?.buffer.equals(payload),
    ).toBe(true);

    // offset=0 truncates and restarts cleanly
    await appendUploadChunk({
      userId: 'user-chunk',
      uploadId: 'upload_restart_002',
      offset: 0,
      chunk: Buffer.from('stale-bytes-that-should-be-truncated'),
    });
    const restarted = await appendUploadChunk({
      userId: 'user-chunk',
      uploadId: 'upload_restart_002',
      offset: 0,
      chunk: Buffer.from('fresh'),
    });
    expect(restarted.size).toBe(5);

    // Exceeding maxTotalBytes yields 413
    await expect(
      appendUploadChunk({
        userId: 'user-chunk',
        uploadId: 'upload_limit_003',
        offset: 0,
        chunk: Buffer.alloc(64, 1),
        maxTotalBytes: 32,
      }),
    ).rejects.toBeInstanceOf(ChunkedUploadError);
    await expect(
      appendUploadChunk({
        userId: 'user-chunk',
        uploadId: 'upload_limit_003',
        offset: 0,
        chunk: Buffer.alloc(64, 1),
        maxTotalBytes: 32,
      }),
    ).rejects.toMatchObject({ status: 413 });
  });

  test('prunes stale .part files older than TTL while keeping fresh ones', async () => {
    const dir = path.join(root, 'stale-parts-test');
    fs.mkdirSync(dir, { recursive: true });
    const oldFile = path.join(dir, 'old_upload.part');
    const freshFile = path.join(dir, 'fresh_upload.part');
    fs.writeFileSync(oldFile, 'old');
    fs.writeFileSync(freshFile, 'fresh');
    const now = Date.now();
    const oldTime = new Date(now - 30 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, oldTime, oldTime);

    const removed = await pruneStaleUploadParts(dir, 24 * 60 * 60 * 1000, now);
    expect(removed).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
  });
});

describe('message attachment auto-externalization and thumbnail presentation', () => {
  test('auto-externalizes large inline images to refs, preserves agent images, generates thumbnails, and serves full originals', async () => {
    const largePng = await makeTestPng(260, 260);
    expect(largePng.length).toBeGreaterThan(64 * 1024);

    const prepared = prepareMessageAttachmentsForStorage('user-ext', [
      {
        type: 'image',
        data: largePng.toString('base64'),
        mimeType: 'image/png',
        name: 'big.png',
      },
    ]);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    // DB stores lightweight ref without base64 blob
    expect(prepared.storedAttachments).toHaveLength(1);
    const stored = prepared.storedAttachments[0];
    expect('ref' in stored && stored.ref).toMatch(/^[a-f0-9]{16}\.png$/);
    expect('data' in stored).toBe(false);

    // Active turn gets full-resolution base64 for Agent Runner
    const agentImgs = toAgentImages(prepared.agentImages);
    expect(agentImgs).toHaveLength(1);
    expect(Buffer.from(agentImgs![0].data, 'base64').equals(largePng)).toBe(
      true,
    );

    // Cold-start/queued normalizeImageAttachment resolves external ref seamlessly
    const restoredForAgent = normalizeImageAttachment(stored);
    expect(restoredForAgent).not.toBeNull();
    expect(Buffer.from(restoredForAgent!.data, 'base64').equals(largePng)).toBe(
      true,
    );

    // REST/WS presentation returns 480px JPEG thumbnail + hasOriginal and strips ownerId
    const storedJson = JSON.stringify(prepared.storedAttachments);
    const presentedJson = await buildPresentedAttachments(
      'msg-ext-1',
      storedJson,
    );
    expect(presentedJson).toBeTruthy();
    const presented = JSON.parse(presentedJson!);
    expect(presented).toHaveLength(1);
    expect(presented[0].hasOriginal).toBe(true);
    expect(presented[0].originalBytes).toBe(largePng.length);
    expect(presented[0].mimeType).toBe('image/jpeg');
    expect(typeof presented[0].data).toBe('string');
    expect(presented[0].data.length).toBeLessThan(
      largePng.toString('base64').length,
    );
    expect(presented[0].ownerId).toBeUndefined();

    // Original endpoint resolves full-resolution PNG back from disk
    const original = readOriginalAttachment(storedJson, 0);
    expect(original).not.toBeNull();
    expect(original!.buffer.equals(largePng)).toBe(true);
    expect(original!.mimeType).toBe('image/png');
  });

  test('rejects unknown or cross-user attachment refs on message send', async () => {
    const png = await makeTestPng(20, 20);
    const uploadedByAlice = await storeAttachmentBuffer({
      userId: 'alice',
      buffer: png,
      mimeType: 'image/png',
    });

    const stolen = prepareMessageAttachmentsForStorage('bob', [
      { type: 'image', ref: uploadedByAlice.ref, mimeType: 'image/png' },
    ]);
    expect(stolen.ok).toBe(false);

    const owned = prepareMessageAttachmentsForStorage('alice', [
      { type: 'image', ref: uploadedByAlice.ref, mimeType: 'image/png' },
    ]);
    expect(owned.ok).toBe(true);
  });

  test('legacy inline base64 rows remain readable for thumbnails and originals', async () => {
    const png = await makeTestPng(20, 20);
    const legacyJson = JSON.stringify([
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
    ]);
    const original = readOriginalAttachment(legacyJson, 0);
    expect(original?.buffer.equals(png)).toBe(true);
    const presented = await buildPresentedAttachments(
      'msg-legacy-1',
      legacyJson,
    );
    expect(presented).toBe(legacyJson);
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES,
  isVideoAttachment,
  sanitizeAssistantAttachmentRefs,
  sanitizeAttachmentRefs,
  sniffVideoMimeType,
} from './attachments.js';
import { getBackgroundDataOperationMeta } from './background-data.js';
import { MAX_BACKGROUND_FILE_BYTES, MAX_PROMOTED_VIDEO_FILE_BYTES, isSafeInlineVideoMime } from './files-protocol.js';
import { checkUnattendedWakeDwnOperation } from './key-locker-scope.js';

function makeMp4Header(majorBrand: string, compatBrands: readonly string[] = []): Uint8Array {
  const boxSize = 16 + compatBrands.length * 4;
  const out = new Uint8Array(boxSize + 8);
  out[0] = (boxSize >>> 24) & 0xff;
  out[1] = (boxSize >>> 16) & 0xff;
  out[2] = (boxSize >>> 8) & 0xff;
  out[3] = boxSize & 0xff;
  out.set(Buffer.from('ftyp', 'ascii'), 4);
  out.set(Buffer.from(majorBrand, 'ascii'), 8);
  compatBrands.forEach((brand, idx) => {
    out.set(Buffer.from(brand, 'ascii'), 16 + idx * 4);
  });
  return out;
}

function makeEbmlHeader(docType: string): Uint8Array {
  const docBytes = Buffer.from(docType, 'ascii');
  // EBMLVersion(42 86 81 01) + DocType(42 82 <vint len> <docType>)
  const body = new Uint8Array([0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x80 | docBytes.length, ...docBytes]);
  const out = new Uint8Array(5 + body.length + 4);
  out.set([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length], 0);
  out.set(body, 5);
  return out;
}

test('scoped video and file storage cap constants preserve existing 12/16/30 MiB limits', () => {
  assert.equal(MAX_ATTACHMENTS, 4);
  assert.equal(MAX_ASSISTANT_ATTACHMENTS, 16);
  assert.equal(MAX_BACKGROUND_ATTACHMENT_BYTES, 12 * 1024 * 1024);
  assert.equal(MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES, 25 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENT_BYTES, 25 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENTS_TOTAL_BYTES, 30 * 1024 * 1024);
  assert.equal(MAX_BACKGROUND_FILE_BYTES, 16 * 1024 * 1024);
  assert.equal(MAX_PROMOTED_VIDEO_FILE_BYTES, 25 * 1024 * 1024);

  const items = Array.from({ length: 18 }, (_, i) => ({
    recordId: `shared_${i + 1}`,
    filename: `item-${i + 1}.json`,
    mimeType: 'application/json',
    size: 64,
  }));
  assert.equal(sanitizeAttachmentRefs(items).length, 4);
  assert.equal(sanitizeAssistantAttachmentRefs(items).length, 16);
});

test('sniffVideoMimeType accepts valid MP4 and WebM containers and rejects non-video / spoofed formats', () => {
  // Valid MP4 variants
  assert.equal(sniffVideoMimeType(makeMp4Header('isom', ['isom', 'iso2', 'avc1', 'mp41'])), 'video/mp4');
  assert.equal(sniffVideoMimeType(makeMp4Header('mp42')), 'video/mp4');
  assert.equal(sniffVideoMimeType(makeMp4Header('iso5', ['iso6', 'mp41'])), 'video/mp4');
  assert.equal(sniffVideoMimeType(makeMp4Header('qt  ', ['mp42'])), 'video/mp4');

  // Valid WebM EBML header
  assert.equal(sniffVideoMimeType(makeEbmlHeader('webm')), 'video/webm');

  // Rejected non-video ISOBMFF & Matroska containers
  assert.equal(sniffVideoMimeType(makeMp4Header('avif', ['mif1', 'isom'])), undefined);
  assert.equal(sniffVideoMimeType(makeMp4Header('heic', ['mif1'])), undefined);
  assert.equal(sniffVideoMimeType(makeMp4Header('M4A ', ['isom', 'mp42'])), undefined);
  assert.equal(sniffVideoMimeType(makeEbmlHeader('matroska')), undefined);

  // Rejected non-video payloads, polyglots, and malformed headers
  assert.equal(sniffVideoMimeType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), undefined);
  assert.equal(sniffVideoMimeType(Buffer.from('<html><body>ftypisom</body></html>')), undefined);
  assert.equal(sniffVideoMimeType(new Uint8Array(0)), undefined);
  assert.equal(sniffVideoMimeType(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])), undefined);

  // Corrupted ftyp box size exceeding buffer length is rejected
  const badSizeMp4 = makeMp4Header('isom');
  badSizeMp4[0] = 0x00;
  badSizeMp4[1] = 0x00;
  badSizeMp4[2] = 0x04;
  badSizeMp4[3] = 0x00;
  assert.equal(sniffVideoMimeType(badSizeMp4), undefined);

  // Corrupted / truncated / oversized / unknown-size WebM EBML header sizes are rejected
  const truncatedWebm = makeEbmlHeader('webm');
  truncatedWebm[4] = 0x80 | 64; // declares 64-byte EBML header in a 20-byte buffer
  assert.equal(sniffVideoMimeType(truncatedWebm), undefined);

  const unknownSizeWebm = makeEbmlHeader('webm');
  unknownSizeWebm[4] = 0xff; // 1-byte EBML unknown-size all-ones VINT sentinel
  assert.equal(sniffVideoMimeType(unknownSizeWebm), undefined);

  const zeroSizeWebm = makeEbmlHeader('webm');
  zeroSizeWebm[4] = 0x80; // 0-byte EBML header
  assert.equal(sniffVideoMimeType(zeroSizeWebm), undefined);

  const oversizedHeaderWebm = new Uint8Array(5000);
  const validWebm = makeEbmlHeader('webm');
  oversizedHeaderWebm.set([0x1a, 0x45, 0xdf, 0xa3, 0x50, 0x01], 0); // 2-byte VINT = 4097 (> 4096)
  oversizedHeaderWebm.set(validWebm.subarray(5), 6);
  assert.equal(sniffVideoMimeType(oversizedHeaderWebm), undefined);

  // Safe inline video MIME checks
  assert.equal(isSafeInlineVideoMime('video/mp4'), true);
  assert.equal(isSafeInlineVideoMime('video/webm; codecs=vp9'), true);
  assert.equal(isSafeInlineVideoMime('video/quicktime'), false);
  assert.equal(isSafeInlineVideoMime('image/png'), false);
  assert.equal(isVideoAttachment('video/mp4'), true);
  assert.equal(isVideoAttachment('video/webm'), true);
  assert.equal(isVideoAttachment('text/html'), false);
});

test('find-attachment-by-upload-id is registered as a read-only backup-retryable operation allowed on unattended wakes', () => {
  assert.deepEqual(getBackgroundDataOperationMeta('find-attachment-by-upload-id'), {
    readOnly: true,
    kind: 'read',
    retryWithBackupSession: true,
  });
  assert.deepEqual(
    checkUnattendedWakeDwnOperation({
      operation: 'find-attachment-by-upload-id',
      uploadId: 'bg-0123456789abcdef0123456789abcdef',
    }),
    { allowed: true },
  );
});

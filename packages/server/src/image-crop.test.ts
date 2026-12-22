import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { cropNormalizedPortrait, isValidPortraitBox, portraitFilename } from './image-crop.js';

test('isValidPortraitBox validates bounds, spans, and sanity aspect ratios', () => {
  assert.equal(isValidPortraitBox({ ymin: 150, xmin: 50, ymax: 750, xmax: 420 }), true);
  assert.equal(isValidPortraitBox(null), false);
  assert.equal(isValidPortraitBox({ ymin: -1, xmin: 50, ymax: 500, xmax: 400 }), false);
  assert.equal(isValidPortraitBox({ ymin: 500, xmin: 50, ymax: 400, xmax: 400 }), false);
  assert.equal(isValidPortraitBox({ ymin: 100, xmin: 100, ymax: 120, xmax: 300 }), false); // height < 40
  assert.equal(isValidPortraitBox({ ymin: 10, xmin: 10, ymax: 980, xmax: 980 }), false); // full card > 850
  assert.equal(isValidPortraitBox({ ymin: 100, xmin: 50, ymax: 150, xmax: 800 }), false); // thin strip
});

test('cropNormalizedPortrait extracts padded JPEG from PNG and honors EXIF orientation', async () => {
  // Construct a 200x100 PNG with a bright red block in the bottom-right quadrant (xmin: 600..900, ymin: 500..900)
  const w = 200;
  const h = 100;
  const raw = Buffer.alloc(w * h * 3, 240);
  for (let y = 50; y < 90; y++) {
    for (let x = 120; x < 180; x++) {
      const idx = (y * w + x) * 3;
      raw[idx] = 220;
      raw[idx + 1] = 20;
      raw[idx + 2] = 20;
    }
  }
  const png = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
  const cropped = await cropNormalizedPortrait(png, { ymin: 500, xmin: 600, ymax: 900, xmax: 900 });
  assert.equal(cropped.mimeType, 'image/jpeg');
  assert.equal(cropped.bytes[0], 0xff);
  assert.equal(cropped.bytes[1], 0xd8);
  assert.ok(cropped.width >= 60 && cropped.width <= 76);
  assert.ok(cropped.height >= 40 && cropped.height <= 50);

  // Sample center pixel of cropped portrait to verify red region was extracted.
  const center = await sharp(cropped.bytes).raw().toBuffer({ resolveWithObject: true });
  const cx = Math.floor(center.info.width / 2);
  const cy = Math.floor(center.info.height / 2);
  const offset = (cy * center.info.width + cx) * center.info.channels;
  assert.ok(
    center.data[offset] > 180 && center.data[offset + 1] < 80,
    'expected cropped region to contain the target pixels',
  );

  // Verify EXIF orientation 6 (rotate 90deg CW: stored 160x100 becomes visual 100x160).
  // Put a blue block at stored top-right (x: 110..150, y: 10..80), which visually lands at bottom-half right after 90CW rotation.
  const rotRaw = Buffer.alloc(160 * 100 * 3, 245);
  for (let y = 10; y < 80; y++) {
    for (let x = 110; x < 150; x++) {
      const idx = (y * 160 + x) * 3;
      rotRaw[idx] = 20;
      rotRaw[idx + 1] = 40;
      rotRaw[idx + 2] = 225;
    }
  }
  const rotatedJpeg = await sharp(rotRaw, { raw: { width: 160, height: 100, channels: 3 } })
    .jpeg({ quality: 98 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  // Visually (100x160), stored x:110..150 maps to y:687..937 and stored y:10..80 maps to x:200..900.
  const orientCropped = await cropNormalizedPortrait(
    rotatedJpeg,
    { ymin: 688, xmin: 200, ymax: 938, xmax: 900 },
    { padFraction: 0 },
  );
  const orientPixels = await sharp(orientCropped.bytes).raw().toBuffer({ resolveWithObject: true });
  const ocx = Math.floor(orientPixels.info.width / 2);
  const ocy = Math.floor(orientPixels.info.height / 2);
  const oIdx = (ocy * orientPixels.info.width + ocx) * orientPixels.info.channels;
  assert.ok(
    orientPixels.data[oIdx + 2] > 180 && orientPixels.data[oIdx] < 80,
    'expected EXIF-oriented portrait crop to sample rotated visual coordinates',
  );
});

test('portraitFilename generates clean JPEG filenames', () => {
  assert.equal(
    portraitFilename('drivers-license.png', 'drivers-licence'),
    'drivers-license-drivers-licence-portrait.jpg',
  );
  assert.equal(portraitFilename('my-portrait.webp'), 'my-portrait.jpg');
});

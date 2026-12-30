import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_QUAD, detectDocumentQuad, FULL_FRAME_QUAD } from './autoDetect';

function createDeskWithTiltedPage(width: number, height: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  // Warm brown wooden desk background (low luma + noticeable chroma)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 112;
    rgba[i * 4 + 1] = 80;
    rgba[i * 4 + 2] = 52;
    rgba[i * 4 + 3] = 255;
  }

  // Paint white paper rectangle spanning x: 20%..80%, y: 15%..85%
  const x0 = Math.round(width * 0.2);
  const x1 = Math.round(width * 0.8);
  const y0 = Math.round(height * 0.15);
  const y1 = Math.round(height * 0.85);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = 248;
      rgba[idx + 1] = 248;
      rgba[idx + 2] = 245;
    }
  }

  // Paint a dark printed header bar inside the page (closing must bridge it without fracturing)
  for (let y = Math.round(height * 0.24); y <= Math.round(height * 0.26); y++) {
    for (let x = x0 + 6; x <= x1 - 6; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = 28;
      rgba[idx + 1] = 28;
      rgba[idx + 2] = 34;
    }
  }

  return rgba;
}

test('detectDocumentQuad isolates white page on wooden desk despite dark interior header bar', () => {
  const w = 240;
  const h = 320;
  const buf = createDeskWithTiltedPage(w, h);
  const res = detectDocumentQuad(buf, w, h);

  assert.ok(res.confidence >= 0.45, `expected high confidence >= 0.45, got ${res.confidence}`);
  // Top-left ~ (0.20, 0.15), Bottom-right ~ (0.80, 0.85)
  assert.ok(Math.abs(res.quad[0].x - 0.2) < 0.05, `TL.x=${res.quad[0].x}`);
  assert.ok(Math.abs(res.quad[0].y - 0.15) < 0.05, `TL.y=${res.quad[0].y}`);
  assert.ok(Math.abs(res.quad[2].x - 0.8) < 0.05, `BR.x=${res.quad[2].x}`);
  assert.ok(Math.abs(res.quad[2].y - 0.85) < 0.05, `BR.y=${res.quad[2].y}`);
});

test('detectDocumentQuad gracefully returns safe fallback on uniform low-contrast scenes', () => {
  const w = 120;
  const h = 160;
  for (const val of [180, 12]) {
    const flat = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h * 4; i += 4) {
      flat[i] = val;
      flat[i + 1] = val;
      flat[i + 2] = val;
      flat[i + 3] = 255;
    }
    const res = detectDocumentQuad(flat, w, h);
    assert.ok(res.confidence < 0.3, `expected low confidence for flat=${val}, got ${res.confidence}`);
    assert.ok(res.quad === DEFAULT_QUAD || res.quad === FULL_FRAME_QUAD);
  }
});

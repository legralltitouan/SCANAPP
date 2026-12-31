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

test('detectDocumentQuad separates white sheet from light/white desk using edge barrier without spilling to frame borders', () => {
  const w = 240;
  const h = 320;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Light off-white desk background (almost same brightness as paper!)
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 228;
    rgba[i * 4 + 1] = 224;
    rgba[i * 4 + 2] = 216;
    rgba[i * 4 + 3] = 255;
  }

  const x0 = Math.round(w * 0.22);
  const x1 = Math.round(w * 0.78);
  const y0 = Math.round(h * 0.18);
  const y1 = Math.round(h * 0.82);

  // Subtle drop shadow ring around paper edge
  for (let y = y0 - 2; y <= y1 + 3; y++) {
    for (let x = x0 - 2; x <= x1 + 3; x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = 170;
      rgba[idx + 1] = 166;
      rgba[idx + 2] = 158;
      rgba[idx + 3] = 255;
    }
  }

  // White paper sheet
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = 252;
      rgba[idx + 1] = 252;
      rgba[idx + 2] = 250;
      rgba[idx + 3] = 255;
    }
  }

  // Printed text rows inside sheet so interior detail check confirms real document
  for (let y = y0 + 20; y < y1 - 24; y += 16) {
    for (let x = x0 + 18; x < x1 - 18; x++) {
      if (((x >> 2) & 1) === 0) {
        const idx = (y * w + x) * 4;
        rgba[idx] = 35;
        rgba[idx + 1] = 35;
        rgba[idx + 2] = 38;
      }
    }
  }

  const res = detectDocumentQuad(rgba, w, h);
  assert.ok(res.confidence >= 0.44, `expected strong confidence on white-on-light-desk, got ${res.confidence}`);
  // Must stay tightly wrapped around the sheet (0.22..0.78, 0.18..0.82) — NOT spill to 0.02..0.98!
  assert.ok(Math.abs(res.quad[0].x - 0.22) < 0.06, `TL.x=${res.quad[0].x}`);
  assert.ok(Math.abs(res.quad[0].y - 0.18) < 0.06, `TL.y=${res.quad[0].y}`);
  assert.ok(Math.abs(res.quad[2].x - 0.78) < 0.06, `BR.x=${res.quad[2].x}`);
  assert.ok(Math.abs(res.quad[2].y - 0.82) < 0.06, `BR.y=${res.quad[2].y}`);
});

test('detectDocumentQuad rejects huge white glare blob hugging viewport border', () => {
  const w = 240;
  const h = 320;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Dark corner strip + giant white surface filling 95% of frame touching 3 borders
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const isCorner = x < 24 && y < 40;
      const v = isCorner ? 40 : 250;
      rgba[idx] = v;
      rgba[idx + 1] = v;
      rgba[idx + 2] = v;
      rgba[idx + 3] = 255;
    }
  }
  const res = detectDocumentQuad(rgba, w, h);
  assert.ok(res.confidence < 0.44, `expected low confidence for border-hugging white glare, got ${res.confidence}`);
});


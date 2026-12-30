import test from 'node:test';
import assert from 'node:assert/strict';
import { computeOtsuThreshold, detectDocumentQuad, lerpQuad } from './autoDetect';

test('computeOtsuThreshold cleanly splits bimodal desk/paper pixels', () => {
  const arr = new Uint8Array(1000);
  for (let i = 0; i < 600; i++) arr[i] = 75;
  for (let i = 600; i < 1000; i++) arr[i] = 235;
  const t = computeOtsuThreshold(arr);
  assert.ok(t >= 95 && t <= 220);
});

test('detectDocumentQuad locates a white sheet resting on a dark wooden desk', () => {
  const w = 100;
  const h = 100;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Dark warm oak desk background
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 115;
    rgba[i * 4 + 1] = 82;
    rgba[i * 4 + 2] = 52;
    rgba[i * 4 + 3] = 255;
  }
  // White sheet from (20,18) to (80,82)
  for (let y = 18; y <= 82; y++) {
    for (let x = 20; x <= 80; x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = 242;
      rgba[idx + 1] = 240;
      rgba[idx + 2] = 236;
      rgba[idx + 3] = 255;
    }
  }
  const result = detectDocumentQuad(rgba, w, h);
  assert.ok(result.confidence > 0.6, `expected high confidence, got ${result.confidence}`);
  assert.ok(Math.abs(result.quad[0].x - 0.2) < 0.06);
  assert.ok(Math.abs(result.quad[0].y - 0.18) < 0.06);
  assert.ok(Math.abs(result.quad[2].x - 0.8) < 0.06);
  assert.ok(Math.abs(result.quad[2].y - 0.82) < 0.06);
});

test('lerpQuad smoothly interpolates corners', () => {
  const out = lerpQuad(
    [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }],
    0.5
  );
  assert.ok(Math.abs(out[0].x - 0.1) < 1e-6);
  assert.ok(Math.abs(out[2].x - 0.9) < 1e-6);
});

test('detectDocumentQuad falls back safely on uniform low-contrast white frames', () => {
  const w = 80;
  const h = 80;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 244;
    rgba[i * 4 + 1] = 244;
    rgba[i * 4 + 2] = 242;
    rgba[i * 4 + 3] = 255;
  }
  const result = detectDocumentQuad(rgba, w, h);
  assert.ok(result.confidence < 0.3, `expected low confidence, got ${result.confidence}`);
});

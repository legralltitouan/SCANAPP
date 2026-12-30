import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyHomography,
  clampOcrAngle,
  computeBlockRectPercent,
  computeCalibratedOcrMetrics,
  computeHomography,
  deriveDynamicCategories,
  detectBorderWedgesMask,
  estimateOutputDimensions,
  formatBytes,
  isSafeHttpUrl,
  mimeToShortLabel,
  normalizeCategoryTag,
  normalizeFlatbedPixel,
  orderQuadPoints,
  sanitizeFilename,
} from './scannerMath';

test('orderQuadPoints sorts arbitrary corners into TL, TR, BR, BL', () => {
  const ordered = orderQuadPoints([
    { x: 0.9, y: 0.85 },
    { x: 0.1, y: 0.12 },
    { x: 0.15, y: 0.9 },
    { x: 0.88, y: 0.1 },
  ]);
  assert.deepEqual(ordered[0], { x: 0.1, y: 0.12 });
  assert.deepEqual(ordered[1], { x: 0.88, y: 0.1 });
  assert.deepEqual(ordered[2], { x: 0.9, y: 0.85 });
  assert.deepEqual(ordered[3], { x: 0.15, y: 0.9 });
});

test('computeHomography maps rectangle corners to source quad accurately', () => {
  const dst: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 200 },
    { x: 0, y: 200 },
  ];
  const src: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
    { x: 18, y: 24 },
    { x: 140, y: 12 },
    { x: 162, y: 220 },
    { x: 8, y: 205 },
  ];
  const h = computeHomography(dst, src);
  assert.ok(h !== null);
  dst.forEach((p, idx) => {
    const mapped = applyHomography(h!, p.x, p.y);
    assert.ok(Math.abs(mapped.x - src[idx].x) < 1e-4);
    assert.ok(Math.abs(mapped.y - src[idx].y) < 1e-4);
  });
});

test('estimateOutputDimensions clamps longest edge preserving aspect', () => {
  const dims = estimateOutputDimensions(
    [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ],
    2000,
    3000,
    1200
  );
  assert.equal(dims.height, 1200);
  assert.equal(dims.width, 800);
});

test('normalizeFlatbedPixel erases grey folds/creases, preserves ink & color, and sharpens bw', () => {
  // Subtle grey fold shadow turns spotless pure white (#FFFFFF) in Original ('auto') mode
  const [wr, wg, wb] = normalizeFlatbedPixel(216, 214, 212, 240, 240, 238, 'auto');
  assert.equal(wr, 255);
  assert.equal(wg, 255);
  assert.equal(wb, 255);

  // Colored stamp retains chroma instead of turning white/grey
  const [cr, cg, cb] = normalizeFlatbedPixel(210, 62, 58, 245, 245, 245, 'auto');
  assert.ok(cr > cg + 100 && cr > cb + 100, `expected preserved red stamp, got ${cr},${cg},${cb}`);

  // Thin mid-dark ink stays legible instead of blowing out
  const [fr, fg, fb] = normalizeFlatbedPixel(108, 106, 102, 215, 214, 210, 'auto');
  assert.ok(fr < 120 && fg < 120 && fb < 120, `expected preserved thin ink, got ${fr},${fg},${fb}`);

  // Dark ink stays razor dark
  const [ir, ig, ib] = normalizeFlatbedPixel(32, 34, 38, 195, 192, 188, 'auto');
  assert.ok(ir < 45 && ig < 45 && ib < 45, `expected crisp ink, got ${ir},${ig},${ib}`);

  // BW mode yields pure white paper and dark text
  const [br] = normalizeFlatbedPixel(190, 188, 185, 200, 198, 195, 'bw');
  assert.equal(br, 255);
  const [bi] = normalizeFlatbedPixel(40, 40, 40, 190, 190, 190, 'bw');
  assert.ok(bi < 20);
});

test('detectBorderWedgesMask marks dark top wedge while preserving interior ink and thin border lines', () => {
  const w = 100;
  const h = 100;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Fill pure white paper
  for (let i = 0; i < w * h * 4; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  // Draw dark triangular wedge along top center border (x: 20..80, height up to 6px)
  for (let y = 0; y < 6; y++) {
    for (let x = 20 + y * 2; x < 80 - y * 2; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 65;
      rgba[i + 1] = 65;
      rgba[i + 2] = 68;
    }
  }
  // Draw interior dark text block (should NOT be touched!)
  for (let y = 40; y < 50; y++) {
    for (let x = 25; x < 75; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 20;
      rgba[i + 1] = 20;
      rgba[i + 2] = 20;
    }
  }
  // Draw thin 1px rule touching bottom edge (should NOT be erased!)
  for (let y = 88; y < 100; y++) {
    const i = (y * w + 50) * 4;
    rgba[i] = 25;
    rgba[i + 1] = 25;
    rgba[i + 2] = 25;
  }

  const mask = detectBorderWedgesMask(rgba, w, h);
  assert.equal(mask[1 * w + 50], 1, 'top wedge pixel must be masked for fill');
  assert.equal(mask[45 * w + 50], 0, 'interior text must NOT be masked');
  assert.equal(mask[95 * w + 50], 0, 'thin 1px border line must NOT be masked');
});

test('clampOcrAngle, computeBlockRectPercent, and computeCalibratedOcrMetrics calibrate pixels tightly', () => {
  assert.equal(clampOcrAngle(0.4), 0);
  assert.equal(clampOcrAngle(-12.46), -12.5);
  assert.equal(clampOcrAngle(90), 45);
  const rect = computeBlockRectPercent([200, 100, 250, 800], -14.2);
  assert.equal(rect.top, '20%');
  assert.equal(rect.left, '10%');
  assert.equal(rect.width, '70%');
  assert.equal(rect.height, '5%');
  assert.equal(rect.rotate, 'rotate(-14.2deg)');

  // Box spanning 10%..60% width (200px on 400px img) and 100..120 y (12px tall on 600px img)
  const metrics = computeCalibratedOcrMetrics([100, 100, 120, 600], 400, 600, 1800, 3.5);
  assert.equal(metrics.leftPx, 40);
  assert.equal(metrics.topPx, 60);
  assert.equal(metrics.widthPx, 200);
  assert.equal(metrics.heightPx, 12);
  assert.ok(metrics.fontSizePx >= 9 && metrics.fontSizePx <= 10.2, `got fontSizePx ${metrics.fontSizePx}`);
  assert.ok(metrics.scaleX > 1.0 && metrics.scaleX < 1.3, `got scaleX ${metrics.scaleX}`);
  assert.equal(metrics.rotateDeg, 3.5);
});

test('normalizeCategoryTag and deriveDynamicCategories generate dynamic tags with Autre last', () => {
  assert.equal(normalizeCategoryTag(''), 'Autre');
  assert.equal(normalizeCategoryTag('divers'), 'Autre');
  assert.equal(normalizeCategoryTag('formulaires'), 'Formulaires');
  const cats = deriveDynamicCategories([
    { category: 'Santé' },
    { category: 'Factures' },
    { category: 'Santé' },
    { category: 'Autre' },
    { category: 'Factures' },
    { category: 'Factures' },
  ]);
  assert.deepEqual(cats, ['Tous', 'Factures', 'Santé', 'Autre']);
});

test('formatBytes, sanitizeFilename, isSafeHttpUrl, mimeToShortLabel', () => {
  assert.equal(formatBytes(512), '512 o');
  assert.equal(formatBytes(2048), '2 Ko');
  assert.equal(formatBytes(1_572_864), '1,5 Mo');
  assert.equal(sanitizeFilename('Facture Été 2026 / Paris!'), 'Facture-Ete-2026-Paris.pdf');
  assert.equal(isSafeHttpUrl('https://drive.google.com/file/1'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(mimeToShortLabel('application/pdf'), 'PDF');
});

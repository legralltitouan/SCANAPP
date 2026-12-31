import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEdgeAwareTextCrispen,
  applyVectorCrispScanFilter,
  applyHomography,
  buildCenterRotationInverseHomography,
  clampOcrAngle,
  computeBlockRectPercent,
  computeCalibratedOcrMetrics,
  computeDeskewFitScale,
  computeHomography,
  deriveDynamicCategories,
  detectBorderWedgesMask,
  estimateKeystoneQuad,
  estimateOutputDimensions,
  estimateSkewAngle,
  formatBytes,
  hasInlineBoldMarkers,
  isBroadCatchAllCategory,
  isSafeHttpUrl,
  mimeToShortLabel,
  multiplyHomographies3x3,
  normalizeCategoryTag,
  normalizeFlatbedPixel,
  orderQuadPoints,
  parseInlineBoldRuns,
  resolveBlockTypography,
  resolveConsensusTextAngle,
  rotateNormalizedBox,
  rotateRgbaOrthogonal,
  sampleBicubicPixel,
  sanitizeFilename,
  stripBoldMarkers,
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

  // Faint printed gray text / thin table lines remain legible instead of bleaching to white
  const [gr, gg, gb] = normalizeFlatbedPixel(182, 182, 182, 240, 240, 240, 'auto');
  assert.ok(gr < 200 && gg < 200 && gb < 200, `expected preserved faint gray ink, got ${gr},${gg},${gb}`);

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

test('normalizeCategoryTag, isBroadCatchAllCategory and deriveDynamicCategories prevent generic catch-all collapse', () => {
  assert.equal(normalizeCategoryTag(''), 'Autre');
  assert.equal(normalizeCategoryTag('divers'), 'Autre');
  assert.equal(normalizeCategoryTag('documents'), 'Autre');
  assert.equal(normalizeCategoryTag('scans'), 'Autre');
  assert.equal(normalizeCategoryTag('formulaires'), 'Formulaires');
  assert.equal(isBroadCatchAllCategory('Formulaires'), true);
  assert.equal(isBroadCatchAllCategory('Autre'), true);
  assert.equal(isBroadCatchAllCategory('Administratif'), true);
  assert.equal(isBroadCatchAllCategory('Factures'), false);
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

function createSyntheticSkewedDocument(width: number, height: number, skewDegCW: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height * 4; i += 4) {
    rgba[i] = 252;
    rgba[i + 1] = 252;
    rgba[i + 2] = 250;
    rgba[i + 3] = 255;
  }
  const rad = (skewDegCW * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = width * 0.5;
  const cy = height * 0.5;

  // Draw 10 clean horizontal form lines + dashed text lines rotated by skewDegCW
  for (let lineIdx = 0; lineIdx < 10; lineIdx++) {
    const ly = -height * 0.36 + lineIdx * (height * 0.08);
    for (let lx = -width * 0.36; lx <= width * 0.36; lx += 1) {
      // Alternate full rule and dotted text baseline
      if (lineIdx % 2 === 1 && Math.floor(lx / 4) % 3 === 0) continue;
      for (let t = -1; t <= 1; t++) {
        const px = Math.round(cx + lx * cos - (ly + t) * sin);
        const py = Math.round(cy + lx * sin + (ly + t) * cos);
        if (px >= 0 && px < width && py >= 0 && py < height) {
          const i = (py * width + px) * 4;
          rgba[i] = 24;
          rgba[i + 1] = 24;
          rgba[i + 2] = 28;
        }
      }
    }
  }
  return rgba;
}

test('estimateSkewAngle accurately recovers subtle and large page tilts', () => {
  for (const trueDeg of [-8.2, -3.1, 0, 2.4, 3.6, 7.5]) {
    const buf = createSyntheticSkewedDocument(360, 480, trueDeg);
    const detected = estimateSkewAngle(buf, 360, 480);
    assert.ok(
      Math.abs(detected - trueDeg) <= 0.4,
      `expected skew ~${trueDeg} deg, got ${detected} deg`
    );
  }
});

test('estimateSkewAngle locks accurately on thin-rule forms with vertical dividers and checkboxes', () => {
  const w = 420;
  const h = 560;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  const trueDeg = 3.4;
  const rad = (trueDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = w * 0.5;
  const cy = h * 0.5;
  const setDark = (lx: number, ly: number) => {
    const px = Math.round(cx + lx * cos - ly * sin);
    const py = Math.round(cy + lx * sin + ly * cos);
    if (px >= 0 && px < w && py >= 0 && py < h) {
      const i = (py * w + px) * 4;
      rgba[i] = 18;
      rgba[i + 1] = 18;
      rgba[i + 2] = 22;
    }
  };
  // Thin 1px horizontal form rules
  for (const ly of [-180, -140, -90, -50, -10, 180]) {
    for (let lx = -150; lx <= 150; lx++) setDark(lx, ly);
  }
  // Vertical column borders (should be ignored by horizontal-run filter)
  for (const lx of [-150, 0, 150]) {
    for (let ly = -180; ly <= -10; ly++) setDark(lx, ly);
  }
  // Checkboxes stacked vertically
  for (let cb = 0; cb < 5; cb++) {
    const cby = 30 + cb * 26;
    for (let d = 0; d <= 10; d++) {
      setDark(-130 + d, cby);
      setDark(-130 + d, cby + 10);
      setDark(-130, cby + d);
      setDark(-120, cby + d);
    }
  }
  const detected = estimateSkewAngle(rgba, w, h);
  assert.ok(
    Math.abs(detected - trueDeg) <= 0.35,
    `expected Medicare-like form skew ~${trueDeg} deg, got ${detected} deg`
  );
});

test('resolveBlockTypography maps fontStyle, weight, italic, underline and inkBoldRatio fallback', () => {
  const serif = resolveBlockTypography({ fontStyle: 'serif', italic: true, weight: 'semibold', underline: true });
  assert.ok(serif.fontFamily.includes('Georgia'));
  assert.equal(serif.fontWeight, 600);
  assert.equal(serif.fontStyleCss, 'italic');
  assert.equal(serif.underline, true);

  const mono = resolveBlockTypography({ fontStyle: 'mono', bold: true });
  assert.ok(mono.fontFamily.includes('IBM Plex Mono'));
  assert.equal(mono.fontWeight, 700);

  const autoBold = resolveBlockTypography({ inkBoldRatio: 0.38 });
  assert.equal(autoBold.fontWeight, 700);
});

test('computeDeskewFitScale prevents corner clipping when rotating tilted pages', () => {
  assert.equal(computeDeskewFitScale(1000, 1400, 0.1), 1);
  const scale = computeDeskewFitScale(1000, 1400, 5);
  assert.ok(scale > 0.8 && scale < 0.97, `unexpected fitScale ${scale}`);
});

test('resolveConsensusTextAngle snaps noisy line angles while preserving genuine stamps', () => {
  const { consensusAngleDeg, resolveBlockAngle } = resolveConsensusTextAngle(
    [2.1, 1.8, 2.5, 4.9, 1.9, 2.2, 18.0],
    2.2
  );
  assert.equal(consensusAngleDeg, 0);
  // Noisy horizontal line snaps straight to 0
  assert.equal(resolveBlockAngle(4.9), 0);
  assert.equal(resolveBlockAngle(0.4), 0);
  // Truly diagonal stamp (~15.8 deg relative) keeps its real tilt
  assert.ok(Math.abs(resolveBlockAngle(18.0) - 15.8) <= 0.2);
});

test('rotateNormalizedBox tracks canvas center rotation and fitScale accurately', () => {
  // Center box stays centered on pure rotation
  const centerBox = rotateNormalizedBox([480, 400, 520, 600], -5, 1000, 1000, 1);
  assert.ok(Math.abs((centerBox[1] + centerBox[3]) / 2 - 500) < 1);
  assert.ok(Math.abs((centerBox[0] + centerBox[2]) / 2 - 500) < 1);

  // Off-center right box rotates upward (smaller ymin) when rotating CCW (-deg)
  const rightBox = rotateNormalizedBox([480, 800, 520, 900], -10, 1000, 1000, 0.9);
  assert.ok(rightBox[0] < 460, `expected box to move up when rotated CCW, got ymin=${rightBox[0]}`);
});

test('estimateKeystoneQuad detects vertical perspective fan (-0.7° top to +2.0° bottom)', () => {
  const w = 420;
  const h = 540;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  // Draw horizontal rules whose slope varies linearly with Y: -0.7 deg near top -> +2.0 deg near bottom
  for (const yFrac of [0.16, 0.28, 0.4, 0.54, 0.68, 0.84]) {
    const deg = -0.7 + ((yFrac - 0.16) / (0.84 - 0.16)) * 2.7;
    const slope = Math.tan((deg * Math.PI) / 180);
    const yCenter = yFrac * h;
    for (let x = 40; x < w - 40; x++) {
      const y = Math.round(yCenter + (x - w / 2) * slope);
      if (y < 1 || y >= h - 1) continue;
      for (let dy = 0; dy <= 1; dy++) {
        const i = ((y + dy) * w + x) * 4;
        rgba[i] = 16;
        rgba[i + 1] = 16;
        rgba[i + 2] = 20;
      }
    }
  }
  const result = estimateKeystoneQuad(rgba, w, h);
  assert.ok(result !== null, 'expected keystone fan to be detected');
  assert.ok(Math.abs(result.deltaDeg - 3.97) < 1.2 || result.deltaDeg > 2.2, `unexpected deltaDeg=${result.deltaDeg}`);
  assert.ok(result.topDeg < 0, `expected negative topDeg, got ${result.topDeg}`);
  assert.ok(result.bottomDeg > 1.5, `expected positive bottomDeg, got ${result.bottomDeg}`);
});

test('parseInlineBoldRuns and stripBoldMarkers preserve word-level bold runs accurately', () => {
  const sample = '**Date :** 14 Octobre — **Total :** 9 948 €';
  assert.equal(hasInlineBoldMarkers(sample), true);
  assert.equal(stripBoldMarkers(sample), 'Date : 14 Octobre — Total : 9 948 €');
  assert.deepEqual(parseInlineBoldRuns(sample, false), [
    { text: 'Date :', bold: true },
    { text: ' 14 Octobre — ', bold: false },
    { text: 'Total :', bold: true },
    { text: ' 9 948 €', bold: false },
  ]);
  assert.deepEqual(parseInlineBoldRuns('Plain line', true), [
    { text: 'Plain line', bold: true },
  ]);
});

test('multiplyHomographies3x3 & buildCenterRotationInverseHomography compose without drift', () => {
  const dst = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 300 },
    { x: 0, y: 300 },
  ] as const;
  const src = [
    { x: 20, y: 15 },
    { x: 225, y: 20 },
    { x: 230, y: 315 },
    { x: 15, y: 310 },
  ] as const;
  const hBase = computeHomography([...dst], [...src]);
  assert.ok(hBase !== null);

  const rotH = buildCenterRotationInverseHomography(200, 300, 0, 1);
  const composedIdentity = multiplyHomographies3x3(hBase!, rotH);
  dst.forEach((p, idx) => {
    const m = applyHomography(composedIdentity, p.x, p.y);
    assert.ok(Math.abs(m.x - src[idx].x) < 1e-4);
    assert.ok(Math.abs(m.y - src[idx].y) < 1e-4);
  });

  // 90 deg rotation test at canvas center: center stays pinned, offsets rotate cleanly
  const rot90 = buildCenterRotationInverseHomography(200, 200, 90, 1);
  const ctr = applyHomography(rot90, 100, 100);
  assert.ok(Math.abs(ctr.x - 100) < 1e-5 && Math.abs(ctr.y - 100) < 1e-5);
  const pt = applyHomography(rot90, 150, 100);
  assert.ok(Math.abs(pt.x - 100) < 1e-5 && Math.abs(pt.y - 150) < 1e-5);
});

test('sampleBicubicPixel preserves high-contrast edges without overshoot ringing halos', () => {
  const w = 8;
  const h = 8;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 20;
      rgba[i + 1] = 20;
      rgba[i + 2] = 20;
    }
  }
  const [r, g, b] = sampleBicubicPixel(rgba, w, h, 3.5, 4.0);
  assert.ok(r >= 20 && r <= 255);
  assert.ok(g >= 20 && g <= 255);
  assert.ok(b >= 20 && b <= 255);

  const [wr, wg, wb] = sampleBicubicPixel(rgba, w, h, 6.25, 4.25);
  assert.equal(wr, 255);
  assert.equal(wg, 255);
  assert.equal(wb, 255);
});

test('applyEdgeAwareTextCrispen leaves flat white paper at #FFFFFF while crispening text edges', () => {
  const w = 12;
  const h = 12;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  // Draw soft anti-aliased glyph column at x=5..6
  for (let y = 3; y <= 8; y++) {
    const grayIdx = (y * w + 5) * 4;
    rgba[grayIdx] = 160;
    rgba[grayIdx + 1] = 160;
    rgba[grayIdx + 2] = 160;
    const darkIdx = (y * w + 6) * 4;
    rgba[darkIdx] = 30;
    rgba[darkIdx + 1] = 30;
    rgba[darkIdx + 2] = 30;
  }
  applyEdgeAwareTextCrispen(rgba, w, h, 0.72);

  // Far background pure white paper stays spotless 255,255,255
  const bgIdx = (2 * w + 2) * 4;
  assert.equal(rgba[bgIdx], 255);
  assert.equal(rgba[bgIdx + 1], 255);
  assert.equal(rgba[bgIdx + 2], 255);

  // Dark edge pixel crisps deeper dark instead of blurring lighter
  const edgeDarkIdx = (5 * w + 6) * 4;
  assert.ok(rgba[edgeDarkIdx] < 30, `expected crisper dark ink < 30, got ${rgba[edgeDarkIdx]}`);
});

test('rotateRgbaOrthogonal performs lossless 90/180/270 rotations with exact pixel fidelity', () => {
  // 2x3 image with unique TL pixel (red) and BR pixel (blue)
  const w = 2;
  const h = 3;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  rgba[0] = 220;
  rgba[1] = 10;
  rgba[2] = 10;
  const last = (w * h - 1) * 4;
  rgba[last] = 10;
  rgba[last + 1] = 20;
  rgba[last + 2] = 230;

  const r90 = rotateRgbaOrthogonal(rgba, w, h, 90);
  assert.equal(r90.width, 3);
  assert.equal(r90.height, 2);
  // Original TL (0,0) moves to TR (dstX=h-1-0=2, dstY=0) -> idx = 2*4
  assert.equal(r90.data[2 * 4], 220);

  const r180 = rotateRgbaOrthogonal(rgba, w, h, 180);
  assert.equal(r180.width, 2);
  assert.equal(r180.height, 3);
  // Original BR moves to TL
  assert.equal(r180.data[2], 230);

  const r270 = rotateRgbaOrthogonal(r90.data, r90.width, r90.height, 270);
  assert.equal(r270.width, w);
  assert.equal(r270.height, h);
  assert.deepEqual(r270.data, rgba);
});

test('applyVectorCrispScanFilter sharpens blurred strokes, keeps paper white, and despeckles bw', () => {
  const w = 24;
  const h = 24;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);

  for (let y = 4; y < 20; y++) {
    const vals: Array<[number, number]> = [
      [10, 210],
      [11, 130],
      [12, 60],
      [13, 130],
      [14, 210],
    ];
    for (const [x, v] of vals) {
      const i = (y * w + x) * 4;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
    }
  }

  const speckIdx = (5 * w + 3) * 4;
  rgba[speckIdx] = 90;
  rgba[speckIdx + 1] = 90;
  rgba[speckIdx + 2] = 90;

  applyVectorCrispScanFilter(rgba, w, h, { mode: 'bw', strength: 0.92 });

  const marginIdx = (2 * w + 2) * 4;
  assert.equal(rgba[marginIdx], 255);
  assert.equal(rgba[marginIdx + 1], 255);
  assert.equal(rgba[marginIdx + 2], 255);

  const coreIdx = (12 * w + 12) * 4;
  const haloIdx = (12 * w + 10) * 4;
  assert.ok(rgba[coreIdx] < 60, `expected crisp darker ink core, got ${rgba[coreIdx]}`);
  assert.ok(rgba[haloIdx] > 210, `expected cleaner white halo, got ${rgba[haloIdx]}`);

  assert.equal(rgba[speckIdx], 255);

  let maxStep = 0;
  for (let l = 1; l <= 255; l++) {
    const [a] = normalizeFlatbedPixel(l - 1, l - 1, l - 1, 254, 254, 254, 'bw');
    const [b] = normalizeFlatbedPixel(l, l, l, 254, 254, 254, 'bw');
    maxStep = Math.max(maxStep, Math.abs(b - a));
  }
  assert.ok(maxStep <= 6, `expected smooth anti-aliased bw ramp without cliff, maxStep=${maxStep}`);
});

import {
  computeCellSafeCorridor,
  computePdfPageLayout,
  computePdfTextBlockPlacement,
} from './scannerMath';

test('normalizeFlatbedPixel preserves thin blue ballpoint pen & faint pencil on white paper', () => {
  // Light blue ballpoint stroke on off-white paper
  const [br, bg, bb] = normalizeFlatbedPixel(152, 168, 212, 236, 236, 234, 'auto');
  assert.ok(bb > br + 35, `expected preserved blue pen stroke, got ${br},${bg},${bb}`);
  assert.ok(br < 190 && bg < 195, `expected legible ballpoint ink darkness, got ${br},${bg},${bb}`);

  // Light graphite pencil stroke (neutral ~202 over 242 paper) stays visible rather than snapping white
  const [pr, pg, pb] = normalizeFlatbedPixel(202, 202, 202, 242, 242, 240, 'auto');
  assert.ok(pr < 215 && pg < 215 && pb < 215, `expected retained graphite pencil, got ${pr},${pg},${pb}`);
});

test('computeCellSafeCorridor bounds horizontal and vertical neighbors cleanly without crossing cells', () => {
  const target = { x0: 120, y0: 200, x1: 280, y1: 240 };
  const all = [
    target,
    { x0: 20, y0: 204, x1: 98, y1: 238 },   // left neighbor in same row
    { x0: 300, y0: 202, x1: 420, y1: 238 }, // right neighbor in same row
    { x0: 125, y0: 140, x1: 270, y1: 184 }, // above neighbor
    { x0: 122, y0: 256, x1: 275, y1: 296 }, // below neighbor
  ];
  const corridor = computeCellSafeCorridor(target, all, 1000, 1400);
  assert.ok(corridor.leftLimit > 98 && corridor.leftLimit < 120, `leftLimit=${corridor.leftLimit}`);
  assert.ok(corridor.rightLimit > 280 && corridor.rightLimit < 300, `rightLimit=${corridor.rightLimit}`);
  assert.ok(corridor.topLimit > 184 && corridor.topLimit < 200, `topLimit=${corridor.topLimit}`);
  assert.ok(corridor.botLimit > 240 && corridor.botLimit < 256, `botLimit=${corridor.botLimit}`);
});

test('computePdfPageLayout & computePdfTextBlockPlacement match landscape/receipt aspect without baseline drift', () => {
  const landscape = computePdfPageLayout(1600, 1000);
  assert.equal(landscape.orientation, 'landscape');
  assert.equal(landscape.pageW, 297);
  assert.ok(landscape.pageH < 205 && landscape.pageH > 180, `pageH=${landscape.pageH}`);
  assert.ok(Math.abs(landscape.drawW / landscape.drawH - 1.6) < 0.02);

  const placement = computePdfTextBlockPlacement([500, 200, 540, 600], landscape, 92, 0.8);
  // 50%..54% of vertical height sits centered around 52% of drawH + oy
  const expectedCy = landscape.oy + 0.52 * landscape.drawH;
  assert.ok(Math.abs(placement.cy - expectedCy) < 0.05, `cy=${placement.cy}, expected=${expectedCy}`);
  assert.ok(placement.fontPt >= 14 && placement.fontPt <= 19, `fontPt=${placement.fontPt}`);
  assert.ok(placement.horizontalScale > 1.0 && placement.horizontalScale < 1.5, `scale=${placement.horizontalScale}`);
  assert.equal(placement.angleDeg, 0); // subtle 0.8 deg jitter snaps to 0
});





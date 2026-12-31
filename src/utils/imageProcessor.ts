import { jsPDF } from 'jspdf';
import type { OcrBlock, Quad, ScannedDocument, ScanLook } from '../types';
import { detectDocumentQuad, type DetectionResult } from './autoDetect';
import {
  EXPORT_IMAGE_FORMATS,
  formatToMime,
  isHeicFile,
  isTiffFile,
  type ExportImageFormat,
} from './fileFormats';
import {
  applyVectorCrispScanFilter,
  applyHomography,
  buildCenterRotationInverseHomography,
  clamp,
  clampOcrAngle,
  computeCellSafeCorridor,
  computeDeskewFitScale,
  computeHomography,
  computePdfPageLayout,
  computePdfTextBlockPlacement,
  detectBorderWedgesMask,
  estimateKeystoneQuad,
  estimateOutputDimensions,
  estimateSkewAngle,
  multiplyHomographies3x3,
  normalizeFlatbedPixel,
  parseInlineBoldRuns,
  resolveBlockTypography,
  resolveConsensusTextAngle,
  rotateNormalizedBox,
  rotateRgbaOrthogonal,
  sanitizeFilename,
  type InlineTextRun,
} from './scannerMath';
import {
  findUncoveredInkBands,
  findUncoveredInkRegions,
  type UncoveredInkGridReport,
  type UncoveredInkReport,
} from './ocrCoverage';

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Impossible de charger l’image pour le traitement.'));
    img.src = src;
  });
}

/**
 * Load and fully decode an image URL in memory so animated transitions never flash an un-decoded frame.
 */
export async function decodeAndPreloadImage(src: string): Promise<HTMLImageElement> {
  const img = await loadImage(src);
  if (typeof img.decode === 'function') {
    try {
      await img.decode();
    } catch {
      // Fall back gracefully if decode rejects on already-loaded data URLs
    }
  }
  return img;
}

/**
 * Run automatic paper edge detection on any image URL/dataUrl at 480px analysis width.
 */
export async function detectQuadFromImage(sourceUrl: string): Promise<DetectionResult> {
  const img = await loadImage(sourceUrl);
  const w = 480;
  const h = Math.max(160, Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * w));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D indisponible');
  }
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return detectDocumentQuad(data, w, h);
}

/**
 * Build a smooth coarse background illumination map (RGB) from the warped RGBA buffer
 * using high-percentile sampling per cell so shadows & yellow lighting vanish cleanly
 * while ink strokes are ignored.
 */
function buildIlluminationMap(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  gridCols = 24,
  gridRows = 32
): { bgR: Float32Array; bgG: Float32Array; bgB: Float32Array; cols: number; rows: number } {
  const cols = Math.max(6, Math.min(gridCols, Math.round(width / 24)));
  const rows = Math.max(6, Math.min(gridRows, Math.round(height / 24)));
  const cellW = width / cols;
  const cellH = height / rows;

  const rawR = new Float32Array(cols * rows);
  const rawG = new Float32Array(cols * rows);
  const rawB = new Float32Array(cols * rows);
  const cellLuma = new Float32Array(cols * rows);

  // Sample a bright percentile (top ~15%) inside each grid cell
  for (let gy = 0; gy < rows; gy++) {
    const y0 = Math.floor(gy * cellH);
    const y1 = Math.min(height, Math.ceil((gy + 1) * cellH));
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.floor(gx * cellW);
      const x1 = Math.min(width, Math.ceil((gx + 1) * cellW));

      const samples: Array<{ l: number; r: number; g: number; b: number }> = [];
      const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 8));
      for (let y = y0; y < y1; y += step) {
        for (let x = x0; x < x1; x += step) {
          const i = (y * width + x) * 4;
          const r = rgba[i];
          const g = rgba[i + 1];
          const b = rgba[i + 2];
          samples.push({ l: 0.299 * r + 0.587 * g + 0.114 * b, r, g, b });
        }
      }
      samples.sort((a, b) => a.l - b.l);
      const start = Math.floor(samples.length * 0.8);
      const end = Math.max(start + 1, Math.floor(samples.length * 0.97));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let count = 0;
      for (let k = start; k < end && k < samples.length; k++) {
        sr += samples[k].r;
        sg += samples[k].g;
        sb += samples[k].b;
        count++;
      }
      const idx = gy * cols + gx;
      if (count > 0) {
        rawR[idx] = sr / count;
        rawG[idx] = sg / count;
        rawB[idx] = sb / count;
      } else {
        rawR[idx] = 240;
        rawG[idx] = 240;
        rawB[idx] = 240;
      }
      cellLuma[idx] = 0.299 * rawR[idx] + 0.587 * rawG[idx] + 0.114 * rawB[idx];
    }
  }

  // Compute global paper brightness floor so dark photo blocks don't over-brighten
  const sortedLuma = Array.from(cellLuma).sort((a, b) => a - b);
  const globalMedian = sortedLuma[Math.floor(sortedLuma.length * 0.65)] || 210;
  const minPaper = Math.max(95, globalMedian * 0.68);

  const clampedR = new Float32Array(cols * rows);
  const clampedG = new Float32Array(cols * rows);
  const clampedB = new Float32Array(cols * rows);

  for (let i = 0; i < cols * rows; i++) {
    if (cellLuma[i] < minPaper) {
      const boost = minPaper / Math.max(1, cellLuma[i]);
      clampedR[i] = Math.min(255, rawR[i] * boost);
      clampedG[i] = Math.min(255, rawG[i] * boost);
      clampedB[i] = Math.min(255, rawB[i] * boost);
    } else {
      clampedR[i] = rawR[i];
      clampedG[i] = rawG[i];
      clampedB[i] = rawB[i];
    }
  }

  // Smooth the illumination map with a 3x3 box pass to avoid visible cell seams
  const bgR = new Float32Array(cols * rows);
  const bgG = new Float32Array(cols * rows);
  const bgB = new Float32Array(cols * rows);

  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wsum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= cols) continue;
          const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
          const idx = ny * cols + nx;
          sr += clampedR[idx] * w;
          sg += clampedG[idx] * w;
          sb += clampedB[idx] * w;
          wsum += w;
        }
      }
      const out = gy * cols + gx;
      bgR[out] = sr / wsum;
      bgG[out] = sg / wsum;
      bgB[out] = sb / wsum;
    }
  }

  return { bgR, bgG, bgB, cols, rows };
}

/**
 * Warp a perspective quad into a rectified flatbed scan with single-pass Catmull-Rom
 * bicubic resampling (composing keystone + micro-deskew directly into the source homography),
 * automatic illumination normalization, edge-aware text crispening, and lossless 90° rotation.
 */
export async function renderPerspectiveScan(options: {
  sourceUrl: string;
  quad: Quad;
  look?: ScanLook;
  rotation?: number;
  maxEdge?: number;
}): Promise<{ dataUrl: string; width: number; height: number; byteSize: number }> {
  const { sourceUrl, quad, look = 'auto', rotation = 0, maxEdge = 2300 } = options;
  const isHd = maxEdge >= 1650;

  const img = await loadImage(sourceUrl);
  const srcCanvas = document.createElement('canvas');
  const srcMax = isHd ? 2800 : 1400;
  const srcScale = Math.min(1, srcMax / Math.max(img.naturalWidth, img.naturalHeight));
  const sw = Math.max(1, Math.round(img.naturalWidth * srcScale));
  const sh = Math.max(1, Math.round(img.naturalHeight * srcScale));
  srcCanvas.width = sw;
  srcCanvas.height = sh;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!sctx) throw new Error('Canvas 2D indisponible');
  sctx.drawImage(img, 0, 0, sw, sh);
  const srcData = sctx.getImageData(0, 0, sw, sh).data;
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

  const { width: dw, height: dh } = estimateOutputDimensions(quad, sw, sh, maxEdge);

  const srcPts: [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ] = [
    { x: quad[0].x * (sw - 1), y: quad[0].y * (sh - 1) },
    { x: quad[1].x * (sw - 1), y: quad[1].y * (sh - 1) },
    { x: quad[2].x * (sw - 1), y: quad[2].y * (sh - 1) },
    { x: quad[3].x * (sw - 1), y: quad[3].y * (sh - 1) },
  ];

  const dstPts: [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ] = [
    { x: 0, y: 0 },
    { x: dw - 1, y: 0 },
    { x: dw - 1, y: dh - 1 },
    { x: 0, y: dh - 1 },
  ];

  const hBase = computeHomography(dstPts, srcPts);

  // Compose keystone + micro-deskew inverse homographies on a fast preview pass so full-resolution
  // output pixels are only resampled ONCE via Catmull-Rom bicubic from crisp camera sensor pixels.
  let outToRectH: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];

  if (hBase && isHd) {
    const prevMax = 760;
    const prevScale = Math.min(1, prevMax / Math.max(dw, dh));
    const pw = Math.max(120, Math.round(dw * prevScale));
    const ph = Math.max(120, Math.round(dh * prevScale));
    const pDstPts: [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number },
    ] = [
      { x: 0, y: 0 },
      { x: pw - 1, y: 0 },
      { x: pw - 1, y: ph - 1 },
      { x: 0, y: ph - 1 },
    ];
    const hPrev = computeHomography(pDstPts, srcPts);
    if (hPrev) {
      const prevBuf = new Uint8ClampedArray(pw * ph * 4);
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          const mapped = applyHomography(hPrev, x, y);
          const u = Math.max(0, Math.min(sw - 1.001, mapped.x));
          const v = Math.max(0, Math.min(sh - 1.001, mapped.y));
          const x0 = Math.floor(u);
          const y0 = Math.floor(v);
          const dx = u - x0;
          const dy = v - y0;
          const i00 = (y0 * sw + x0) * 4;
          const i10 = (y0 * sw + x0 + 1) * 4;
          const i01 = ((y0 + 1) * sw + x0) * 4;
          const i11 = ((y0 + 1) * sw + x0 + 1) * 4;
          const w00 = (1 - dx) * (1 - dy);
          const w10 = dx * (1 - dy);
          const w01 = (1 - dx) * dy;
          const w11 = dx * dy;
          const oi = (y * pw + x) * 4;
          prevBuf[oi] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
          prevBuf[oi + 1] =
            srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
          prevBuf[oi + 2] =
            srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
          prevBuf[oi + 3] = 255;
        }
      }

      // Normalize preview brightness briefly so faint printed rules stand out for keystone/skew detectors
      const pIllum = buildIlluminationMap(prevBuf, pw, ph, 12, 16);
      for (let y = 0; y < ph; y++) {
        const gy = clamp(((y + 0.5) / ph) * pIllum.rows - 0.5, 0, pIllum.rows - 1.001);
        const gy0 = Math.floor(gy);
        const fy = gy - gy0;
        for (let x = 0; x < pw; x++) {
          const gx = clamp(((x + 0.5) / pw) * pIllum.cols - 0.5, 0, pIllum.cols - 1.001);
          const gx0 = Math.floor(gx);
          const fx = gx - gx0;
          const i00 = gy0 * pIllum.cols + gx0;
          const lr =
            pIllum.bgR[i00] * (1 - fx) * (1 - fy) +
            pIllum.bgR[i00 + 1] * fx * (1 - fy) +
            pIllum.bgR[i00 + pIllum.cols] * (1 - fx) * fy +
            pIllum.bgR[i00 + pIllum.cols + 1] * fx * fy;
          const lg =
            pIllum.bgG[i00] * (1 - fx) * (1 - fy) +
            pIllum.bgG[i00 + 1] * fx * (1 - fy) +
            pIllum.bgG[i00 + pIllum.cols] * (1 - fx) * fy +
            pIllum.bgG[i00 + pIllum.cols + 1] * fx * fy;
          const lb =
            pIllum.bgB[i00] * (1 - fx) * (1 - fy) +
            pIllum.bgB[i00 + 1] * fx * (1 - fy) +
            pIllum.bgB[i00 + pIllum.cols] * (1 - fx) * fy +
            pIllum.bgB[i00 + pIllum.cols + 1] * fx * fy;
          const oi = (y * pw + x) * 4;
          const [er, eg, eb] = normalizeFlatbedPixel(
            prevBuf[oi],
            prevBuf[oi + 1],
            prevBuf[oi + 2],
            lr,
            lg,
            lb,
            'auto'
          );
          prevBuf[oi] = er;
          prevBuf[oi + 1] = eg;
          prevBuf[oi + 2] = eb;
        }
      }

      // Step 1: Keystone detection on normalized preview
      const keystone = estimateKeystoneQuad(prevBuf, pw, ph);
      if (keystone) {
        const kSrc: [
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
        ] = [
          { x: keystone.quad[0].x * (dw - 1), y: keystone.quad[0].y * (dh - 1) },
          { x: keystone.quad[1].x * (dw - 1), y: keystone.quad[1].y * (dh - 1) },
          { x: keystone.quad[2].x * (dw - 1), y: keystone.quad[2].y * (dh - 1) },
          { x: keystone.quad[3].x * (dw - 1), y: keystone.quad[3].y * (dh - 1) },
        ];
        const khFull = computeHomography(dstPts, kSrc);
        if (khFull) {
          outToRectH = khFull;
        }
        // Warp normalized preview cleanly so skew estimation runs on keystone-straight lines
        const kPrevSrc: [
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
        ] = [
          { x: keystone.quad[0].x * (pw - 1), y: keystone.quad[0].y * (ph - 1) },
          { x: keystone.quad[1].x * (pw - 1), y: keystone.quad[1].y * (ph - 1) },
          { x: keystone.quad[2].x * (pw - 1), y: keystone.quad[2].y * (ph - 1) },
          { x: keystone.quad[3].x * (pw - 1), y: keystone.quad[3].y * (ph - 1) },
        ];
        const khPrev = computeHomography(pDstPts, kPrevSrc);
        if (khPrev) {
          const prevCopy = new Uint8ClampedArray(prevBuf);
          for (let y = 0; y < ph; y++) {
            for (let x = 0; x < pw; x++) {
              const mp = applyHomography(khPrev, x, y);
              const oi = (y * pw + x) * 4;
              if (mp.x < 0 || mp.x >= pw - 1 || mp.y < 0 || mp.y >= ph - 1) {
                prevBuf[oi] = 255;
                prevBuf[oi + 1] = 255;
                prevBuf[oi + 2] = 255;
              } else {
                const x0 = Math.floor(mp.x);
                const y0 = Math.floor(mp.y);
                const si = (y0 * pw + x0) * 4;
                prevBuf[oi] = prevCopy[si];
                prevBuf[oi + 1] = prevCopy[si + 1];
                prevBuf[oi + 2] = prevCopy[si + 2];
              }
            }
          }
        }
      }

      // Step 2: Uniform micro-deskew estimation
      const skewDeg = estimateSkewAngle(prevBuf, pw, ph);
      if (Math.abs(skewDeg) >= 0.22) {
        const fitScale = computeDeskewFitScale(dw, dh, skewDeg);
        const hSkew = buildCenterRotationInverseHomography(dw, dh, skewDeg, fitScale);
        outToRectH = multiplyHomographies3x3(outToRectH, hSkew);
      }
    }
  }

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = dw;
  dstCanvas.height = dh;
  const dctx = dstCanvas.getContext('2d', { willReadFrequently: true });
  if (!dctx) throw new Error('Canvas 2D indisponible');
  const dstImg = dctx.createImageData(dw, dh);
  const dstData = dstImg.data;

  if (!hBase) {
    dctx.drawImage(srcCanvas, 0, 0, dw, dh);
    const fallbackData = dctx.getImageData(0, 0, dw, dh);
    dstData.set(fallbackData.data);
  } else {
    const hTotal = multiplyHomographies3x3(hBase, outToRectH);
    const o0 = outToRectH[0], o1 = outToRectH[1], o2 = outToRectH[2];
    const o3 = outToRectH[3], o4 = outToRectH[4], o5 = outToRectH[5];
    const o6 = outToRectH[6], o7 = outToRectH[7], o8 = outToRectH[8];

    const h0 = hTotal[0], h1 = hTotal[1], h2 = hTotal[2];
    const h3 = hTotal[3], h4 = hTotal[4], h5 = hTotal[5];
    const h6 = hTotal[6], h7 = hTotal[7], h8 = hTotal[8];

    const swMax = sw - 1;
    const shMax = sh - 1;
    const swBilin = sw - 1.001;
    const shBilin = sh - 1.001;

    // Zero-allocation single-pass Catmull-Rom bicubic (HD) or bilinear (preview) warp
    for (let y = 0; y < dh; y++) {
      const oRowX = o1 * y + o2;
      const oRowY = o4 * y + o5;
      const oRowD = o7 * y + o8;
      const hRowX = h1 * y + h2;
      const hRowY = h4 * y + h5;
      const hRowD = h7 * y + h8;

      for (let x = 0; x < dw; x++) {
        const outIdx = (y * dw + x) * 4;
        const rDenom = o6 * x + oRowD;
        if (Math.abs(rDenom) < 1e-10) {
          dstData[outIdx] = 255;
          dstData[outIdx + 1] = 255;
          dstData[outIdx + 2] = 255;
          dstData[outIdx + 3] = 255;
          continue;
        }
        const rx = (o0 * x + oRowX) / rDenom;
        const ry = (o3 * x + oRowY) / rDenom;
        if (rx < -1 || rx > dw || ry < -1 || ry > dh) {
          dstData[outIdx] = 255;
          dstData[outIdx + 1] = 255;
          dstData[outIdx + 2] = 255;
          dstData[outIdx + 3] = 255;
          continue;
        }

        const mDenom = h6 * x + hRowD;
        const mx = Math.abs(mDenom) < 1e-10 ? 0 : (h0 * x + hRowX) / mDenom;
        const my = Math.abs(mDenom) < 1e-10 ? 0 : (h3 * x + hRowY) / mDenom;

        if (isHd) {
          const cx = mx < 0 ? 0 : mx > swMax ? swMax : mx;
          const cy = my < 0 ? 0 : my > shMax ? shMax : my;
          const ix = Math.floor(cx);
          const iy = Math.floor(cy);
          const fx = cx - ix;
          const fy = cy - iy;

          // Inline Catmull-Rom cubic spline weights
          const t0 = 1 + fx;
          const wx0 = ((-0.5 * t0 + 2.5) * t0 - 4) * t0 + 2;
          const wx1 = (1.5 * fx - 2.5) * fx * fx + 1;
          const t2 = 1 - fx;
          const wx2 = (1.5 * t2 - 2.5) * t2 * t2 + 1;
          const t3 = 2 - fx;
          const wx3 = ((-0.5 * t3 + 2.5) * t3 - 4) * t3 + 2;

          const s0 = 1 + fy;
          const wy0 = ((-0.5 * s0 + 2.5) * s0 - 4) * s0 + 2;
          const wy1 = (1.5 * fy - 2.5) * fy * fy + 1;
          const s2 = 1 - fy;
          const wy2 = (1.5 * s2 - 2.5) * s2 * s2 + 1;
          const s3 = 2 - fy;
          const wy3 = ((-0.5 * s3 + 2.5) * s3 - 4) * s3 + 2;

          const sx0 = ix - 1 < 0 ? 0 : ix - 1 > swMax ? swMax : ix - 1;
          const sx1 = ix < 0 ? 0 : ix > swMax ? swMax : ix;
          const sx2 = ix + 1 < 0 ? 0 : ix + 1 > swMax ? swMax : ix + 1;
          const sx3 = ix + 2 < 0 ? 0 : ix + 2 > swMax ? swMax : ix + 2;

          const sy0 = iy - 1 < 0 ? 0 : iy - 1 > shMax ? shMax : iy - 1;
          const sy1 = iy < 0 ? 0 : iy > shMax ? shMax : iy;
          const sy2 = iy + 1 < 0 ? 0 : iy + 1 > shMax ? shMax : iy + 1;
          const sy3 = iy + 2 < 0 ? 0 : iy + 2 > shMax ? shMax : iy + 2;

          let sr = 0, sg = 0, sb = 0;

          // Row 0
          let rowOff = sy0 * sw;
          let p0 = (rowOff + sx0) * 4, p1 = (rowOff + sx1) * 4, p2 = (rowOff + sx2) * 4, p3 = (rowOff + sx3) * 4;
          sr += (srcData[p0] * wx0 + srcData[p1] * wx1 + srcData[p2] * wx2 + srcData[p3] * wx3) * wy0;
          sg += (srcData[p0 + 1] * wx0 + srcData[p1 + 1] * wx1 + srcData[p2 + 1] * wx2 + srcData[p3 + 1] * wx3) * wy0;
          sb += (srcData[p0 + 2] * wx0 + srcData[p1 + 2] * wx1 + srcData[p2 + 2] * wx2 + srcData[p3 + 2] * wx3) * wy0;

          // Row 1 (tracks 2x2 overshoot bounds)
          rowOff = sy1 * sw;
          p0 = (rowOff + sx0) * 4; p1 = (rowOff + sx1) * 4; p2 = (rowOff + sx2) * 4; p3 = (rowOff + sx3) * 4;
          sr += (srcData[p0] * wx0 + srcData[p1] * wx1 + srcData[p2] * wx2 + srcData[p3] * wx3) * wy1;
          sg += (srcData[p0 + 1] * wx0 + srcData[p1 + 1] * wx1 + srcData[p2 + 1] * wx2 + srcData[p3 + 1] * wx3) * wy1;
          sb += (srcData[p0 + 2] * wx0 + srcData[p1 + 2] * wx1 + srcData[p2 + 2] * wx2 + srcData[p3 + 2] * wx3) * wy1;

          const r11 = srcData[p1], g11 = srcData[p1 + 1], b11 = srcData[p1 + 2];
          const r21 = srcData[p2], g21 = srcData[p2 + 1], b21 = srcData[p2 + 2];

          // Row 2 (tracks 2x2 overshoot bounds)
          rowOff = sy2 * sw;
          p0 = (rowOff + sx0) * 4; p1 = (rowOff + sx1) * 4; p2 = (rowOff + sx2) * 4; p3 = (rowOff + sx3) * 4;
          sr += (srcData[p0] * wx0 + srcData[p1] * wx1 + srcData[p2] * wx2 + srcData[p3] * wx3) * wy2;
          sg += (srcData[p0 + 1] * wx0 + srcData[p1 + 1] * wx1 + srcData[p2 + 1] * wx2 + srcData[p3 + 1] * wx3) * wy2;
          sb += (srcData[p0 + 2] * wx0 + srcData[p1 + 2] * wx1 + srcData[p2 + 2] * wx2 + srcData[p3 + 2] * wx3) * wy2;

          const r12 = srcData[p1], g12 = srcData[p1 + 1], b12 = srcData[p1 + 2];
          const r22 = srcData[p2], g22 = srcData[p2 + 1], b22 = srcData[p2 + 2];

          // Row 3
          rowOff = sy3 * sw;
          p0 = (rowOff + sx0) * 4; p1 = (rowOff + sx1) * 4; p2 = (rowOff + sx2) * 4; p3 = (rowOff + sx3) * 4;
          sr += (srcData[p0] * wx0 + srcData[p1] * wx1 + srcData[p2] * wx2 + srcData[p3] * wx3) * wy3;
          sg += (srcData[p0 + 1] * wx0 + srcData[p1 + 1] * wx1 + srcData[p2 + 1] * wx2 + srcData[p3 + 1] * wx3) * wy3;
          sb += (srcData[p0 + 2] * wx0 + srcData[p1 + 2] * wx1 + srcData[p2 + 2] * wx2 + srcData[p3 + 2] * wx3) * wy3;

          const minR = Math.min(r11, r21, r12, r22), maxR = Math.max(r11, r21, r12, r22);
          const minG = Math.min(g11, g21, g12, g22), maxG = Math.max(g11, g21, g12, g22);
          const minB = Math.min(b11, b21, b12, b22), maxB = Math.max(b11, b21, b12, b22);

          dstData[outIdx] = Math.round(sr < minR ? minR : sr > maxR ? maxR : sr);
          dstData[outIdx + 1] = Math.round(sg < minG ? minG : sg > maxG ? maxG : sg);
          dstData[outIdx + 2] = Math.round(sb < minB ? minB : sb > maxB ? maxB : sb);
          dstData[outIdx + 3] = 255;
        } else {
          const u = mx < 0 ? 0 : mx > swBilin ? swBilin : mx;
          const v = my < 0 ? 0 : my > shBilin ? shBilin : my;
          const x0 = Math.floor(u);
          const y0 = Math.floor(v);
          const dx = u - x0;
          const dy = v - y0;
          const i00 = (y0 * sw + x0) * 4;
          const i10 = (y0 * sw + x0 + 1) * 4;
          const i01 = ((y0 + 1) * sw + x0) * 4;
          const i11 = ((y0 + 1) * sw + x0 + 1) * 4;
          const w00 = (1 - dx) * (1 - dy);
          const w10 = dx * (1 - dy);
          const w01 = (1 - dx) * dy;
          const w11 = dx * dy;
          dstData[outIdx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
          dstData[outIdx + 1] =
            srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
          dstData[outIdx + 2] =
            srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
          dstData[outIdx + 3] = 255;
        }
      }
    }
  }

  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

  // Pass 2: zero-allocation fine local illumination division + tone mapping
  const { bgR, bgG, bgB, cols, rows } = buildIlluminationMap(dstData, dw, dh);
  const colsSub = cols - 1.001;
  const rowsSub = rows - 1.001;
  const isBw = look === 'bw';

  for (let y = 0; y < dh; y++) {
    const gyRaw = ((y + 0.5) / dh) * rows - 0.5;
    const gy = gyRaw < 0 ? 0 : gyRaw > rowsSub ? rowsSub : gyRaw;
    const gy0 = Math.floor(gy);
    const fy = gy - gy0;
    const oneMinusFy = 1 - fy;

    for (let x = 0; x < dw; x++) {
      const gxRaw = ((x + 0.5) / dw) * cols - 0.5;
      const gx = gxRaw < 0 ? 0 : gxRaw > colsSub ? colsSub : gxRaw;
      const gx0 = Math.floor(gx);
      const fx = gx - gx0;
      const oneMinusFx = 1 - fx;

      const i00 = gy0 * cols + gx0;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;

      const w00 = oneMinusFx * oneMinusFy;
      const w10 = fx * oneMinusFy;
      const w01 = oneMinusFx * fy;
      const w11 = fx * fy;

      const lr = bgR[i00] * w00 + bgR[i10] * w10 + bgR[i01] * w01 + bgR[i11] * w11;
      const lg = bgG[i00] * w00 + bgG[i10] * w10 + bgG[i01] * w01 + bgG[i11] * w11;
      const lb = bgB[i00] * w00 + bgB[i10] * w10 + bgB[i01] * w01 + bgB[i11] * w11;

      const outIdx = (y * dw + x) * 4;
      const gainR = Math.min(2.05, 254 / (lr > 55 ? lr : 55));
      const gainG = Math.min(2.05, 254 / (lg > 55 ? lg : 55));
      const gainB = Math.min(2.05, 254 / (lb > 55 ? lb : 55));

      let nr = dstData[outIdx] * gainR;
      let ng = dstData[outIdx + 1] * gainG;
      let nb = dstData[outIdx + 2] * gainB;
      if (nr > 255) nr = 255;
      if (ng > 255) ng = 255;
      if (nb > 255) nb = 255;

      const luma = 0.299 * nr + 0.587 * ng + 0.114 * nb;

      let er: number, eg: number, eb: number;
      if (isBw) {
        const tRaw = (luma - 124) / (216 - 124);
        const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
        const smooth = t * t * (3 - 2 * t);
        const out = Math.round(10 + smooth * 245);
        er = out;
        eg = out;
        eb = out;
      } else {
        const maxC = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
        const minC = nr < ng ? (nr < nb ? nr : nb) : ng < nb ? ng : nb;
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

        let whiteSnap = 0;
        if (sat < 0.12 && luma > 219) {
          const wRaw = (luma - 219) / 7.5;
          whiteSnap = wRaw > 1 ? 1 : wRaw;
        } else if (luma > 236) {
          const wRaw = (luma - 236) / 15;
          whiteSnap = wRaw > 1 ? 1 : wRaw;
        }

        const inkDeepen = luma < 224 ? 0.56 + (luma / 224) * 0.44 : 1;
        const satBoost = luma < 226 ? 1.18 : 0.72;

        const dr = ((nr - luma) * satBoost + luma) * inkDeepen;
        const dg = ((ng - luma) * satBoost + luma) * inkDeepen;
        const db = ((nb - luma) * satBoost + luma) * inkDeepen;

        const wr = dr + whiteSnap * (255 - dr);
        const wg = dg + whiteSnap * (255 - dg);
        const wb = db + whiteSnap * (255 - db);

        er = Math.round(wr < 0 ? 0 : wr > 255 ? 255 : wr);
        eg = Math.round(wg < 0 ? 0 : wg > 255 ? 255 : wg);
        eb = Math.round(wb < 0 ? 0 : wb > 255 ? 255 : wb);
      }

      if (isHd) {
        const lum = 0.299 * er + 0.587 * eg + 0.114 * eb;
        if (lum < 224) {
          const factor = 0.64 + (lum / 224) * 0.36;
          dstData[outIdx] = Math.round(er * factor);
          dstData[outIdx + 1] = Math.round(eg * factor);
          dstData[outIdx + 2] = Math.round(eb * factor);
        } else {
          dstData[outIdx] = er;
          dstData[outIdx + 1] = eg;
          dstData[outIdx + 2] = eb;
        }
      } else {
        dstData[outIdx] = er;
        dstData[outIdx + 1] = eg;
        dstData[outIdx + 2] = eb;
      }
      dstData[outIdx + 3] = 255;
    }
  }

  // Pass 2b: auto-fill dark non-paper desk wedges touching outer borders/corners with pure white paper
  const wedgeMask = detectBorderWedgesMask(dstData, dw, dh);
  for (let p = 0; p < wedgeMask.length; p++) {
    const flag = wedgeMask[p];
    if (flag === 0) continue;
    const i = p * 4;
    if (flag === 1) {
      dstData[i] = 255;
      dstData[i + 1] = 255;
      dstData[i + 2] = 255;
    } else {
      dstData[i] = Math.round(dstData[i] * 0.25 + 255 * 0.75);
      dstData[i + 1] = Math.round(dstData[i + 1] * 0.25 + 255 * 0.75);
      dstData[i + 2] = Math.round(dstData[i + 2] * 0.25 + 255 * 0.75);
    }
  }

  // Pass 3: dual-scale near-vector scan sharpening (crisp text, logos, tables, signatures + bw despeckle)
  applyVectorCrispScanFilter(dstData, dw, dh, {
    mode: isBw ? 'bw' : 'auto',
    strength: isHd ? (isBw ? 0.94 : 0.88) : 0.42,
  });

  // Pass 4: exact lossless 90/180/270° orthogonal pixel rotation (no resampling blur)
  const normRot = ((rotation % 360) + 360) % 360;
  const rotated = rotateRgbaOrthogonal(dstData, dw, dh, normRot);

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = rotated.width;
  finalCanvas.height = rotated.height;
  const fctx = finalCanvas.getContext('2d');
  if (!fctx) throw new Error('Canvas 2D indisponible');
  const finalImg = fctx.createImageData(rotated.width, rotated.height);
  finalImg.data.set(rotated.data);
  fctx.putImageData(finalImg, 0, 0);

  const quality = isHd ? 0.96 : 0.9;
  const dataUrl = finalCanvas.toDataURL('image/jpeg', quality);
  const byteSize = Math.round((dataUrl.length * 3) / 4);
  return {
    dataUrl,
    width: finalCanvas.width,
    height: finalCanvas.height,
    byteSize,
  };
}

/**
 * Sample clean local paper color (filtering out dark wood/cloth/ink outliers)
 * and dominant ink color inside a possibly rotated OCR region.
 */
function sampleRotatedBoxColors(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number,
  angleRad: number
): { bgR: number; bgG: number; bgB: number; bgLuma: number; fg: string } {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const bgSamples: Array<{ l: number; r: number; g: number; b: number }> = [];
  const fgSamples: Array<{ l: number; r: number; g: number; b: number }> = [];

  const sampleAt = (lx: number, ly: number) => {
    const px = Math.round(cx + lx * cos - ly * sin);
    const py = Math.round(cy + lx * sin + ly * cos);
    if (px < 0 || px >= w || py < 0 || py >= h) return null;
    const i = (py * w + px) * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    return { l: 0.299 * r + 0.587 * g + 0.114 * b, r, g, b };
  };

  // Sample border ring outside the ink box so dark shadows/adjacent strokes don't tint background
  const halfW = bw * 0.5;
  const halfH = bh * 0.5;
  const stepX = Math.max(2, Math.floor(bw / 16));
  for (let lx = -halfW - 4; lx <= halfW + 4; lx += stepX) {
    const top = sampleAt(lx, -halfH - 5);
    const bot = sampleAt(lx, halfH + 5);
    if (top) bgSamples.push(top);
    if (bot) bgSamples.push(bot);
  }
  const stepY = Math.max(2, Math.floor(bh / 6));
  for (let ly = -halfH; ly <= halfH; ly += stepY) {
    const left = sampleAt(-halfW - 6, ly);
    const right = sampleAt(halfW + 6, ly);
    if (left) bgSamples.push(left);
    if (right) bgSamples.push(right);
  }

  // Sample inner pixels for actual ink color
  const innerStepX = Math.max(2, Math.floor(bw / 18));
  const innerStepY = Math.max(2, Math.floor(bh / 6));
  for (let ly = -halfH + 1; ly <= halfH - 1; ly += innerStepY) {
    for (let lx = -halfW + 1; lx <= halfW - 1; lx += innerStepX) {
      const s = sampleAt(lx, ly);
      if (s) fgSamples.push(s);
    }
  }

  // Pick average of brightest 25% of perimeter pixels -> true clean paper color without grey stickers
  bgSamples.sort((a, b) => a.l - b.l);
  let bgR = 255;
  let bgG = 255;
  let bgB = 255;
  if (bgSamples.length > 0) {
    const start = Math.floor(bgSamples.length * 0.65);
    const end = Math.max(start + 1, Math.floor(bgSamples.length * 0.92));
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    for (let k = start; k < end && k < bgSamples.length; k++) {
      sr += bgSamples[k].r;
      sg += bgSamples[k].g;
      sb += bgSamples[k].b;
      cnt++;
    }
    if (cnt > 0) {
      bgR = Math.round(sr / cnt);
      bgG = Math.round(sg / cnt);
      bgB = Math.round(sb / cnt);
    }
  }

  const bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
  if (bgLuma > 236) {
    bgR = 255;
    bgG = 255;
    bgB = 255;
  }

  // Pick darkest 2% of pixels inside the box for crisp authentic ink color (never washed-out grey)
  fgSamples.sort((a, b) => a.l - b.l);
  const darkIdx = Math.max(0, Math.floor(fgSamples.length * 0.02));
  const fgPick = fgSamples[darkIdx] || { r: 22, g: 26, b: 36, l: 26 };
  const contrast = Math.abs(bgLuma - fgPick.l);
  let fg = '#182032';
  if (bgLuma > 130) {
    if (contrast > 55 && fgPick.l < 135) {
      // Deepen slightly so anti-aliased strokes never render pale grey
      const darken = fgPick.l > 75 ? 0.62 : 0.85;
      fg = `rgb(${Math.round(fgPick.r * darken)},${Math.round(fgPick.g * darken)},${Math.round(fgPick.b * darken)})`;
    } else {
      fg = '#182032';
    }
  } else {
    fg = '#F5F4F0';
  }

  return { bgR, bgG, bgB, bgLuma, fg };
}

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

/**
 * Draw a softly feathered rounded rectangle so erased regions blend seamlessly into paper.
 */
function fillFeatheredRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number
): void {
  ctx.save();
  const radius = Math.min(6, w * 0.08, h * 0.2);
  const traceRoundRect = (ox: number, oy: number, rw: number, rh: number, rad: number) => {
    ctx.beginPath();
    ctx.moveTo(ox + rad, oy);
    ctx.arcTo(ox + rw, oy, ox + rw, oy + rh, rad);
    ctx.arcTo(ox + rw, oy + rh, ox, oy + rh, rad);
    ctx.arcTo(ox, oy + rh, ox, oy, rad);
    ctx.arcTo(ox, oy, ox + rw, oy, rad);
    ctx.closePath();
  };

  ctx.fillStyle = `rgba(${r},${g},${b},0.85)`;
  traceRoundRect(x - 2.5, y - 2.5, w + 5, h + 5, radius + 1.5);
  ctx.fill();

  ctx.fillStyle = `rgb(${r},${g},${b})`;
  traceRoundRect(x - 1, y - 1, w + 2, h + 2, radius);
  ctx.fill();
  ctx.restore();
}

/**
 * Expand an axis-aligned OCR box inside its 4-way neighbor corridor to swallow all
 * original characters (including wider CJK character spacing), while stopping strictly
 * before vertical or horizontal table grid rules so borders remain intact.
 */
function expandEraseBoundsToInk(
  srcPixels: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  neighborLeftLimit: number,
  neighborRightLimit: number,
  neighborTopLimit: number,
  neighborBotLimit: number,
  bgLuma: number
): { x0: number; y0: number; x1: number; y1: number; inkX0: number; inkY0: number; inkX1: number; inkY1: number } {
  const inkThresh = Math.max(142, bgLuma - 32);

  const isInk = (px: number, py: number) => {
    if (px < 0 || px >= w || py < 0 || py >= h) return false;
    const i = (py * w + px) * 4;
    const r = srcPixels[i];
    const g = srcPixels[i + 1];
    const b = srcPixels[i + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    return luma - chroma * 0.25 < inkThresh;
  };

  const rowInkRatio = (py: number, lx: number, rx: number) => {
    let dark = 0;
    let total = 0;
    const step = Math.max(1, Math.floor((rx - lx) / 80));
    for (let px = Math.max(0, Math.floor(lx)); px < Math.min(w, Math.ceil(rx)); px += step) {
      total++;
      if (isInk(px, py)) dark++;
    }
    return total > 0 ? dark / total : 0;
  };

  const colInkRatio = (px: number, ty: number, by: number) => {
    let dark = 0;
    let total = 0;
    const startY = Math.max(0, Math.floor(ty));
    const endY = Math.min(h, Math.ceil(by));
    for (let py = startY; py < endY; py++) {
      total++;
      if (isInk(px, py)) dark++;
    }
    return { ratio: total > 0 ? dark / total : 0, dark };
  };

  const boxH = Math.max(8, y1 - y0);
  const boxW = Math.max(12, x1 - x0);
  const maxGrowY = Math.min(Math.round(boxH * 0.8), 38);
  const maxGrowX = Math.min(Math.round(Math.max(boxW * 0.35, boxH * 2.2)), 90);
  const gapTolX = Math.min(11, Math.max(6, Math.round(boxH * 0.42)));

  let ey0 = Math.max(0, Math.floor(y0));
  let ey1 = Math.min(h - 1, Math.ceil(y1));
  let ex0 = Math.max(0, Math.floor(x0));
  let ex1 = Math.min(w - 1, Math.ceil(x1));

  // Trim inside edges slightly off any vertical/horizontal table borders first
  const minY = Math.max(0, Math.floor(Math.max(y0 - maxGrowY, neighborTopLimit)));
  let gap = 0;
  for (let py = ey0 - 1; py >= minY; py--) {
    const ratio = rowInkRatio(py, ex0, ex1);
    if (ratio > 0.56) break; // horizontal table line — preserve it!
    if (ratio > 0.008) {
      ey0 = py;
      gap = 0;
    } else {
      gap++;
      if (gap >= 5) break;
    }
  }

  const maxY = Math.min(h - 1, Math.ceil(Math.min(y1 + maxGrowY, neighborBotLimit)));
  gap = 0;
  for (let py = ey1 + 1; py <= maxY; py++) {
    const ratio = rowInkRatio(py, ex0, ex1);
    if (ratio > 0.56) break;
    if (ratio > 0.008) {
      ey1 = py;
      gap = 0;
    } else {
      gap++;
      if (gap >= 5) break;
    }
  }

  // Expand left/right stopping cleanly BEFORE vertical table grid lines & horizontal neighbor limits
  const minX = Math.max(0, Math.floor(Math.max(x0 - maxGrowX, neighborLeftLimit)));
  gap = 0;
  for (let px = ex0 - 1; px >= minX; px--) {
    const { ratio, dark } = colInkRatio(px, Math.max(0, ey0 - 1), Math.min(h - 1, ey1 + 1));
    if (ratio > 0.58) break; // vertical table rule — do NOT erase border!
    if (dark >= 2) {
      ex0 = px;
      gap = 0;
    } else {
      gap++;
      if (gap >= gapTolX) break;
    }
  }

  const maxX = Math.min(w - 1, Math.ceil(Math.min(x1 + maxGrowX, neighborRightLimit)));
  gap = 0;
  for (let px = ex1 + 1; px <= maxX; px++) {
    const { ratio, dark } = colInkRatio(px, Math.max(0, ey0 - 1), Math.min(h - 1, ey1 + 1));
    if (ratio > 0.58) break;
    if (dark >= 2) {
      ex1 = px;
      gap = 0;
    } else {
      gap++;
      if (gap >= gapTolX) break;
    }
  }

  // Locate true interior text ink bounds inside the safe cell (ignoring long outer border rules)
  let inkX0 = ex1;
  let inkX1 = ex0;
  let inkY0 = ey1;
  let inkY1 = ey0;
  for (let py = ey0; py <= ey1; py++) {
    if (rowInkRatio(py, ex0, ex1) > 0.58) continue;
    for (let px = ex0; px <= ex1; px++) {
      if (isInk(px, py)) {
        if (px < inkX0) inkX0 = px;
        if (px > inkX1) inkX1 = px;
        if (py < inkY0) inkY0 = py;
        if (py > inkY1) inkY1 = py;
      }
    }
  }

  const hasTightInk = inkX1 > inkX0 + 4 && inkY1 > inkY0 + 3;
  return {
    x0: ex0,
    y0: ey0,
    x1: ex1,
    y1: ey1,
    inkX0: hasTightInk ? inkX0 : ex0,
    inkY0: hasTightInk ? inkY0 : ey0,
    inkX1: hasTightInk ? inkX1 : ex1,
    inkY1: hasTightInk ? inkY1 : ey1,
  };
}

export interface RenderedTranslationResult {
  dataUrl: string;
  translatedBlocks: OcrBlock[];
  deskewDeg: number;
  fitScale: number;
}

/**
 * Hybrid in-place visual document translation:
 * 1. Automatically detects & deskews tilted pages with corner-safe fit scaling so every line sits crisp & horizontal.
 * 2. Uses page-wide consensus line angle so noisy OCR angles never twist individual translated lines.
 * 3. Expands each erase patch around real printed ink (zero ghost original letters underneath!).
 * 4. Returns synchronized deskewed translatedBlocks so invisible selectable OCR & PDF match pixel-for-pixel.
 */
export async function renderTranslatedPageImage(options: {
  baseDataUrl: string;
  originalBlocks: OcrBlock[];
  translatedBlocks: OcrBlock[];
}): Promise<RenderedTranslationResult> {
  const { baseDataUrl, originalBlocks, translatedBlocks } = options;
  const img = await loadImage(baseDataUrl);
  const w = img.naturalWidth || 900;
  const h = img.naturalHeight || 1200;

  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = w;
  rawCanvas.height = h;
  const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
  if (!rawCtx) throw new Error('Canvas 2D indisponible');
  rawCtx.fillStyle = '#FFFFFF';
  rawCtx.fillRect(0, 0, w, h);
  rawCtx.drawImage(img, 0, 0, w, h);

  // Detect any residual global page skew (common in photographed forms!)
  const rawPixels = rawCtx.getImageData(0, 0, w, h).data;
  const globalSkewDeg = estimateSkewAngle(rawPixels, w, h);
  const fitScale = Math.abs(globalSkewDeg) >= 0.25 ? computeDeskewFitScale(w, h, globalSkewDeg) : 1;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D indisponible');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);

  if (Math.abs(globalSkewDeg) >= 0.25) {
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate((-globalSkewDeg * Math.PI) / 180);
    ctx.scale(fitScale, fitScale);
    ctx.drawImage(rawCanvas, -w / 2, -h / 2);
    ctx.restore();
  } else {
    ctx.drawImage(rawCanvas, 0, 0);
  }

  const srcPixels = ctx.getImageData(0, 0, w, h).data;

  // Map a point from original image space into deskewed + fitScaled canvas space
  const deskewDegApplied = Math.abs(globalSkewDeg) >= 0.25 ? -globalSkewDeg : 0;
  const deskewRad = (deskewDegApplied * Math.PI) / 180;
  const dCos = Math.cos(deskewRad);
  const dSin = Math.sin(deskewRad);
  const mapPoint = (px: number, py: number) => {
    const dx = (px - w / 2) * fitScale;
    const dy = (py - h / 2) * fitScale;
    return {
      x: w / 2 + dx * dCos - dy * dSin,
      y: h / 2 + dx * dSin + dy * dCos,
    };
  };

  // Compute page-wide consensus angle so individual hallucinated LLM angles never twist a single line
  const count = Math.min(originalBlocks.length, translatedBlocks.length);
  const angleInputs: Array<number | undefined> = [];
  for (let i = 0; i < count; i++) {
    angleInputs.push(originalBlocks[i]?.angleDeg ?? translatedBlocks[i]?.angleDeg);
  }
  const { resolveBlockAngle } = resolveConsensusTextAngle(
    angleInputs,
    Math.abs(globalSkewDeg) >= 0.25 ? globalSkewDeg : 0
  );

  // Sync every returned block box with the exact deskewed + fitScaled canvas geometry
  const syncedTranslatedBlocks: OcrBlock[] = translatedBlocks.map((trans, i) => {
    const orig = originalBlocks[i];
    const baseBox = orig?.box ?? trans.box;
    const relAngleDeg = resolveBlockAngle(orig?.angleDeg ?? trans.angleDeg);
    const syncedBox =
      deskewDegApplied !== 0 || fitScale !== 1
        ? rotateNormalizedBox(baseBox, deskewDegApplied, w, h, fitScale)
        : baseBox;
    return {
      ...trans,
      box: syncedBox,
      angleDeg: relAngleDeg,
    };
  });

  // Sample original colors & transform boxes into deskewed coordinates
  const rawItems: Array<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    cx: number;
    cy: number;
    bw: number;
    bh: number;
    angleRad: number;
    bgR: number;
    bgG: number;
    bgB: number;
    bgLuma: number;
    fg: string;
    block: OcrBlock;
    blockIndex: number;
  }> = [];

  for (let i = 0; i < count; i++) {
    const orig = originalBlocks[i];
    const trans = syncedTranslatedBlocks[i];
    if (!orig?.box || !trans?.text?.trim()) continue;
    if (orig.text.trim() === trans.text.trim()) continue;
    const [ymin, xmin, ymax, xmax] = orig.box;
    const ox = clamp((xmin / 1000) * w, 0, w - 4);
    const oy = clamp((ymin / 1000) * h, 0, h - 4);
    const bw = Math.max(14, ((xmax - xmin) / 1000) * w * fitScale);
    const bh = Math.max(10, ((ymax - ymin) / 1000) * h * fitScale);
    const centerMapped = mapPoint(
      ox + ((xmax - xmin) / 2000) * w,
      oy + ((ymax - ymin) / 2000) * h
    );

    const relAngleDeg = trans.angleDeg ?? 0;
    const angleRad = (relAngleDeg * Math.PI) / 180;

    const colors = sampleRotatedBoxColors(srcPixels, w, h, centerMapped.x, centerMapped.y, bw, bh, angleRad);
    rawItems.push({
      x0: centerMapped.x - bw / 2,
      y0: centerMapped.y - bh / 2,
      x1: centerMapped.x + bw / 2,
      y1: centerMapped.y + bh / 2,
      cx: centerMapped.x,
      cy: centerMapped.y,
      bw,
      bh,
      angleRad,
      bgR: colors.bgLuma > 218 ? 255 : colors.bgR,
      bgG: colors.bgLuma > 218 ? 255 : colors.bgG,
      bgB: colors.bgLuma > 218 ? 255 : colors.bgB,
      bgLuma: colors.bgLuma,
      fg: trans.textColor || colors.fg,
      block: trans,
      blockIndex: i,
    });
  }

  // Build full 4-way collision map from ALL original blocks (including unchanged/skipped lines!)
  // so erasing a translated line NEVER clips an adjacent column or unchanged line.
  const allBlockRects = originalBlocks
    .map((orig) => {
      if (!orig?.box) return null;
      const [ymin, xmin, ymax, xmax] = orig.box;
      const ox = clamp((xmin / 1000) * w, 0, w - 4);
      const oy = clamp((ymin / 1000) * h, 0, h - 4);
      const bw = Math.max(14, ((xmax - xmin) / 1000) * w * fitScale);
      const bh = Math.max(10, ((ymax - ymin) / 1000) * h * fitScale);
      const centerMapped = mapPoint(
        ox + ((xmax - xmin) / 2000) * w,
        oy + ((ymax - ymin) / 2000) * h
      );
      return {
        x0: centerMapped.x - bw / 2,
        y0: centerMapped.y - bh / 2,
        x1: centerMapped.x + bw / 2,
        y1: centerMapped.y + bh / 2,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  // Sort top-to-bottom so neighbor clearance keeps rows aligned strictly inside their own cells
  const ordered = [...rawItems].sort((a, b) => a.cy - b.cy);

  // Pass 1: expand each erase patch within 4-way cell corridor without eating table rules
  const eraseRects = ordered.map((item) => {
    const corridor = computeCellSafeCorridor(
      { x0: item.x0, y0: item.y0, x1: item.x1, y1: item.y1 },
      allBlockRects,
      w,
      h
    );

    if (Math.abs(item.angleRad) < 0.08) {
      const exp = expandEraseBoundsToInk(
        srcPixels,
        w,
        h,
        item.x0,
        item.y0,
        item.x1,
        item.y1,
        corridor.leftLimit,
        corridor.rightLimit,
        corridor.topLimit,
        corridor.botLimit,
        item.bgLuma
      );
      const safeX0 = Math.max(corridor.leftLimit, exp.x0);
      const safeX1 = Math.min(corridor.rightLimit, exp.x1);
      const safeY0 = Math.max(corridor.topLimit, exp.y0);
      const safeY1 = Math.min(corridor.botLimit, exp.y1);
      const padX = Math.max(0, Math.min(2, (safeX0 - corridor.leftLimit) * 0.45, (corridor.rightLimit - safeX1) * 0.45));
      const padY = Math.max(0, Math.min(2, (safeY0 - corridor.topLimit) * 0.45, (corridor.botLimit - safeY1) * 0.45));
      const drawX0 = Math.max(safeX0, Math.min(item.x0, exp.inkX0));
      const drawX1 = Math.min(safeX1, Math.max(item.x1, exp.inkX1));
      const drawY0 = Math.max(safeY0, exp.inkY0);
      const drawY1 = Math.min(safeY1, exp.inkY1);
      return {
        item,
        cx: (safeX0 + safeX1) / 2,
        cy: (safeY0 + safeY1) / 2,
        bw: Math.max(8, safeX1 - safeX0),
        bh: Math.max(8, safeY1 - safeY0),
        drawX0,
        drawY0,
        drawBw: Math.max(12, drawX1 - drawX0),
        drawBh: Math.max(8, drawY1 - drawY0),
        padX,
        padY,
        topLimit: corridor.topLimit,
        botLimit: corridor.botLimit,
      };
    }

    return {
      item,
      cx: item.cx,
      cy: item.cy,
      bw: item.bw + 8,
      bh: item.bh + 4,
      drawX0: item.x0,
      drawY0: item.y0,
      drawBw: item.bw,
      drawBh: item.bh,
      padX: 1,
      padY: 1,
      topLimit: corridor.topLimit,
      botLimit: corridor.botLimit,
    };
  });

  for (const r of eraseRects) {
    ctx.save();
    ctx.translate(r.cx, r.cy);
    ctx.rotate(r.item.angleRad);
    fillFeatheredRect(
      ctx,
      -r.bw / 2 - r.padX,
      -r.bh / 2 - r.padY,
      r.bw + r.padX * 2,
      r.bh + r.padY * 2,
      r.item.bgR,
      r.item.bgG,
      r.item.bgB
    );
    ctx.restore();
  }

  // Pass 2: render crisp translated text strictly aligned, matching original ink weight, style, italic, underline & height
  const measureBoxInkMetrics = (
    itemX0: number,
    itemY0: number,
    itemBw: number,
    itemBh: number,
    bgLuma: number
  ): { capHeightPx: number; inkBoldRatio: number; inkBaselineOffset: number } => {
    const sx0 = Math.max(0, Math.floor(itemX0));
    const sy0 = Math.max(0, Math.floor(itemY0));
    const sx1 = Math.min(w - 1, Math.ceil(itemX0 + itemBw));
    const sy1 = Math.min(h - 1, Math.ceil(itemY0 + itemBh));
    const inkThresh = Math.min(198, Math.max(75, bgLuma - 42));
    let minY = sy1;
    let maxY = sy0;
    let inkCount = 0;
    let boxArea = 0;
    const stepX = itemBw > 220 ? 2 : 1;

    for (let y = sy0; y <= sy1; y++) {
      let rowInk = 0;
      for (let x = sx0; x <= sx1; x += stepX) {
        const i = (y * w + x) * 4;
        const lum = 0.299 * srcPixels[i] + 0.587 * srcPixels[i + 1] + 0.114 * srcPixels[i + 2];
        boxArea++;
        if (lum < inkThresh) {
          rowInk++;
          inkCount++;
        }
      }
      if (rowInk > 0) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    const spanH = maxY >= minY ? maxY - minY + 1 : itemBh * 0.72;
    const capHeightPx = clamp(spanH, itemBh * 0.42, itemBh * 0.96);
    const inkBoldRatio = boxArea > 0 ? inkCount / boxArea : 0.14;
    const inkCenter = maxY >= minY ? (minY + maxY) * 0.5 : itemY0 + itemBh * 0.5;
    const inkBaselineOffset = clamp(inkCenter - (itemY0 + itemBh * 0.5), -itemBh * 0.18, itemBh * 0.18);
    return { capHeightPx, inkBoldRatio, inkBaselineOffset };
  };

  const placedSlots: Array<{ x1: number; x2: number; y1: number; y2: number }> = [];
  ctx.textBaseline = 'middle';

  for (const r of eraseRects) {
    const item = r.item;
    const rawDx = r.drawX0;
    const rawDx2 = r.drawX0 + r.drawBw;
    const boxCenterX = r.drawX0 + r.drawBw / 2;
    const naturalTop = r.drawY0;
    const naturalBot = Math.min(r.botLimit, r.drawY0 + r.drawBh);

    const inkMetrics = measureBoxInkMetrics(r.drawX0, r.drawY0, r.drawBw, r.drawBh, item.bgLuma);
    const typo = resolveBlockTypography({
      fontStyle: item.block.fontStyle,
      weight: item.block.weight,
      bold: item.block.bold,
      italic: item.block.italic,
      underline: item.block.underline,
      inkBoldRatio: inkMetrics.inkBoldRatio,
    });
    const baseFontWeight = typo.fontWeight;
    const boldWeight = Math.max(700, baseFontWeight);
    const blockDefaultBold = Boolean(item.block.bold || baseFontWeight >= 600);
    const fontForWeight = (sz: number, isBold: boolean) =>
      `${typo.fontStyleCss} ${isBold ? boldWeight : baseFontWeight} ${sz}px ${typo.fontFamily}`;

    const rawFormatted = item.block.formattedText || item.block.text;
    const richRuns = parseInlineBoldRuns(rawFormatted, blockDefaultBold);
    const hasMixedRuns = richRuns.some((seg) => seg.bold) && richRuns.some((seg) => !seg.bold);

    const measureRichLineWidth = (sz: number, segs: InlineTextRun[]): number => {
      let total = 0;
      for (const seg of segs) {
        if (!seg.text) continue;
        ctx.font = fontForWeight(sz, seg.bold);
        total += ctx.measureText(seg.text).width;
      }
      return total;
    };

    const wrapRichRuns = (sz: number, maxW: number): InlineTextRun[][] => {
      const tokens: InlineTextRun[] = [];
      for (const seg of richRuns) {
        const parts = seg.text.split(/(\s+)/);
        for (const part of parts) {
          if (part) tokens.push({ text: part, bold: seg.bold });
        }
      }
      const wrapped: InlineTextRun[][] = [];
      let currentLine: InlineTextRun[] = [];
      let currentW = 0;

      for (const tok of tokens) {
        const isSpace = /^\s+$/.test(tok.text);
        if (currentLine.length === 0 && isSpace) continue;
        ctx.font = fontForWeight(sz, tok.bold);
        const tw = ctx.measureText(tok.text).width;
        if (currentLine.length > 0 && !isSpace && currentW + tw > maxW) {
          while (currentLine.length > 0 && /^\s+$/.test(currentLine[currentLine.length - 1].text)) {
            currentLine.pop();
          }
          wrapped.push(currentLine);
          currentLine = [tok];
          currentW = tw;
        } else {
          const prev = currentLine[currentLine.length - 1];
          if (prev && prev.bold === tok.bold) {
            prev.text += tok.text;
          } else {
            currentLine.push({ ...tok });
          }
          currentW += tw;
        }
      }
      while (currentLine.length > 0 && /^\s+$/.test(currentLine[currentLine.length - 1].text)) {
        currentLine.pop();
      }
      if (currentLine.length > 0) wrapped.push(currentLine);
      return wrapped.length > 0 ? wrapped : [[{ text: item.block.text, bold: blockDefaultBold }]];
    };

    let safeTop = naturalTop;
    for (const prev of placedSlots) {
      const xOverlap = Math.min(rawDx2, prev.x2) - Math.max(rawDx, prev.x1);
      if (xOverlap > Math.min(r.drawBw, prev.x2 - prev.x1) * 0.25 && safeTop < prev.y2 + 1 && naturalTop >= prev.y1 - 2) {
        // Only nudge inside THIS cell's vertical corridor — never overflow below botLimit!
        safeTop = Math.min(prev.y2 + 1, Math.max(naturalTop, r.botLimit - 9));
      }
    }
    const maxAvailH = Math.max(8, Math.min(r.drawBh * 1.15, Math.max(naturalBot, r.botLimit) - safeTop));
    const drawCy = clamp(
      safeTop + maxAvailH / 2 + inkMetrics.inkBaselineOffset * 0.5,
      safeTop + 4,
      Math.max(safeTop + 4, r.botLimit - 4)
    );
    const isNarrowBox = r.drawBh / Math.max(1, r.drawBw) > 0.34 || item.block.text.length > 72;

    const targetFromInk = isNarrowBox
      ? maxAvailH * 0.66
      : Math.min(maxAvailH * 0.88, inkMetrics.capHeightPx * 1.02);
    const maxFont = Math.max(8.5, Math.min(34, Math.round(targetFromInk * 2) / 2));
    const minFont = Math.max(6.5, Math.round(Math.min(8.5, maxAvailH * 0.38)));

    let fontSize = maxFont;
    let richLines: InlineTextRun[][] = [richRuns];

    if (isNarrowBox) {
      while (fontSize >= minFont) {
        richLines = wrapRichRuns(fontSize, r.drawBw * 0.96);
        const lh = fontSize * 1.12;
        if (richLines.length * lh <= maxAvailH * 1.05 || fontSize === minFont) break;
        fontSize -= 0.5;
      }
    } else {
      while (fontSize >= minFont) {
        if (measureRichLineWidth(fontSize, richRuns) <= r.drawBw * 0.96 || fontSize === minFont) break;
        fontSize -= 0.5;
      }
      richLines = [richRuns];
    }

    const lineHeight = fontSize * 1.12;
    const totalH = richLines.length * lineHeight;
    placedSlots.push({
      x1: rawDx,
      x2: rawDx2,
      y1: Math.max(r.topLimit, drawCy - totalH / 2),
      y2: Math.min(r.botLimit, drawCy + totalH / 2),
    });

    // Keep synced block box aligned cleanly with exact drawn translation coordinates
    syncedTranslatedBlocks[item.blockIndex] = {
      ...syncedTranslatedBlocks[item.blockIndex],
      box: [
        Math.round(clamp(((drawCy - totalH / 2) / h) * 1000, 0, 996) * 10) / 10,
        Math.round(clamp((rawDx / w) * 1000, 0, 996) * 10) / 10,
        Math.round(clamp(((drawCy + totalH / 2) / h) * 1000, 4, 1000) * 10) / 10,
        Math.round(clamp((rawDx2 / w) * 1000, 4, 1000) * 10) / 10,
      ],
    };

    ctx.save();
    ctx.translate(boxCenterX, drawCy);
    ctx.rotate(item.angleRad);
    ctx.fillStyle = item.fg;
    ctx.strokeStyle = item.fg;
    const align = item.block.align || 'left';
    const anchorX = align === 'center' ? 0 : align === 'right' ? r.drawBw / 2 : -r.drawBw / 2;

    let cursorY = -totalH / 2 + lineHeight / 2;
    for (const lineRuns of richLines) {
      const drawMaxW = r.drawBw * 0.96;
      if (!hasMixedRuns) {
        const plainLine = lineRuns.map((s) => s.text).join('');
        ctx.font = fontForWeight(fontSize, Boolean(lineRuns[0]?.bold));
        ctx.textAlign = align;
        ctx.fillText(plainLine, anchorX, cursorY, drawMaxW);
        if (typo.underline) {
          const lw = Math.min(drawMaxW, ctx.measureText(plainLine).width);
          const ulStart = align === 'center' ? anchorX - lw / 2 : align === 'right' ? anchorX - lw : anchorX;
          const ulY = cursorY + fontSize * 0.44;
          ctx.lineWidth = Math.max(0.8, fontSize * 0.065);
          ctx.beginPath();
          ctx.moveTo(ulStart, ulY);
          ctx.lineTo(ulStart + lw, ulY);
          ctx.stroke();
        }
      } else {
        const naturalW = measureRichLineWidth(fontSize, lineRuns);
        const squeezeX = naturalW > drawMaxW && naturalW > 0 ? drawMaxW / naturalW : 1;
        const drawnW = naturalW * squeezeX;
        const lineStartX =
          align === 'center' ? anchorX - drawnW / 2 : align === 'right' ? anchorX - drawnW : anchorX;

        ctx.save();
        ctx.textAlign = 'left';
        ctx.translate(lineStartX, cursorY);
        if (squeezeX < 1) ctx.scale(squeezeX, 1);
        let segX = 0;
        for (const seg of lineRuns) {
          if (!seg.text) continue;
          ctx.font = fontForWeight(fontSize, seg.bold);
          ctx.fillText(seg.text, segX, 0);
          segX += ctx.measureText(seg.text).width;
        }
        if (typo.underline) {
          const ulY = fontSize * 0.44;
          ctx.lineWidth = Math.max(0.8, fontSize * 0.065);
          ctx.beginPath();
          ctx.moveTo(0, ulY);
          ctx.lineTo(naturalW, ulY);
          ctx.stroke();
        }
        ctx.restore();
      }
      cursorY += lineHeight;
    }
    ctx.restore();
  }

  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.94),
    translatedBlocks: syncedTranslatedBlocks,
    deskewDeg: Math.abs(globalSkewDeg) >= 0.25 ? globalSkewDeg : 0,
    fitScale,
  };
}

/**
 * Convert a remote/local URL or data URL into a clean JPEG data URL for PDF/API uploads.
 */
export async function toJpegDataUrl(
  src: string,
  maxEdge = 1400,
  quality = 0.92
): Promise<{ dataUrl: string; base64: string; width: number; height: number }> {
  const img = await loadImage(src);
  const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas indisponible');
  ctx.drawImage(img, 0, 0, width, height);
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const base64 = dataUrl.split(',')[1] || '';
  return { dataUrl, base64, width, height };
}

/**
 * Downsample an image quickly and check for substantial horizontal text-ink bands
 * that were completely missed by the OCR bounding boxes.
 */
export async function analyzeUncoveredInkBandsFromImage(
  src: string,
  blocks: readonly OcrBlock[]
): Promise<UncoveredInkReport> {
  const img = await loadImage(src);
  const maxDim = 480;
  const scale = Math.min(1, maxDim / Math.max(1, Math.max(img.naturalWidth, img.naturalHeight)));
  const width = Math.max(40, Math.round(img.naturalWidth * scale));
  const height = Math.max(40, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { uncoveredRatio: 0, bands: [] };
  ctx.drawImage(img, 0, 0, width, height);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  return findUncoveredInkBands(pixels, width, height, blocks);
}

/**
 * Downsample an image quickly and check for uncovered 2D text-ink regions
 * (dropped columns, missed paragraphs, margin notes, stamps, badges & faint handwriting).
 */
export async function analyzeUncoveredInkRegionsFromImage(
  src: string,
  blocks: readonly OcrBlock[]
): Promise<UncoveredInkGridReport> {
  const img = await loadImage(src);
  const maxDim = 560;
  const scale = Math.min(1, maxDim / Math.max(1, Math.max(img.naturalWidth, img.naturalHeight)));
  const width = Math.max(60, Math.round(img.naturalWidth * scale));
  const height = Math.max(60, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { uncoveredRatio: 0, totalTextCells: 0, uncoveredTextCells: 0, regions: [] };
  ctx.drawImage(img, 0, 0, width, height);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  return findUncoveredInkRegions(pixels, width, height, blocks);
}

/**
 * Crop a normalized 0..1000 region [ymin, xmin, ymax, xmax] from an image and encode
 * as a crisp JPEG (upscaled gently when small, optional faint-ink/handwriting contrast boost)
 * for targeted recovery OCR.
 */
export async function cropRegionToJpegDataUrl(
  src: string,
  cropBox: [number, number, number, number],
  maxEdge = 1600,
  boostContrast = false
): Promise<{ dataUrl: string; base64: string; width: number; height: number }> {
  const img = await loadImage(src);
  const iw = img.naturalWidth || 900;
  const ih = img.naturalHeight || 1200;
  const sx = Math.max(0, Math.floor((cropBox[1] / 1000) * iw));
  const sy = Math.max(0, Math.floor((cropBox[0] / 1000) * ih));
  const sw = Math.max(16, Math.min(iw - sx, Math.ceil(((cropBox[3] - cropBox[1]) / 1000) * iw)));
  const sh = Math.max(16, Math.min(ih - sy, Math.ceil(((cropBox[2] - cropBox[0]) / 1000) * ih)));

  const longest = Math.max(sw, sh);
  const targetScale = longest < 950 ? Math.min(2.2, 1200 / longest) : Math.min(1, maxEdge / longest);
  const dw = Math.max(16, Math.round(sw * targetScale));
  const dh = Math.max(16, Math.round(sh * targetScale));

  const canvas = document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d', { willReadFrequently: boostContrast });
  if (!ctx) throw new Error('Canvas indisponible');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);

  if (boostContrast) {
    // Pen & handwriting contrast stretch: pulls pale ballpoint/gel/pencil strokes crisply dark
    // while anchoring white paper cleanly so OCR sees every cursive letter clearly.
    const imgData = ctx.getImageData(0, 0, dw, dh);
    const d = imgData.data;
    const sampleStep = Math.max(4, Math.floor(d.length / 4 / 2000) * 4);
    const lums: number[] = [];
    for (let i = 0; i < d.length; i += sampleStep) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      lums.push(Math.max(0, lum - chroma * 0.35));
    }
    lums.sort((a, b) => a - b);
    const low = Math.max(0, Math.min(120, lums[Math.floor(lums.length * 0.03)] ?? 20));
    const high = Math.max(low + 48, Math.min(255, lums[Math.floor(lums.length * 0.90)] ?? 242));
    const invSpan = 255 / (high - low);
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      // Extra darkening when pixel carries pen color chroma or medium-grey pencil stroke
      const penPull = lum < 236 && chroma > 14 ? 0.72 : 1;
      for (let c = 0; c < 3; c++) {
        const v = (d[i + c] * penPull - low) * invSpan;
        const n = Math.max(0, Math.min(1, v / 255));
        d[i + c] = Math.round(Math.pow(n, 1.32) * 255);
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
  const base64 = dataUrl.split(',')[1] || '';
  return { dataUrl, base64, width: dw, height: dh };
}

/**
 * Generate a genuinely SEARCHABLE PDF whose page size/orientation adapts cleanly to each page's
 * aspect ratio, with pixel-calibrated invisible selectable text anchored over every OCR box.
 */
export async function generateDocumentPdf(
  doc: ScannedDocument,
  useTranslated = false,
  maxEdge = 2200
): Promise<{
  blob: Blob;
  base64: string;
  filename: string;
}> {
  let pdf: jsPDF | null = null;

  if (doc.pages.length > 0) {
    for (let i = 0; i < doc.pages.length; i++) {
      const page = doc.pages[i];
      const showTranslated = Boolean(useTranslated && page.translatedDataUrl);
      const imageUrl = showTranslated
        ? page.translatedDataUrl!
        : page.processedDataUrl || page.rawDataUrl;
      const imgInfo = await toJpegDataUrl(imageUrl, maxEdge);
      const layout = computePdfPageLayout(imgInfo.width, imgInfo.height);

      if (!pdf) {
        pdf = new jsPDF({
          orientation: layout.orientation,
          unit: 'mm',
          format: [layout.pageW, layout.pageH],
        });
      } else {
        pdf.addPage([layout.pageW, layout.pageH], layout.orientation);
      }

      pdf.addImage(
        imgInfo.dataUrl,
        'JPEG',
        layout.ox,
        layout.oy,
        layout.drawW,
        layout.drawH,
        undefined,
        'FAST'
      );

      // Embed invisible selectable text layer positioned pixel-accurately over exact OCR boxes
      const blocks = showTranslated && page.translatedBlocks?.length ? page.translatedBlocks : page.ocrBlocks;
      if (blocks && blocks.length > 0) {
        pdf.setFont('helvetica', 'normal');
        for (const block of blocks) {
          const singleLine = block.text?.replace(/\s+/g, ' ').trim();
          if (!singleLine || !block.box) continue;
          const prelim = computePdfTextBlockPlacement(block.box, layout, 0, block.angleDeg ?? 0);
          pdf.setFontSize(prelim.fontPt);
          // For non-Latin scripts where Helvetica getTextWidth misreports width, guard against bogus 0/inflated metrics
          const hasNonLatin = /[^\u0000-\u024f]/.test(singleLine);
          const rawMeasuredMm = pdf.getTextWidth(singleLine);
          const safeMeasuredMm = hasNonLatin
            ? Math.max(prelim.bw * 0.72, Array.from(singleLine).length * prelim.fontPt * 0.24)
            : rawMeasuredMm;
          const placed = computePdfTextBlockPlacement(
            block.box,
            layout,
            safeMeasuredMm,
            block.angleDeg ?? 0
          );

          pdf.text(singleLine, placed.bx, placed.cy, {
            baseline: 'middle',
            align: 'left',
            horizontalScale: placed.horizontalScale,
            renderingMode: 'invisible',
            angle: placed.angleDeg !== 0 ? -placed.angleDeg : undefined,
          });
        }
      } else if (i === 0 && doc.ocrText.trim()) {
        // Fallback invisible full text when coordinates weren't available
        pdf.setFontSize(9);
        const lines = pdf.splitTextToSize(doc.ocrText.slice(0, 4500), layout.drawW);
        pdf.text(lines, layout.ox + 2, layout.oy + 6, { renderingMode: 'invisible' });
      }
    }
  } else {
    pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(18);
    pdf.text(doc.title, 18, 24);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(11);
    const body = doc.summary || doc.ocrText || 'Document FolioScan';
    const lines = pdf.splitTextToSize(body, 174);
    pdf.text(lines, 18, 38);
  }

  const finalPdf = pdf ?? new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const suffix = useTranslated ? 'traduit' : 'scan';
  const filename = sanitizeFilename(`${doc.title}-${suffix}`, 'pdf');
  const blob = finalPdf.output('blob');
  const dataUri = finalPdf.output('datauristring');
  const base64 = dataUri.split(',')[1] || '';
  return { blob, base64, filename };
}

/**
 * Download a Blob safely in browser.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Read a Blob/File as a Data URL.
 */
function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Impossible de lire le fichier image.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Normalize an HTMLImageElement onto a JPEG/PNG Data URL so every format
 * (AVIF, WebP, GIF, BMP, SVG, ICO, JXL, etc.) works cleanly in canvas & OCR.
 */
function imageToCanvasDataUrl(img: HTMLImageElement, maxEdge = 2200): string {
  const nw = img.naturalWidth || 1200;
  const nh = img.naturalHeight || 1600;
  const scale = Math.min(1, maxEdge / Math.max(nw, nh));
  const w = Math.max(1, Math.round(nw * scale));
  const h = Math.max(1, Math.round(nh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D indisponible.');
  // Paint pure white background first so transparent PNG/WebP/SVG/AVIF scans stay crisp white paper
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.92);
}

/**
 * Decode almost any image file (JPEG, JPG, PNG, APNG, WebP, AVIF, GIF, BMP, SVG, ICO, JXL,
 * plus Apple HEIC/HEIF via heic2any and TIFF/TIF via utif2) into a browser-safe JPEG data URL.
 */
export async function decodeImageFileToDataUrl(file: File, maxEdge = 2200): Promise<string> {
  // 1. Try native browser decode first (handles JPEG, PNG, WebP, AVIF, GIF, BMP, SVG, ICO, JXL, and native HEIC on Safari)
  if (!isTiffFile(file.name, file.type)) {
    try {
      const rawUrl = await readBlobAsDataUrl(file);
      const img = await loadImage(rawUrl);
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        return imageToCanvasDataUrl(img, maxEdge);
      }
    } catch {
      // Fall through to specialized decoders below
    }
  }

  // 2. Apple HEIC / HEIF fallback via heic2any
  if (isHeicFile(file.name, file.type)) {
    const mod = await import('heic2any');
    const heic2any = mod.default || mod;
    const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
    const outBlob = Array.isArray(converted) ? converted[0] : converted;
    const url = await readBlobAsDataUrl(outBlob);
    const img = await loadImage(url);
    return imageToCanvasDataUrl(img, maxEdge);
  }

  // 3. TIFF / TIF fallback via utif2
  if (isTiffFile(file.name, file.type)) {
    const UTIF = await import('utif2');
    const buffer = await file.arrayBuffer();
    const ifds = UTIF.decode(buffer);
    if (!ifds.length) throw new Error('Fichier TIFF invalide ou vide.');
    const first = ifds[0];
    UTIF.decodeImage(buffer, first);
    const rgba = UTIF.toRGBA8(first);
    const w = first.width;
    const h = first.height;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible.');
    const imgData = new ImageData(new Uint8ClampedArray(rgba), w, h);
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/jpeg', 0.92);
  }

  // 4. Final native retry in case TIFF was actually misnamed
  const fallbackUrl = await readBlobAsDataUrl(file);
  const img = await loadImage(fallbackUrl);
  return imageToCanvasDataUrl(img, maxEdge);
}

/**
 * Probe which export image formats the user's current browser canvas encoder truly supports.
 */
export function getSupportedExportFormats(): Array<{ id: ExportImageFormat; label: string; mime: string }> {
  if (typeof document === 'undefined') return EXPORT_IMAGE_FORMATS;
  const probe = document.createElement('canvas');
  probe.width = 2;
  probe.height = 2;
  return EXPORT_IMAGE_FORMATS.filter((fmt) => {
    if (fmt.id === 'jpg' || fmt.id === 'png') return true;
    try {
      const url = probe.toDataURL(fmt.mime);
      return url.startsWith(`data:${fmt.mime}`);
    } catch {
      return false;
    }
  });
}

function canvasToBlobPromise(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

/**
 * Export active scan page to gallery / download in the requested format (JPG, PNG, WebP, AVIF).
 * Automatically falls back to JPG if the browser cannot encode the requested format.
 */
export async function exportImageInFormat(
  dataUrl: string,
  title: string,
  format: ExportImageFormat = 'jpg',
  preferShare = false
): Promise<{ mode: 'shared' | 'downloaded'; actualFormat: ExportImageFormat; filename: string }> {
  const img = await loadImage(dataUrl);
  const maxEdge = 1600;
  const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const width = Math.max(1, Math.round((img.naturalWidth || 900) * scale));
  const height = Math.max(1, Math.round((img.naturalHeight || 1200) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas indisponible.');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  const requestedMime = formatToMime(format);
  let blob = await canvasToBlobPromise(canvas, requestedMime, format === 'png' ? 1 : 0.9);
  let actualFormat: ExportImageFormat = format;

  if (!blob || (blob.type && blob.type !== requestedMime)) {
    blob = await canvasToBlobPromise(canvas, 'image/jpeg', 0.92);
    actualFormat = 'jpg';
  }
  if (!blob) throw new Error('Impossible d’encoder l’image.');

  const filename = sanitizeFilename(title, actualFormat);
  const outMime = formatToMime(actualFormat);

  if (preferShare && typeof navigator !== 'undefined' && navigator.share && typeof File !== 'undefined') {
    const file = new File([blob], filename, { type: outMime });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ title, files: [file] });
      return { mode: 'shared', actualFormat, filename };
    }
  }

  triggerBlobDownload(blob, filename);
  return { mode: 'downloaded', actualFormat, filename };
}

/**
 * Export active scan page to gallery / image download (JPG convenience wrapper).
 */
export async function exportImageToGallery(
  dataUrl: string,
  title: string,
  preferShare = false
): Promise<'shared' | 'downloaded'> {
  const res = await exportImageInFormat(dataUrl, title, 'jpg', preferShare);
  return res.mode;
}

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
  applyHomography,
  clamp,
  clampOcrAngle,
  computeDeskewFitScale,
  computeHomography,
  detectBorderWedgesMask,
  estimateKeystoneQuad,
  estimateOutputDimensions,
  estimateSkewAngle,
  normalizeFlatbedPixel,
  parseInlineBoldRuns,
  resolveBlockTypography,
  resolveConsensusTextAngle,
  rotateNormalizedBox,
  sanitizeFilename,
  type InlineTextRun,
} from './scannerMath';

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
 * Run automatic paper edge detection on any image URL/dataUrl.
 */
export async function detectQuadFromImage(sourceUrl: string): Promise<DetectionResult> {
  const img = await loadImage(sourceUrl);
  const w = 160;
  const h = Math.max(90, Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * w));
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
 * Mild unsharp mask to give ink razor-sharp flatbed scanner crispness without ringing.
 */
function sharpenImageBuffer(data: Uint8ClampedArray, width: number, height: number, amount = 0.28): void {
  const copy = new Uint8ClampedArray(data);
  const rowStride = width * 4;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * rowStride + x * 4;
      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const neighbors =
          (copy[i - 4 + c] + copy[i + 4 + c] + copy[i - rowStride + c] + copy[i + rowStride + c]) * 0.25;
        const diff = center - neighbors;
        // Skip tiny sensor noise so paper stays spotless pure white
        if (Math.abs(diff) < 3) continue;
        data[i + c] = Math.round(clamp(center + diff * amount, 0, 255));
      }
    }
  }
}

/**
 * Warp a perspective quad into a rectified flatbed scan with automatic illumination
 * normalization (shadow removal, pure white paper, sharp ink).
 */
export async function renderPerspectiveScan(options: {
  sourceUrl: string;
  quad: Quad;
  look?: ScanLook;
  rotation?: number;
  maxEdge?: number;
}): Promise<{ dataUrl: string; width: number; height: number; byteSize: number }> {
  const { sourceUrl, quad, look = 'auto', rotation = 0, maxEdge = 2200 } = options;
  const isHd = maxEdge >= 1650;

  const img = await loadImage(sourceUrl);
  const srcCanvas = document.createElement('canvas');
  const srcMax = isHd ? 2400 : 1600;
  const srcScale = Math.min(1, srcMax / Math.max(img.naturalWidth, img.naturalHeight));
  const sw = Math.max(1, Math.round(img.naturalWidth * srcScale));
  const sh = Math.max(1, Math.round(img.naturalHeight * srcScale));
  srcCanvas.width = sw;
  srcCanvas.height = sh;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!sctx) throw new Error('Canvas 2D indisponible');
  sctx.drawImage(img, 0, 0, sw, sh);
  const srcData = sctx.getImageData(0, 0, sw, sh).data;

  const { width: dw, height: dh } = estimateOutputDimensions(quad, sw, sh, maxEdge);

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = dw;
  dstCanvas.height = dh;
  const dctx = dstCanvas.getContext('2d');
  if (!dctx) throw new Error('Canvas 2D indisponible');
  const dstImg = dctx.createImageData(dw, dh);
  const dstData = dstImg.data;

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

  const h = computeHomography(dstPts, srcPts);
  if (!h) {
    dctx.drawImage(srcCanvas, 0, 0, dw, dh);
    const fallbackData = dctx.getImageData(0, 0, dw, dh);
    dstData.set(fallbackData.data);
  } else {
    // Pass 1: pure bilinear perspective rectification
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const mapped = applyHomography(h, x, y);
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

        const outIdx = (y * dw + x) * 4;
        dstData[outIdx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
        dstData[outIdx + 1] =
          srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
        dstData[outIdx + 2] =
          srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
        dstData[outIdx + 3] = 255;
      }
    }
  }

  // Pass 2: fine local illumination division to flatten folds, creases & shadows cleanly
  const { bgR, bgG, bgB, cols, rows } = buildIlluminationMap(dstData, dw, dh);
  for (let y = 0; y < dh; y++) {
    const gy = clamp(((y + 0.5) / dh) * rows - 0.5, 0, rows - 1.001);
    const gy0 = Math.floor(gy);
    const fy = gy - gy0;
    for (let x = 0; x < dw; x++) {
      const gx = clamp(((x + 0.5) / dw) * cols - 0.5, 0, cols - 1.001);
      const gx0 = Math.floor(gx);
      const fx = gx - gx0;

      const i00 = gy0 * cols + gx0;
      const i10 = gy0 * cols + gx0 + 1;
      const i01 = (gy0 + 1) * cols + gx0;
      const i11 = (gy0 + 1) * cols + gx0 + 1;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const lr = bgR[i00] * w00 + bgR[i10] * w10 + bgR[i01] * w01 + bgR[i11] * w11;
      const lg = bgG[i00] * w00 + bgG[i10] * w10 + bgG[i01] * w01 + bgG[i11] * w11;
      const lb = bgB[i00] * w00 + bgB[i10] * w10 + bgB[i01] * w01 + bgB[i11] * w11;

      const outIdx = (y * dw + x) * 4;
      const [er, eg, eb] = normalizeFlatbedPixel(
        dstData[outIdx],
        dstData[outIdx + 1],
        dstData[outIdx + 2],
        lr,
        lg,
        lb,
        look
      );
      if (isHd) {
        // Extra crisp ink micro-contrast in HD mode: deepen faint printed letters without dirtying pure white paper
        const lum = 0.299 * er + 0.587 * eg + 0.114 * eb;
        if (lum < 210) {
          const factor = 0.72 + (lum / 210) * 0.28;
          dstData[outIdx] = Math.round(clamp(er * factor, 0, 255));
          dstData[outIdx + 1] = Math.round(clamp(eg * factor, 0, 255));
          dstData[outIdx + 2] = Math.round(clamp(eb * factor, 0, 255));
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
      // Soft blend along the 1px seam edge so transition into spotless white is invisible
      dstData[i] = Math.round(dstData[i] * 0.25 + 255 * 0.75);
      dstData[i + 1] = Math.round(dstData[i + 1] * 0.25 + 255 * 0.75);
      dstData[i + 2] = Math.round(dstData[i + 2] * 0.25 + 255 * 0.75);
    }
  }

  // Pass 3: crisp flatbed sharpening (noticeably sharper dual-strength pass in HD mode)
  if (isHd) {
    sharpenImageBuffer(dstData, dw, dh, look === 'bw' ? 0.52 : 0.62);
  } else {
    sharpenImageBuffer(dstData, dw, dh, look === 'bw' ? 0.18 : 0.24);
  }
  dctx.putImageData(dstImg, 0, 0);

  // Automatic keystone homography rectification + two-pass micro-deskew so off-axis forms sit razor flat (0.0 deg)
  let straightCanvas = dstCanvas;
  let workingPixels: Uint8ClampedArray = dstData;
  const applyKeystoneWarp = (source: HTMLCanvasElement, kQuad: Quad): HTMLCanvasElement => {
    const kCanvas = document.createElement('canvas');
    const kw = source.width;
    const kh = source.height;
    kCanvas.width = kw;
    kCanvas.height = kh;
    const kctx = kCanvas.getContext('2d', { willReadFrequently: true });
    const srcCtx = source.getContext('2d', { willReadFrequently: true });
    if (!kctx || !srcCtx) return source;
    const sImg = srcCtx.getImageData(0, 0, kw, kh).data;
    const outImg = kctx.createImageData(kw, kh);
    const outData = outImg.data;
    const dstRect: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
      { x: 0, y: 0 },
      { x: kw - 1, y: 0 },
      { x: kw - 1, y: kh - 1 },
      { x: 0, y: kh - 1 },
    ];
    const srcTrap: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
      { x: kQuad[0].x * (kw - 1), y: kQuad[0].y * (kh - 1) },
      { x: kQuad[1].x * (kw - 1), y: kQuad[1].y * (kh - 1) },
      { x: kQuad[2].x * (kw - 1), y: kQuad[2].y * (kh - 1) },
      { x: kQuad[3].x * (kw - 1), y: kQuad[3].y * (kh - 1) },
    ];
    const khom = computeHomography(dstRect, srcTrap);
    if (!khom) return source;

    for (let y = 0; y < kh; y++) {
      for (let x = 0; x < kw; x++) {
        const mapped = applyHomography(khom, x, y);
        const outIdx = (y * kw + x) * 4;
        if (mapped.x < 0 || mapped.x >= kw - 1 || mapped.y < 0 || mapped.y >= kh - 1) {
          outData[outIdx] = 255;
          outData[outIdx + 1] = 255;
          outData[outIdx + 2] = 255;
          outData[outIdx + 3] = 255;
          continue;
        }
        const x0 = Math.floor(mapped.x);
        const y0 = Math.floor(mapped.y);
        const dx = mapped.x - x0;
        const dy = mapped.y - y0;
        const i00 = (y0 * kw + x0) * 4;
        const i10 = (y0 * kw + x0 + 1) * 4;
        const i01 = ((y0 + 1) * kw + x0) * 4;
        const i11 = ((y0 + 1) * kw + x0 + 1) * 4;
        const w00 = (1 - dx) * (1 - dy);
        const w10 = dx * (1 - dy);
        const w01 = (1 - dx) * dy;
        const w11 = dx * dy;
        outData[outIdx] = sImg[i00] * w00 + sImg[i10] * w10 + sImg[i01] * w01 + sImg[i11] * w11;
        outData[outIdx + 1] =
          sImg[i00 + 1] * w00 + sImg[i10 + 1] * w10 + sImg[i01 + 1] * w01 + sImg[i11 + 1] * w11;
        outData[outIdx + 2] =
          sImg[i00 + 2] * w00 + sImg[i10 + 2] * w10 + sImg[i01 + 2] * w01 + sImg[i11 + 2] * w11;
        outData[outIdx + 3] = 255;
      }
    }
    kctx.putImageData(outImg, 0, 0);
    return kCanvas;
  };

  // Step 1: Correct vertical keystone fan (e.g. top -0.7°, bottom +2.0° from off-axis camera tilt)
  const keystone = estimateKeystoneQuad(workingPixels, dw, dh);
  if (keystone) {
    straightCanvas = applyKeystoneWarp(straightCanvas, keystone.quad);
    const kctx = straightCanvas.getContext('2d', { willReadFrequently: true });
    if (kctx) {
      workingPixels = kctx.getImageData(0, 0, straightCanvas.width, straightCanvas.height).data;
    }
  }

  const applyDeskewRotation = (source: HTMLCanvasElement, angleDeg: number): HTMLCanvasElement => {
    const sCanvas = document.createElement('canvas');
    sCanvas.width = source.width;
    sCanvas.height = source.height;
    const sctx = sCanvas.getContext('2d', { willReadFrequently: true });
    if (!sctx) return source;
    const fitScale = computeDeskewFitScale(source.width, source.height, angleDeg);
    sctx.fillStyle = '#FFFFFF';
    sctx.fillRect(0, 0, source.width, source.height);
    sctx.translate(source.width / 2, source.height / 2);
    sctx.rotate((-angleDeg * Math.PI) / 180);
    sctx.scale(fitScale, fitScale);
    sctx.drawImage(source, -source.width / 2, -source.height / 2);
    return sCanvas;
  };

  // Step 2: Two-pass uniform micro-deskew lock
  const skewDeg = estimateSkewAngle(workingPixels, straightCanvas.width, straightCanvas.height);
  if (Math.abs(skewDeg) >= 0.22) {
    straightCanvas = applyDeskewRotation(straightCanvas, skewDeg);
    if (Math.abs(skewDeg) >= 0.4) {
      const checkCtx = straightCanvas.getContext('2d', { willReadFrequently: true });
      if (checkCtx) {
        const checkPixels = checkCtx.getImageData(0, 0, straightCanvas.width, straightCanvas.height).data;
        const residual = estimateSkewAngle(checkPixels, straightCanvas.width, straightCanvas.height);
        if (Math.abs(residual) >= 0.22 && Math.abs(residual) <= 5.0) {
          straightCanvas = applyDeskewRotation(straightCanvas, residual);
        }
      }
    }
  }

  // Apply rotation
  let finalCanvas = straightCanvas;
  const normRot = ((rotation % 360) + 360) % 360;
  if (normRot !== 0) {
    const rCanvas = document.createElement('canvas');
    const swapped = normRot === 90 || normRot === 270;
    rCanvas.width = swapped ? dh : dw;
    rCanvas.height = swapped ? dw : dh;
    const rctx = rCanvas.getContext('2d');
    if (rctx) {
      rctx.translate(rCanvas.width / 2, rCanvas.height / 2);
      rctx.rotate((normRot * Math.PI) / 180);
      rctx.drawImage(straightCanvas, -dw / 2, -dh / 2);
      finalCanvas = rCanvas;
    }
  }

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

  ctx.fillStyle = `rgba(${r},${g},${b},0.65)`;
  traceRoundRect(x - 2, y - 2, w + 4, h + 4, radius + 1.5);
  ctx.fill();

  ctx.fillStyle = `rgb(${r},${g},${b})`;
  traceRoundRect(x, y, w, h, radius);
  ctx.fill();
  ctx.restore();
}

/**
 * Expand a rotated/axis-aligned OCR box slightly in Y/X to swallow any leftover ink
 * strokes clipped by imprecise LLM coordinates, while stopping at clean white gaps
 * and protecting long horizontal form divider lines.
 */
function expandEraseBoundsToInk(
  srcPixels: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  neighborTopLimit: number,
  neighborBotLimit: number,
  bgLuma: number
): { x0: number; y0: number; x1: number; y1: number } {
  const inkThresh = Math.max(130, bgLuma - 48);

  const isInk = (px: number, py: number) => {
    if (px < 0 || px >= w || py < 0 || py >= h) return false;
    const i = (py * w + px) * 4;
    return 0.299 * srcPixels[i] + 0.587 * srcPixels[i + 1] + 0.114 * srcPixels[i + 2] < inkThresh;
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

  const colHasInk = (px: number, ty: number, by: number) => {
    let dark = 0;
    for (let py = Math.max(0, Math.floor(ty)); py < Math.min(h, Math.ceil(by)); py++) {
      if (isInk(px, py)) {
        dark++;
        if (dark >= 2) return true;
      }
    }
    return false;
  };

  const boxH = Math.max(8, y1 - y0);
  const boxW = Math.max(12, x1 - x0);
  const maxGrowY = Math.min(Math.round(boxH * 0.42), 20);
  const maxGrowX = Math.min(Math.round(boxW * 0.12), 46);

  let ey0 = Math.max(0, Math.floor(y0));
  let ey1 = Math.min(h - 1, Math.ceil(y1));
  let ex0 = Math.max(0, Math.floor(x0));
  let ex1 = Math.min(w - 1, Math.ceil(x1));

  // Expand top/bottom stopping at clean white gaps OR solid horizontal table divider lines
  const minY = Math.max(0, Math.floor(Math.max(y0 - maxGrowY, neighborTopLimit)));
  let gap = 0;
  for (let py = ey0 - 1; py >= minY; py--) {
    const ratio = rowInkRatio(py, ex0, ex1);
    if (ratio > 0.6) break; // horizontal divider rule — protect it!
    if (ratio > 0.01) {
      ey0 = py;
      gap = 0;
    } else {
      gap++;
      if (gap >= 3) break;
    }
  }

  const maxY = Math.min(h - 1, Math.ceil(Math.min(y1 + maxGrowY, neighborBotLimit)));
  gap = 0;
  for (let py = ey1 + 1; py <= maxY; py++) {
    const ratio = rowInkRatio(py, ex0, ex1);
    if (ratio > 0.6) break;
    if (ratio > 0.01) {
      ey1 = py;
      gap = 0;
    } else {
      gap++;
      if (gap >= 3) break;
    }
  }

  // Expand left/right slightly to capture clipped opening/closing characters
  const minX = Math.max(0, Math.floor(x0 - maxGrowX));
  gap = 0;
  for (let px = ex0 - 1; px >= minX; px--) {
    if (colHasInk(px, ey0, ey1)) {
      ex0 = px;
      gap = 0;
    } else {
      gap++;
      if (gap >= 5) break;
    }
  }

  const maxX = Math.min(w - 1, Math.ceil(x1 + maxGrowX));
  gap = 0;
  for (let px = ex1 + 1; px <= maxX; px++) {
    if (colHasInk(px, ey0, ey1)) {
      ex1 = px;
      gap = 0;
    } else {
      gap++;
      if (gap >= 5) break;
    }
  }

  return { x0: ex0, y0: ey0, x1: ex1, y1: ey1 };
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
      bgR: colors.bgLuma > 224 ? 255 : colors.bgR,
      bgG: colors.bgLuma > 224 ? 255 : colors.bgG,
      bgB: colors.bgLuma > 224 ? 255 : colors.bgB,
      bgLuma: colors.bgLuma,
      fg: trans.textColor || colors.fg,
      block: trans,
    });
  }

  // Build full vertical collision map from ALL original blocks (including unchanged/skipped lines!)
  // so erasing a translated line NEVER clips an adjacent unchanged line like a street address.
  const allBlockRects = originalBlocks
    .map((orig, i) => {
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
        origIdx: i,
        x0: centerMapped.x - bw / 2,
        y0: centerMapped.y - bh / 2,
        x1: centerMapped.x + bw / 2,
        y1: centerMapped.y + bh / 2,
        cy: centerMapped.y,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  // Sort top-to-bottom so neighbor vertical clearance prevents erasing adjacent lines
  const ordered = [...rawItems].sort((a, b) => a.cy - b.cy);

  // Pass 1: expand each erase patch to capture 100% of clipped/skewed ink glyphs without invading neighbors
  const eraseRects = ordered.map((item) => {
    let topLimit = 0;
    let botLimit = h - 1;
    for (const other of allBlockRects) {
      // Skip self (same center & bounds)
      if (
        Math.abs(other.cy - item.cy) < 2 &&
        Math.abs(other.x0 - item.x0) < 4 &&
        Math.abs(other.x1 - item.x1) < 4
      ) {
        continue;
      }
      const xOverlap = Math.min(item.x1, other.x1) - Math.max(item.x0, other.x0);
      if (xOverlap <= 8) continue;
      if (other.cy < item.cy) {
        const safeMid = other.y1 <= item.y0 ? (other.y1 + item.y0) / 2 : other.y1;
        topLimit = Math.max(topLimit, safeMid + 1);
      } else {
        const safeMid = item.y1 <= other.y0 ? (item.y1 + other.y0) / 2 : other.y0;
        botLimit = Math.min(botLimit, safeMid - 1);
      }
    }
    // Keep a valid interval even for tightly packed lines
    const clampedTopLimit = Math.min(topLimit, item.y0);
    const clampedBotLimit = Math.max(botLimit, item.y1);

    if (Math.abs(item.angleRad) < 0.08) {
      // Axis-aligned ink expansion catches slightly clipped letters cleanly while protecting divider lines & neighbors
      const exp = expandEraseBoundsToInk(
        srcPixels,
        w,
        h,
        item.x0,
        item.y0,
        item.x1,
        item.y1,
        clampedTopLimit,
        clampedBotLimit,
        item.bgLuma
      );
      const safeY0 = Math.max(clampedTopLimit, exp.y0);
      const safeY1 = Math.min(clampedBotLimit, exp.y1);
      return {
        item,
        cx: (exp.x0 + exp.x1) / 2,
        cy: (safeY0 + safeY1) / 2,
        bw: exp.x1 - exp.x0,
        bh: Math.max(item.bh * 0.85, safeY1 - safeY0),
        padY: Math.max(0, Math.min(2, (safeY0 - clampedTopLimit) * 0.5, (clampedBotLimit - safeY1) * 0.5)),
      };
    }

    // For genuinely angled stamps/lines, add generous oriented clearance so no ghost glyphs peek out
    return {
      item,
      cx: item.cx,
      cy: item.cy,
      bw: item.bw + 12,
      bh: item.bh + 6,
      padY: 1,
    };
  });

  for (const r of eraseRects) {
    ctx.save();
    ctx.translate(r.cx, r.cy);
    ctx.rotate(r.item.angleRad);
    fillFeatheredRect(
      ctx,
      -r.bw / 2 - 4,
      -r.bh / 2 - r.padY,
      r.bw + 8,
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
    const text = item.block.text.trim();
    const inkMetrics = measureBoxInkMetrics(item.x0, item.y0, item.bw, item.bh, item.bgLuma);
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
          // Trim trailing whitespace on finished line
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
      return wrapped.length > 0 ? wrapped : [[{ text, bold: blockDefaultBold }]];
    };

    const isNarrowBox = r.bh / Math.max(1, r.bw) > 0.25 || text.length > 68;
    const x1 = item.x0;
    const x2 = item.x1;
    let safeTop = item.y0;
    for (const prev of placedSlots) {
      const xOverlap = Math.min(x2, prev.x2) - Math.max(x1, prev.x1);
      if (xOverlap > Math.min(item.bw, prev.x2 - prev.x1) * 0.22 && safeTop < prev.y2 + 2 && item.cy > prev.y1) {
        safeTop = prev.y2 + 2;
      }
    }
    const maxAvailH = Math.max(10, Math.min(item.bh, item.y1 - safeTop));
    const drawCy = safeTop + maxAvailH / 2 + inkMetrics.inkBaselineOffset;

    // Calibrate target fontSize directly against measured printed cap-height (tighter visual match!)
    const targetFromInk = isNarrowBox
      ? maxAvailH * 0.64
      : Math.min(maxAvailH * 0.86, inkMetrics.capHeightPx * 1.04);
    const maxFont = Math.max(9, Math.min(34, Math.round(targetFromInk * 2) / 2));
    const minFont = Math.max(7.5, Math.round(Math.min(9.5, maxAvailH * 0.36)));

    let fontSize = maxFont;
    let richLines: InlineTextRun[][] = [richRuns];

    if (isNarrowBox) {
      while (fontSize >= minFont) {
        richLines = wrapRichRuns(fontSize, item.bw * 0.99);
        const lh = fontSize * 1.14;
        if (richLines.length * lh <= maxAvailH * 1.1 || fontSize === minFont) break;
        fontSize -= 0.5;
      }
    } else {
      while (fontSize >= minFont) {
        if (measureRichLineWidth(fontSize, richRuns) <= item.bw * 0.99 || fontSize === minFont) break;
        fontSize -= 0.5;
      }
      richLines = [richRuns];
    }

    const lineHeight = fontSize * 1.14;
    const totalH = richLines.length * lineHeight;
    placedSlots.push({
      x1,
      x2,
      y1: drawCy - totalH / 2,
      y2: drawCy + totalH / 2,
    });

    ctx.save();
    ctx.translate(item.cx, drawCy);
    ctx.rotate(item.angleRad);
    ctx.fillStyle = item.fg;
    ctx.strokeStyle = item.fg;
    const align = item.block.align || 'left';
    const anchorX = align === 'center' ? 0 : align === 'right' ? item.bw / 2 : -item.bw / 2;

    let cursorY = -totalH / 2 + lineHeight / 2;
    for (const lineRuns of richLines) {
      const drawMaxW = item.bw * 0.99;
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
  maxEdge = 1400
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
  const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
  const base64 = dataUrl.split(',')[1] || '';
  return { dataUrl, base64, width, height };
}

/**
 * Generate a genuinely SEARCHABLE A4 PDF with an invisible OCR text layer
 * overlaid precisely on each scanned page image.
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
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = 210;
  const pageH = 297;
  const margin = 8;

  if (doc.pages.length > 0) {
    for (let i = 0; i < doc.pages.length; i++) {
      if (i > 0) pdf.addPage();
      const page = doc.pages[i];
      const showTranslated = Boolean(useTranslated && page.translatedDataUrl);
      const imageUrl = showTranslated
        ? page.translatedDataUrl!
        : page.processedDataUrl || page.rawDataUrl;
      const imgInfo = await toJpegDataUrl(imageUrl, maxEdge);

      const maxW = pageW - margin * 2;
      const maxH = pageH - margin * 2;
      const ratio = imgInfo.width / imgInfo.height;
      let drawW = maxW;
      let drawH = drawW / ratio;
      if (drawH > maxH) {
        drawH = maxH;
        drawW = drawH * ratio;
      }
      const ox = (pageW - drawW) / 2;
      const oy = (pageH - drawH) / 2;

      pdf.addImage(imgInfo.dataUrl, 'JPEG', ox, oy, drawW, drawH, undefined, 'FAST');

      // Embed invisible selectable text layer positioned over exact OCR boxes
      const blocks = showTranslated && page.translatedBlocks?.length ? page.translatedBlocks : page.ocrBlocks;
      if (blocks && blocks.length > 0) {
        pdf.setFont('helvetica', 'normal');
        for (const block of blocks) {
          const text = block.text?.trim();
          if (!text || !block.box) continue;
          const [ymin, xmin, ymax, xmax] = block.box;
          const bx = ox + (clamp(xmin, 0, 1000) / 1000) * drawW;
          const by = oy + (clamp(ymin, 0, 1000) / 1000) * drawH;
          const bw = Math.max(4, ((clamp(xmax, 0, 1000) - clamp(xmin, 0, 1000)) / 1000) * drawW);
          const bh = Math.max(2.5, ((clamp(ymax, 0, 1000) - clamp(ymin, 0, 1000)) / 1000) * drawH);
          let fontPt = clamp(bh * 2.05, 5, 22);
          pdf.setFontSize(fontPt);
          const measuredW = pdf.getTextWidth(text);
          if (measuredW > bw * 1.02 && measuredW > 0) {
            fontPt = clamp(fontPt * (bw / measuredW), 4.5, 22);
            pdf.setFontSize(fontPt);
          }
          const rawAngle = clampOcrAngle(block.angleDeg ?? 0);
          const angleDeg = Math.abs(rawAngle) >= 2.2 ? rawAngle : 0;
          // jsPDF renderingMode 'invisible' embeds real selectable & searchable text without altering the scan image
          pdf.text(text, bx, by + bh * 0.8, {
            renderingMode: 'invisible',
            angle: angleDeg !== 0 ? -angleDeg : undefined,
          });
        }
      } else if (i === 0 && doc.ocrText.trim()) {
        // Fallback invisible full text when coordinates weren't available
        pdf.setFontSize(9);
        const lines = pdf.splitTextToSize(doc.ocrText.slice(0, 4500), drawW);
        pdf.text(lines, ox + 2, oy + 6, { renderingMode: 'invisible' });
      }
    }
  } else {
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(18);
    pdf.text(doc.title, 18, 24);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(11);
    const body = doc.summary || doc.ocrText || 'Document FolioScan';
    const lines = pdf.splitTextToSize(body, 174);
    pdf.text(lines, 18, 38);
  }

  const suffix = useTranslated ? 'traduit' : 'scan';
  const filename = sanitizeFilename(`${doc.title}-${suffix}`, 'pdf');
  const blob = pdf.output('blob');
  const dataUri = pdf.output('datauristring');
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

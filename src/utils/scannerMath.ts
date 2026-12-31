import type { Point2D, Quad, ScanLook } from '../types';

/**
 * Clamp a numeric value to [min, max].
 */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Order 4 arbitrary 2D points into canonical [topLeft, topRight, bottomRight, bottomLeft].
 */
export function orderQuadPoints(points: Point2D[]): Quad {
  if (points.length !== 4) {
    return [
      { x: 0.08, y: 0.08 },
      { x: 0.92, y: 0.08 },
      { x: 0.92, y: 0.92 },
      { x: 0.08, y: 0.92 },
    ];
  }
  const bySum = [...points].sort((a, b) => a.x + a.y - (b.x + b.y));
  const tl = bySum[0];
  const br = bySum[3];
  const byDiff = [...points].sort((a, b) => a.x - a.y - (b.x - b.y));
  const bl = byDiff[0];
  const tr = byDiff[3];
  return [tl, tr, br, bl];
}

/**
 * Compute target pixel dimensions for a perspective-corrected document crop.
 */
export function estimateOutputDimensions(
  quad: Quad,
  sourceWidth: number,
  sourceHeight: number,
  maxEdge = 1400
): { width: number; height: number } {
  const [tl, tr, br, bl] = quad.map((p) => ({
    x: p.x * sourceWidth,
    y: p.y * sourceHeight,
  }));
  const dist = (a: Point2D, b: Point2D) => Math.hypot(b.x - a.x, b.y - a.y);
  const topW = dist(tl, tr);
  const bottomW = dist(bl, br);
  const leftH = dist(tl, bl);
  const rightH = dist(tr, br);

  let width = Math.max(topW, bottomW, 320);
  let height = Math.max(leftH, rightH, 320);

  const longest = Math.max(width, height);
  if (longest > maxEdge) {
    const scale = maxEdge / longest;
    width *= scale;
    height *= scale;
  }

  return {
    width: Math.max(120, Math.round(width)),
    height: Math.max(120, Math.round(height)),
  };
}

/**
 * Solve an 8x8 linear system using Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(matrix: number[][], rhs: number[]): number[] | null {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivotRow][col])) {
        pivotRow = row;
      }
    }
    if (Math.abs(a[pivotRow][col]) < 1e-10) {
      return null;
    }
    if (pivotRow !== col) {
      [a[col], a[pivotRow]] = [a[pivotRow], a[col]];
    }
    const pivot = a[col][col];
    for (let j = col; j <= n; j++) {
      a[col][j] /= pivot;
    }
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      for (let j = col; j <= n; j++) {
        a[row][j] -= factor * a[col][j];
      }
    }
  }
  return a.map((row) => row[n]);
}

/**
 * Compute 3x3 homography mapping destination rectangle points -> source quad points.
 */
export function computeHomography(
  dstPts: [Point2D, Point2D, Point2D, Point2D],
  srcPts: [Point2D, Point2D, Point2D, Point2D]
): number[] | null {
  const matrix: number[][] = [];
  const rhs: number[] = [];
  for (let i = 0; i < 4; i++) {
    const x = dstPts[i].x;
    const y = dstPts[i].y;
    const u = srcPts[i].x;
    const v = srcPts[i].y;
    matrix.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    rhs.push(u);
    matrix.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    rhs.push(v);
  }
  const solved = solveLinearSystem(matrix, rhs);
  if (!solved) return null;
  return [...solved, 1];
}

/**
 * Apply a flat 3x3 homography to a 2D point.
 */
export function applyHomography(h: number[], x: number, y: number): Point2D {
  const denom = h[6] * x + h[7] * y + h[8];
  if (Math.abs(denom) < 1e-10) {
    return { x: 0, y: 0 };
  }
  return {
    x: (h[0] * x + h[1] * y + h[2]) / denom,
    y: (h[3] * x + h[4] * y + h[5]) / denom,
  };
}

/**
 * Compose two flat 3x3 homographies: result(p) = a(b(p)).
 */
export function multiplyHomographies3x3(a: number[], b: number[]): number[] {
  const out = new Array<number>(9);
  for (let r = 0; r < 3; r++) {
    const r3 = r * 3;
    for (let c = 0; c < 3; c++) {
      out[r3 + c] =
        a[r3] * b[c] +
        a[r3 + 1] * b[3 + c] +
        a[r3 + 2] * b[6 + c];
    }
  }
  const scale = out[8];
  if (Math.abs(scale) > 1e-10 && scale !== 1) {
    for (let i = 0; i < 9; i++) {
      out[i] /= scale;
    }
  }
  return out;
}

/**
 * Build an inverse 3x3 homography mapping output deskewed/fit-scaled coordinates (x, y)
 * back into pre-deskew coordinates (u, v) centered on (width/2, height/2).
 * Positive deskewDegCW indicates the document rotated CCW by -deskewDegCW forward,
 * so the inverse samples source by +deskewDegCW / fitScale.
 */
export function buildCenterRotationInverseHomography(
  width: number,
  height: number,
  deskewDegCW: number,
  fitScale = 1
): number[] {
  const safeScale = Math.max(0.1, fitScale);
  const rad = (deskewDegCW * Math.PI) / 180;
  const c = Math.cos(rad) / safeScale;
  const s = Math.sin(rad) / safeScale;
  const cx = width * 0.5;
  const cy = height * 0.5;
  return [
    c,
    -s,
    cx - cx * c + cy * s,
    s,
    c,
    cy - cx * s - cy * c,
    0,
    0,
    1,
  ];
}

function catmullRomWeight(t: number): number {
  const a = Math.abs(t);
  if (a <= 1) return (1.5 * a - 2.5) * a * a + 1;
  if (a < 2) return ((-0.5 * a + 2.5) * a - 4) * a + 2;
  return 0;
}

/**
 * High-precision Catmull-Rom 4x4 bicubic sampler for text & fine stroke preservation.
 * Clamps overshoot to the local 2x2 neighborhood min/max so fine ink gains crispness
 * with zero white/dark ringing halos.
 */
export function sampleBicubicPixel(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number
): [number, number, number] {
  const cx = clamp(x, 0, Math.max(0, width - 1));
  const cy = clamp(y, 0, Math.max(0, height - 1));
  const ix = Math.floor(cx);
  const iy = Math.floor(cy);
  const fx = cx - ix;
  const fy = cy - iy;

  const wx0 = catmullRomWeight(-1 - fx);
  const wx1 = catmullRomWeight(-fx);
  const wx2 = catmullRomWeight(1 - fx);
  const wx3 = catmullRomWeight(2 - fx);
  const wy0 = catmullRomWeight(-1 - fy);
  const wy1 = catmullRomWeight(-fy);
  const wy2 = catmullRomWeight(1 - fy);
  const wy3 = catmullRomWeight(2 - fy);

  const wxs = [wx0, wx1, wx2, wx3];
  const wys = [wy0, wy1, wy2, wy3];

  let sr = 0;
  let sg = 0;
  let sb = 0;
  let minR = 255;
  let minG = 255;
  let minB = 255;
  let maxR = 0;
  let maxG = 0;
  let maxB = 0;

  for (let j = 0; j < 4; j++) {
    const sy = Math.max(0, Math.min(height - 1, iy + j - 1));
    const wy = wys[j];
    const rowOff = sy * width;
    for (let i = 0; i < 4; i++) {
      const sx = Math.max(0, Math.min(width - 1, ix + i - 1));
      const idx = (rowOff + sx) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const w = wxs[i] * wy;
      sr += r * w;
      sg += g * w;
      sb += b * w;

      if ((j === 1 || j === 2) && (i === 1 || i === 2)) {
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;
      }
    }
  }

  return [
    Math.round(clamp(sr, minR, maxR)),
    Math.round(clamp(sg, minG, maxG)),
    Math.round(clamp(sb, minB, maxB)),
  ];
}

/**
 * Edge-aware dual-scale unsharp mask tuned for scanned printed text:
 * - Zero amplification inside flat low-variance paper backgrounds (paper stays #FFFFFF).
 * - Clamped overshoot (±46) around text & fine lines for crisp serif/sans legibility without halos.
 */
export function applyEdgeAwareTextCrispen(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  strength = 0.72
): void {
  if (width < 4 || height < 4 || strength <= 0) return;
  const copy = new Uint8ClampedArray(data);
  const rowStride = width * 4;

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * rowStride;
    for (let x = 1; x < width - 1; x++) {
      const i = rowOff + x * 4;

      // Skip spotless pure white paper pixels surrounded by pure white quickly
      if (copy[i] >= 253 && copy[i + 1] >= 253 && copy[i + 2] >= 253) {
        const lAvg =
          copy[i - 4] +
          copy[i + 4] +
          copy[i - rowStride] +
          copy[i + rowStride];
        if (lAvg >= 1004) continue;
      }

      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const up = copy[i - rowStride + c];
        const down = copy[i + rowStride + c];
        const left = copy[i - 4 + c];
        const right = copy[i + 4 + c];
        const ul = copy[i - rowStride - 4 + c];
        const ur = copy[i - rowStride + 4 + c];
        const dl = copy[i + rowStride - 4 + c];
        const dr = copy[i + rowStride + 4 + c];

        // 3x3 Gaussian-weighted neighborhood blur (sum weights = 16)
        const blur = (center * 4 + (up + down + left + right) * 2 + ul + ur + dl + dr) / 16;
        const diff = center - blur;

        // Protect smooth paper texture from micro sensor grain
        const localMin = Math.min(center, up, down, left, right);
        const localMax = Math.max(center, up, down, left, right);
        const contrast = localMax - localMin;
        if (contrast < 8 || Math.abs(diff) < 2.2) continue;

        // Adaptive gain scales gently with edge strength, overshoot-capped
        const gain = strength * clamp(contrast / 28, 0.35, 1.35);
        const delta = clamp(diff * gain, -46, 46);
        data[i + c] = Math.round(clamp(center + delta, 0, 255));
      }
    }
  }
}

/**
 * Dual-scale near-vector scan sharpener tuned for photographed text, logos, tables & signatures:
 * - Combines fine (3x3) + medium (5x5) edge-aware deblur to tighten 2-4px smartphone optical defocus.
 * - Gently steepens real stroke edges (high local contrast) without stair-stepping or ringing halos.
 * - Leaves flat pure-white paper completely untouched (#FFFFFF) and smooth colored fills intact.
 * - In 'bw' mode, also cleans isolated 1px dark sensor specks surrounded by pure white paper.
 */
export function applyVectorCrispScanFilter(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: { mode?: ScanLook; strength?: number } = {}
): void {
  const mode = options.mode ?? 'auto';
  const strength = options.strength ?? (mode === 'bw' ? 0.92 : 0.86);
  if (width < 6 || height < 6 || strength <= 0) return;

  const isBw = mode === 'bw';
  const rowStride = width * 4;
  const src = new Uint8ClampedArray(data);

  // Precompute a fast luminance buffer for contrast/halo gating & medium 5x5 blur
  const total = width * height;
  const luma = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    luma[p] = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
  }

  // Separable 5-tap blur on luminance (radius 2px, weights [1, 4, 6, 4, 1] / 16) for defocus halo estimation
  const tmpBlur = new Float32Array(total);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const xm2 = x >= 2 ? x - 2 : 0;
      const xm1 = x >= 1 ? x - 1 : 0;
      const xp1 = x + 1 < width ? x + 1 : width - 1;
      const xp2 = x + 2 < width ? x + 2 : width - 1;
      tmpBlur[row + x] =
        (luma[row + xm2] + luma[row + xm1] * 4 + luma[row + x] * 6 + luma[row + xp1] * 4 + luma[row + xp2]) * 0.0625;
    }
  }
  const medBlur = new Float32Array(total);
  for (let y = 0; y < height; y++) {
    const ym2 = (y >= 2 ? y - 2 : 0) * width;
    const ym1 = (y >= 1 ? y - 1 : 0) * width;
    const y0 = y * width;
    const yp1 = (y + 1 < height ? y + 1 : height - 1) * width;
    const yp2 = (y + 2 < height ? y + 2 : height - 1) * width;
    for (let x = 0; x < width; x++) {
      medBlur[y0 + x] =
        (tmpBlur[ym2 + x] + tmpBlur[ym1 + x] * 4 + tmpBlur[y0 + x] * 6 + tmpBlur[yp1 + x] * 4 + tmpBlur[yp2 + x]) * 0.0625;
    }
  }

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * rowStride;
    const rowP = y * width;
    for (let x = 1; x < width - 1; x++) {
      const p = rowP + x;
      const i = rowOff + x * 4;
      const lC = luma[p];

      // Fast skip for pure spotless paper regions
      const lU = luma[p - width];
      const lD = luma[p + width];
      const lL = luma[p - 1];
      const lR = luma[p + 1];
      const lUL = luma[p - width - 1];
      const lUR = luma[p - width + 1];
      const lDL = luma[p + width - 1];
      const lDR = luma[p + width + 1];

      const localMin = Math.min(lC, lU, lD, lL, lR, lUL, lUR, lDL, lDR);
      const localMax = Math.max(lC, lU, lD, lL, lR, lUL, lUR, lDL, lDR);
      const contrast = localMax - localMin;

      // Protect smooth paper texture and flat uniform colored areas from grain
      if (contrast < 9 || (lC >= 252 && localMin >= 248)) continue;

      // Dual-scale unsharp residual on luminance (fine 3x3 + medium 5x5)
      const fineBlur = (lC * 4 + (lU + lD + lL + lR) * 2 + lUL + lUR + lDL + lDR) * 0.0625;
      const fineDiff = lC - fineBlur;
      const medDiff = lC - medBlur[p];
      const dualDiff = fineDiff * 0.62 + medDiff * 0.38;

      if (Math.abs(dualDiff) < 1.5 && contrast < 20) continue;

      // Scale sharpening smoothly with edge strength, stronger on blurred text strokes
      const edgeGate = clamp((contrast - 8) / 36, 0.25, 1.4);
      let lDelta = clamp(dualDiff * strength * edgeGate, -62, 62);

      // Gentle near-vector stroke steepening strictly around high-contrast ink/shape edges:
      // pushes dark edge pixels deeper toward crisp ink core and bright fringe pixels cleaner toward paper.
      if (contrast >= 22) {
        const edgeMid = (localMin + localMax) * 0.5;
        const normPos = (lC - edgeMid) / Math.max(12, contrast * 0.5);
        const steepAmt = (isBw ? 0.36 : 0.24) * strength * clamp((contrast - 20) / 80, 0.2, 1);
        lDelta += clamp(normPos * steepAmt * contrast * 0.38, -28, 28);
      }

      const targetLuma = clamp(lC + lDelta, 0, 255);
      // Clean faint white-adjacent halo right next to razor-sharp dark ink strokes
      const snappedLuma =
        localMin < 150 && targetLuma > 236 && contrast > 55
          ? 255
          : localMax > 190 && targetLuma < 24 && contrast > 80
          ? 8
          : targetLuma;

      const deltaApplied = snappedLuma - lC;
      if (isBw) {
        const v = Math.round(snappedLuma);
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
      } else {
        // Apply luminance-preserving edge shift across RGB so colored stamps, logos & highlights stay vibrant
        data[i] = Math.round(clamp(src[i] + deltaApplied, 0, 255));
        data[i + 1] = Math.round(clamp(src[i + 1] + deltaApplied, 0, 255));
        data[i + 2] = Math.round(clamp(src[i + 2] + deltaApplied, 0, 255));
      }
    }
  }

  // Remove isolated 1px dark sensor specks in B&W scans without touching thin letters or dots on 'i'
  if (isBw) {
    const cleanCopy = new Uint8ClampedArray(data);
    for (let y = 1; y < height - 1; y++) {
      const rowOff = y * rowStride;
      for (let x = 1; x < width - 1; x++) {
        const i = rowOff + x * 4;
        if (cleanCopy[i] >= 220) continue;
        // Count how many of the 8 neighbors are dark (< 232)
        let darkNeighbors = 0;
        if (cleanCopy[i - rowStride - 4] < 232) darkNeighbors++;
        if (cleanCopy[i - rowStride] < 232) darkNeighbors++;
        if (cleanCopy[i - rowStride + 4] < 232) darkNeighbors++;
        if (cleanCopy[i - 4] < 232) darkNeighbors++;
        if (cleanCopy[i + 4] < 232) darkNeighbors++;
        if (cleanCopy[i + rowStride - 4] < 232) darkNeighbors++;
        if (cleanCopy[i + rowStride] < 232) darkNeighbors++;
        if (cleanCopy[i + rowStride + 4] < 232) darkNeighbors++;
        if (darkNeighbors === 0) {
          data[i] = 255;
          data[i + 1] = 255;
          data[i + 2] = 255;
        }
      }
    }
  }
}

/**
 * Lossless 90/180/270 degree orthogonal pixel buffer rotation (zero resampling blur).
 */
export function rotateRgbaOrthogonal(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  degCW: number
): { data: Uint8ClampedArray; width: number; height: number } {
  const norm = ((Math.round(degCW) % 360) + 360) % 360;
  if (norm === 0) {
    return { data: rgba, width, height };
  }
  const out = new Uint8ClampedArray(width * height * 4);
  if (norm === 90) {
    const outW = height;
    const outH = width;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const srcIdx = (y * width + x) * 4;
        const dstX = height - 1 - y;
        const dstY = x;
        const dstIdx = (dstY * outW + dstX) * 4;
        out[dstIdx] = rgba[srcIdx];
        out[dstIdx + 1] = rgba[srcIdx + 1];
        out[dstIdx + 2] = rgba[srcIdx + 2];
        out[dstIdx + 3] = rgba[srcIdx + 3];
      }
    }
    return { data: out, width: outW, height: outH };
  }
  if (norm === 180) {
    const total = width * height;
    for (let i = 0; i < total; i++) {
      const srcIdx = i * 4;
      const dstIdx = (total - 1 - i) * 4;
      out[dstIdx] = rgba[srcIdx];
      out[dstIdx + 1] = rgba[srcIdx + 1];
      out[dstIdx + 2] = rgba[srcIdx + 2];
      out[dstIdx + 3] = rgba[srcIdx + 3];
    }
    return { data: out, width, height };
  }
  if (norm === 270) {
    const outW = height;
    const outH = width;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const srcIdx = (y * width + x) * 4;
        const dstX = y;
        const dstY = width - 1 - x;
        const dstIdx = (dstY * outW + dstX) * 4;
        out[dstIdx] = rgba[srcIdx];
        out[dstIdx + 1] = rgba[srcIdx + 1];
        out[dstIdx + 2] = rgba[srcIdx + 2];
        out[dstIdx + 3] = rgba[srcIdx + 3];
      }
    }
    return { data: out, width: outW, height: outH };
  }
  return { data: rgba, width, height };
}

/**
 * True flatbed-scanner pixel normalization using capped local illumination division.
 * Removes uneven shadows, corner folds & horizontal creases so paper becomes spotless white
 * while thin ink strokes stay crisp and colored stamps/logos stay vibrant.
 */
export function normalizeFlatbedPixel(
  r: number,
  g: number,
  b: number,
  bgR: number,
  bgG: number,
  bgB: number,
  look: ScanLook = 'auto'
): [number, number, number] {
  // Higher gain ceiling with clean 254 target removes diagonal folds & shadows evenly
  const gainR = Math.min(2.05, 254 / Math.max(55, bgR));
  const gainG = Math.min(2.05, 254 / Math.max(55, bgG));
  const gainB = Math.min(2.05, 254 / Math.max(55, bgB));

  const nr = clamp(r * gainR, 0, 255);
  const ng = clamp(g * gainG, 0, 255);
  const nb = clamp(b * gainB, 0, 255);

  const luma = 0.299 * nr + 0.587 * ng + 0.114 * nb;

  if (look === 'bw') {
    // Smooth, continuous C1 anti-aliased ramp (zero stair-step cliff!) for crisp vector-like letters & shapes
    const t = clamp((luma - 124) / (216 - 124), 0, 1);
    const smooth = t * t * (3 - 2 * t);
    const out = Math.round(10 + smooth * 245);
    return [out, out, out];
  }

  // 'auto' ("Original") look: preserve authentic colors & faint printed lines/pencil while snapping
  // off-white paper folds & creases seamlessly to spotless pure white (#FFFFFF).
  const maxC = Math.max(nr, ng, nb);
  const minC = Math.min(nr, ng, nb);
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

  let whiteSnap = 0;
  if (sat < 0.12 && luma > 219) {
    // Snap off-white paper folds/creases smoothly to #FFFFFF without bleaching faint grey/pencil handwriting (180..219)
    whiteSnap = clamp((luma - 219) / 7.5, 0, 1);
  } else if (luma > 236) {
    whiteSnap = clamp((luma - 236) / 15, 0, 1);
  }

  const inkDeepen = luma < 224 ? 0.56 + (luma / 224) * 0.44 : 1;
  const satBoost = luma < 226 ? 1.18 : 0.72;

  const mapCh = (ch: number) => {
    const chroma = (ch - luma) * satBoost + luma;
    const darkened = chroma * inkDeepen;
    const whitened = darkened + whiteSnap * (255 - darkened);
    return Math.round(clamp(whitened, 0, 255));
  };

  return [mapCh(nr), mapCh(ng), mapCh(nb)];
}

/**
 * Detect dark/grey non-paper desk wedges attached to the outer borders/corners of a rectified page
 * so they can be seamlessly filled with clean paper white without touching thin lines or interior text.
 */
export function detectBorderWedgesMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8Array {
  const total = width * height;
  const mask = new Uint8Array(total);
  if (width < 24 || height < 24) return mask;

  // Compute paper reference luma from the interior page area (75th percentile)
  const samples: number[] = [];
  const stepX = Math.max(1, Math.floor(width / 40));
  const stepY = Math.max(1, Math.floor(height / 40));
  const ix0 = Math.floor(width * 0.15);
  const ix1 = Math.ceil(width * 0.85);
  const iy0 = Math.floor(height * 0.15);
  const iy1 = Math.ceil(height * 0.85);
  for (let y = iy0; y < iy1; y += stepY) {
    for (let x = ix0; x < ix1; x += stepX) {
      const i = (y * width + x) * 4;
      samples.push(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
    }
  }
  samples.sort((a, b) => a - b);
  const paperRef = samples[Math.floor(samples.length * 0.78)] ?? 248;

  // A pixel is a candidate non-paper wedge pixel if clearly darker or more colored than spotless paper
  const lumaCeil = Math.min(232, paperRef - 16);
  const maxDepthX = Math.max(12, Math.round(width * 0.14));
  const maxDepthY = Math.max(12, Math.round(height * 0.14));

  const isDarkOrEdgeBg = (idx: number) => {
    const i = idx * 4;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    return luma < lumaCeil || (sat > 0.18 && luma < paperRef - 6);
  };

  // Require at least 2 adjacent dark neighbors in 4-neighborhood to avoid erasing thin 1-2px rules touching edge
  const isThickEnough = (x: number, y: number) => {
    let count = 0;
    if (x > 0 && isDarkOrEdgeBg(y * width + x - 1)) count++;
    if (x < width - 1 && isDarkOrEdgeBg(y * width + x + 1)) count++;
    if (y > 0 && isDarkOrEdgeBg((y - 1) * width + x)) count++;
    if (y < height - 1 && isDarkOrEdgeBg((y + 1) * width + x)) count++;
    return count >= 3;
  };

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  // Seed flood-fill from dark border pixels on all 4 edges
  const trySeed = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    if (!isDarkOrEdgeBg(idx) || !isThickEnough(x, y)) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let x = 0; x < width; x++) {
    trySeed(x, 0);
    trySeed(x, 1);
    trySeed(x, height - 1);
    trySeed(x, height - 2);
  }
  for (let y = 0; y < height; y++) {
    trySeed(0, y);
    trySeed(1, y);
    trySeed(width - 1, y);
    trySeed(width - 2, y);
  }

  const component: number[] = [];
  while (head < tail) {
    const cur = queue[head++];
    component.push(cur);
    const cx = cur % width;
    const cy = (cur - cx) / width;

    const neighbors = [
      cx > 0 ? cur - 1 : -1,
      cx < width - 1 ? cur + 1 : -1,
      cy > 0 ? cur - width : -1,
      cy < height - 1 ? cur + width : -1,
    ];
    for (let n = 0; n < 4; n++) {
      const nIdx = neighbors[n];
      if (nIdx < 0 || visited[nIdx]) continue;
      const nx = nIdx % width;
      const ny = (nIdx - nx) / width;
      const nearBorder =
        nx < maxDepthX || nx >= width - maxDepthX || ny < maxDepthY || ny >= height - maxDepthY;
      if (!nearBorder) continue;
      if (!isDarkOrEdgeBg(nIdx)) continue;
      // Check thickness so thin lines extending inward from edge are never eaten
      if (!isThickEnough(nx, ny)) continue;
      visited[nIdx] = 1;
      queue[tail++] = nIdx;
    }
  }

  // Only fill meaningful edge slabs/wedges (>= 0.15% of page area)
  const minArea = Math.max(24, Math.round(total * 0.0015));
  if (component.length >= minArea) {
    for (let k = 0; k < component.length; k++) {
      mask[component[k]] = 1;
    }
    // Gentle 1px dilation cleans dark anti-aliased fringe along the wedge seam
    const baseCopy = new Uint8Array(mask);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (baseCopy[idx]) continue;
        if (
          baseCopy[idx - 1] ||
          baseCopy[idx + 1] ||
          baseCopy[idx - width] ||
          baseCopy[idx + width]
        ) {
          const i = idx * 4;
          const lum = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          if (lum < 244) {
            mask[idx] = 2; // soft seam pixel
          }
        }
      }
    }
  }

  return mask;
}

/**
 * Clamp OCR block baseline rotation angle to a safe readable range (-45..45 deg).
 */
export function clampOcrAngle(angleDeg: unknown): number {
  const num = Number(angleDeg);
  if (!Number.isFinite(num)) return 0;
  if (Math.abs(num) < 1.2) return 0;
  return clamp(Math.round(num * 10) / 10, -45, 45);
}

/**
 * Compute normalized CSS rectangle metrics for an OCR block overlay.
 */
export function computeBlockRectPercent(
  box: [number, number, number, number],
  angleDeg = 0
): { top: string; left: string; width: string; height: string; rotate: string } {
  const [ymin, xmin, ymax, xmax] = box;
  const top = clamp(ymin, 0, 995) / 10;
  const left = clamp(xmin, 0, 995) / 10;
  const width = Math.max(1.2, (clamp(xmax, 0, 1000) - clamp(xmin, 0, 1000)) / 10);
  const height = Math.max(0.9, (clamp(ymax, 0, 1000) - clamp(ymin, 0, 1000)) / 10);
  const angle = clampOcrAngle(angleDeg);
  return {
    top: `${top}%`,
    left: `${left}%`,
    width: `${width}%`,
    height: `${height}%`,
    rotate: angle !== 0 ? `rotate(${angle}deg)` : 'none',
  };
}

/**
 * Compute exact pixel-calibrated typography metrics so invisible selectable OCR text
 * matches the underlying printed word height & width pixel-for-pixel.
 */
export function computeCalibratedOcrMetrics(
  box: [number, number, number, number],
  imgWidthPx: number,
  imgHeightPx: number,
  measuredWidthAt100Px: number,
  angleDeg = 0
): {
  leftPx: number;
  topPx: number;
  widthPx: number;
  heightPx: number;
  fontSizePx: number;
  scaleX: number;
  rotateDeg: number;
} {
  const [ymin, xmin, ymax, xmax] = box;
  const safeW = Math.max(1, imgWidthPx);
  const safeH = Math.max(1, imgHeightPx);

  const leftPx = (clamp(xmin, 0, 998) / 1000) * safeW;
  const topPx = (clamp(ymin, 0, 998) / 1000) * safeH;
  const widthPx = Math.max(4, ((clamp(xmax, 0, 1000) - clamp(xmin, 0, 1000)) / 1000) * safeW);
  const heightPx = Math.max(4, ((clamp(ymax, 0, 1000) - clamp(ymin, 0, 1000)) / 1000) * safeH);

  // Match real glyph cap/em height to the printed line box
  const fontSizePx = clamp(heightPx * 0.8, 3.5, 96);
  const naturalWidth =
    Number.isFinite(measuredWidthAt100Px) && measuredWidthAt100Px > 0
      ? (measuredWidthAt100Px / 100) * fontSizePx
      : widthPx;
  const scaleX = clamp(widthPx / Math.max(1, naturalWidth), 0.35, 2.25);

  return {
    leftPx: Math.round(leftPx * 100) / 100,
    topPx: Math.round(topPx * 100) / 100,
    widthPx: Math.round(widthPx * 100) / 100,
    heightPx: Math.round(heightPx * 100) / 100,
    fontSizePx: Math.round(fontSizePx * 100) / 100,
    scaleX: Math.round(scaleX * 1000) / 1000,
    rotateDeg: clampOcrAngle(angleDeg),
  };
}

/**
 * Estimate dominant printed-text skew angle in degrees (-18..+18) using high-resolution
 * horizontal-run-continuity + Sobel-weighted row-projection sharpness.
 * Vertical borders, checkboxes, and dense table columns are suppressed so thin form rules
 * and text baselines lock cleanly within ~0.1°.
 * Positive return value means text slopes CLOCKWISE (down to the right), so rotating by -deg straightens it.
 */
export function estimateSkewAngle(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): number {
  if (width < 40 || height < 40 || rgba.length < width * height * 4) return 0;

  const tw = Math.min(480, width);
  const th = Math.max(100, Math.round((height / Math.max(1, width)) * tw));
  const sx = width / tw;
  const sy = height / th;

  // Build downscaled luma map (area-sampled 2x2 around target coordinate to preserve thin 1px rules)
  const luma = new Float32Array(tw * th);
  const samples: number[] = [];
  for (let y = 0; y < th; y++) {
    const py0 = Math.min(height - 1, Math.floor(y * sy));
    const py1 = Math.min(height - 1, Math.floor(y * sy + Math.max(0, sy * 0.5)));
    for (let x = 0; x < tw; x++) {
      const px0 = Math.min(width - 1, Math.floor(x * sx));
      const px1 = Math.min(width - 1, Math.floor(x * sx + Math.max(0, sx * 0.5)));
      const i0 = (py0 * width + px0) * 4;
      const i1 = (py1 * width + px1) * 4;
      const l0 = 0.299 * rgba[i0] + 0.587 * rgba[i0 + 1] + 0.114 * rgba[i0 + 2];
      const l1 = 0.299 * rgba[i1] + 0.587 * rgba[i1 + 1] + 0.114 * rgba[i1 + 2];
      // Take darker of the two samples so thin black form rules never disappear during downscaling
      const l = Math.min(l0, l1);
      luma[y * tw + x] = l;
      if ((x & 3) === 0 && (y & 3) === 0) samples.push(l);
    }
  }
  samples.sort((a, b) => a - b);
  const paperRef = samples[Math.floor(samples.length * 0.78)] ?? 245;
  const inkCeil = Math.min(212, Math.max(95, paperRef - 32));

  // Precompute vertical gradient magnitude favoring horizontal strokes over vertical borders
  const horizGrad = new Float32Array(tw * th);
  const x0 = Math.max(2, Math.floor(tw * 0.04));
  const x1 = Math.min(tw - 2, Math.ceil(tw * 0.96));
  const y0 = Math.max(2, Math.floor(th * 0.04));
  const y1 = Math.min(th - 2, Math.ceil(th * 0.96));

  for (let y = y0; y < y1; y++) {
    const row = y * tw;
    for (let x = x0; x < x1; x++) {
      const idx = row + x;
      const gy = Math.abs(
        luma[idx + tw - 1] + 2 * luma[idx + tw] + luma[idx + tw + 1] -
          (luma[idx - tw - 1] + 2 * luma[idx - tw] + luma[idx - tw + 1])
      );
      const gx = Math.abs(
        luma[idx - tw + 1] + 2 * luma[idx + 1] + luma[idx + tw + 1] -
          (luma[idx - tw - 1] + 2 * luma[idx - 1] + luma[idx + tw - 1])
      );
      // Strongly suppress pure vertical edges (table columns, checkboxes, borders)
      horizGrad[idx] = Math.max(0, gy - gx * 0.72);
    }
  }

  // Extract weighted points: combine horizontal-run-enhanced edges & dark text ink baselines
  const xs: number[] = [];
  const ys: number[] = [];
  const ws: number[] = [];
  const ruleXs: number[] = [];
  const ruleYs: number[] = [];
  const ruleWs: number[] = [];
  const halfW = tw * 0.5;
  const halfH = th * 0.5;

  for (let y = y0; y < y1; y++) {
    const row = y * tw;
    for (let x = x0; x < x1; x++) {
      const idx = row + x;
      const l = luma[idx];
      const hg = horizGrad[idx];
      const isInk = l < inkCeil;

      // Local horizontal continuity boost: form lines & text baselines have strong hg neighbors
      const neighborHg =
        (horizGrad[idx - 2] + horizGrad[idx - 1] + horizGrad[idx + 1] + horizGrad[idx + 2]) * 0.25;
      const hasRun = hg > 60 && neighborHg > 48;

      if (hasRun || isInk) {
        const edgeBoost = hasRun ? clamp((hg + neighborHg) / 170, 0, 4.5) : clamp(hg / 220, 0, 1.5);
        const weight = (isInk ? 0.75 : 0) + edgeBoost;
        xs.push(x - halfW);
        ys.push(y - halfH);
        ws.push(weight);

        // Pure strong horizontal-rule candidates for secondary precision check
        if (hasRun && hg > 105) {
          ruleXs.push(x - halfW);
          ruleYs.push(y - halfH);
          ruleWs.push(clamp(hg / 120, 1, 5));
        }
      }
    }
  }

  if (xs.length < 120) return 0;

  const findBestSkew = (
    pxs: number[],
    pys: number[],
    pws: number[],
    maxPts: number,
    minAbsRatio: number
  ): { angle: number; score: number; zeroScore: number } => {
    const stride = Math.max(1, Math.floor(pxs.length / maxPts));
    const bins = new Float32Array(th + Math.ceil(tw * 0.72) + 32);
    const binOffset = Math.floor(bins.length * 0.5);

    const scoreAngle = (deg: number): number => {
      const rad = (-deg * Math.PI) / 180;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      bins.fill(0);
      for (let k = 0; k < pxs.length; k += stride) {
        const ry = Math.round(pxs[k] * sin + pys[k] * cos + binOffset);
        if (ry >= 0 && ry < bins.length) {
          bins[ry] += pws[k];
        }
      }
      // Combined sharpness metric: first-difference energy + peak kurtosis term
      let score = 0;
      for (let b = 0; b < bins.length - 1; b++) {
        const d = bins[b + 1] - bins[b];
        score += d * d;
      }
      return score;
    };

    const zeroScore = scoreAngle(0);
    let bestAngle = 0;
    let bestScore = zeroScore;

    // Pass 1: coarse sweep (-18..+18 deg, 0.5 deg step)
    for (let deg = -18; deg <= 18.001; deg += 0.5) {
      const s = scoreAngle(deg);
      if (s > bestScore) {
        bestScore = s;
        bestAngle = deg;
      }
    }

    // Pass 2: medium refinement around coarse peak (±1.1 deg, 0.15 deg step)
    const coarseCenter = bestAngle;
    for (let deg = Math.max(-18, coarseCenter - 1.1); deg <= Math.min(18, coarseCenter + 1.1) + 0.001; deg += 0.15) {
      const s = scoreAngle(deg);
      if (s > bestScore) {
        bestScore = s;
        bestAngle = deg;
      }
    }

    // Pass 3: fine sub-degree lock (±0.25 deg, 0.05 deg step)
    const medCenter = bestAngle;
    for (let deg = Math.max(-18, medCenter - 0.25); deg <= Math.min(18, medCenter + 0.25) + 0.001; deg += 0.05) {
      const s = scoreAngle(deg);
      if (s > bestScore) {
        bestScore = s;
        bestAngle = deg;
      }
    }

    if (Math.abs(bestAngle) < 0.22 || zeroScore <= 0) {
      return { angle: 0, score: bestScore, zeroScore };
    }
    if (bestScore < zeroScore * minAbsRatio) {
      return { angle: 0, score: bestScore, zeroScore };
    }
    return { angle: Math.round(clamp(bestAngle, -18, 18) * 100) / 100, score: bestScore, zeroScore };
  };

  // Run primary combined projection AND horizontal-rule-focused projection when enough rule points exist
  const mainRes = findBestSkew(xs, ys, ws, 7000, 1.018);
  if (ruleXs.length >= 220) {
    const ruleRes = findBestSkew(ruleXs, ruleYs, ruleWs, 5000, 1.028);
    // Prefer pure horizontal-rule angle if it shows a stronger relative sharpness peak
    const ruleRatio = ruleRes.zeroScore > 0 ? ruleRes.score / ruleRes.zeroScore : 1;
    const mainRatio = mainRes.zeroScore > 0 ? mainRes.score / mainRes.zeroScore : 1;
    if (ruleRes.angle !== 0 && ruleRatio >= Math.max(1.06, mainRatio * 0.96)) {
      return ruleRes.angle;
    }
  }
  return mainRes.angle;
}

/**
 * Detect vertical perspective keystone (horizontal line fan where top lines slope differently
 * from bottom lines — e.g. -0.7° at top and +2.0° at bottom as seen in off-axis camera shots).
 * Fits slope(y) = a + b*y across horizontal bands using weighted projection sharpness, and
 * returns a normalized source quad [TL, TR, BR, BL] that maps both top & bottom lines flat (0°).
 * Returns null when perspective fan is negligible (< 0.5° delta).
 */
export function estimateKeystoneQuad(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): {
  quad: Quad;
  topDeg: number;
  bottomDeg: number;
  deltaDeg: number;
} | null {
  if (width < 80 || height < 80 || rgba.length < width * height * 4) return null;

  const tw = Math.min(420, width);
  const th = Math.max(120, Math.round((height / Math.max(1, width)) * tw));
  const sx = width / tw;
  const sy = height / th;

  // Area-sample darker pixel to keep thin 1px form rules sharp
  const luma = new Float32Array(tw * th);
  const samples: number[] = [];
  for (let y = 0; y < th; y++) {
    const py0 = Math.min(height - 1, Math.floor(y * sy));
    const py1 = Math.min(height - 1, Math.floor(y * sy + Math.max(0, sy * 0.5)));
    for (let x = 0; x < tw; x++) {
      const px0 = Math.min(width - 1, Math.floor(x * sx));
      const px1 = Math.min(width - 1, Math.floor(x * sx + Math.max(0, sx * 0.5)));
      const i0 = (py0 * width + px0) * 4;
      const i1 = (py1 * width + px1) * 4;
      const l0 = 0.299 * rgba[i0] + 0.587 * rgba[i0 + 1] + 0.114 * rgba[i0 + 2];
      const l1 = 0.299 * rgba[i1] + 0.587 * rgba[i1 + 1] + 0.114 * rgba[i1 + 2];
      const l = Math.min(l0, l1);
      luma[y * tw + x] = l;
      if ((x & 3) === 0 && (y & 3) === 0) samples.push(l);
    }
  }
  samples.sort((a, b) => a - b);
  const paperRef = samples[Math.floor(samples.length * 0.78)] ?? 245;
  const inkCeil = Math.min(205, Math.max(90, paperRef - 36));

  // Measure dominant horizontal gradient strength favoring flat rules/baselines
  const x0 = Math.max(2, Math.floor(tw * 0.06));
  const x1 = Math.min(tw - 2, Math.ceil(tw * 0.94));
  const horizGrad = new Float32Array(tw * th);
  for (let y = 2; y < th - 2; y++) {
    const row = y * tw;
    for (let x = x0; x < x1; x++) {
      const idx = row + x;
      const gy = Math.abs(
        luma[idx + tw - 1] + 2 * luma[idx + tw] + luma[idx + tw + 1] -
          (luma[idx - tw - 1] + 2 * luma[idx - tw] + luma[idx - tw + 1])
      );
      const gx = Math.abs(
        luma[idx - tw + 1] + 2 * luma[idx + 1] + luma[idx + tw + 1] -
          (luma[idx - tw - 1] + 2 * luma[idx - 1] + luma[idx + tw - 1])
      );
      horizGrad[idx] = Math.max(0, gy - gx * 0.78);
    }
  }

  // Evaluate local band slope across 6 overlapping vertical bands
  const bandDefs: Array<[number, number]> = [
    [0.06, 0.28],
    [0.2, 0.42],
    [0.34, 0.56],
    [0.48, 0.7],
    [0.62, 0.84],
    [0.74, 0.96],
  ];

  const bandPoints: Array<{ yNorm: number; deg: number; strength: number }> = [];
  const halfW = tw * 0.5;
  const maxBins = th + Math.ceil(tw * 0.45) + 32;
  const bins = new Float32Array(maxBins);
  const binOffset = Math.floor(maxBins * 0.5);

  for (const [yA, yB] of bandDefs) {
    const by0 = Math.max(2, Math.floor(th * yA));
    const by1 = Math.min(th - 2, Math.ceil(th * yB));
    const bandMidY = (by0 + by1) * 0.5;

    const pxs: number[] = [];
    const pys: number[] = [];
    const pws: number[] = [];

    for (let y = by0; y < by1; y++) {
      const row = y * tw;
      for (let x = x0; x < x1; x++) {
        const idx = row + x;
        const hg = horizGrad[idx];
        const isInk = luma[idx] < inkCeil;
        const nHg =
          (horizGrad[idx - 2] + horizGrad[idx - 1] + horizGrad[idx + 1] + horizGrad[idx + 2]) * 0.25;
        const hasRun = hg > 55 && nHg > 42;
        if (hasRun || isInk) {
          pxs.push(x - halfW);
          pys.push(y - bandMidY);
          pws.push((isInk ? 0.55 : 0) + (hasRun ? clamp((hg + nHg) / 150, 0, 4.5) : clamp(hg / 240, 0, 1.2)));
        }
      }
    }

    if (pxs.length < 180) continue;
    const stride = Math.max(1, Math.floor(pxs.length / 2600));

    const scoreDeg = (deg: number): number => {
      const rad = (-deg * Math.PI) / 180;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      bins.fill(0);
      for (let k = 0; k < pxs.length; k += stride) {
        const ry = Math.round(pxs[k] * sin + pys[k] * cos + binOffset);
        if (ry >= 0 && ry < maxBins) bins[ry] += pws[k];
      }
      let score = 0;
      for (let b = 0; b < maxBins - 1; b++) {
        const d = bins[b + 1] - bins[b];
        score += d * d;
      }
      return score;
    };

    const zeroScore = scoreDeg(0);
    let bestDeg = 0;
    let bestScore = zeroScore;

    // Coarse sweep (-12..+12, 0.5 deg)
    for (let deg = -12; deg <= 12.001; deg += 0.5) {
      const s = scoreDeg(deg);
      if (s > bestScore) {
        bestScore = s;
        bestDeg = deg;
      }
    }
    // Fine sweep (±0.75, 0.1 deg)
    const c = bestDeg;
    for (let deg = Math.max(-12, c - 0.75); deg <= Math.min(12, c + 0.75) + 0.001; deg += 0.1) {
      const s = scoreDeg(deg);
      if (s > bestScore) {
        bestScore = s;
        bestDeg = deg;
      }
    }

    const relGain = zeroScore > 0 ? bestScore / zeroScore : 1;
    // Measure total mean energy so empty/sparse bands have lower weight
    const strength = clamp((Math.log(pxs.length) / 8) * Math.max(0.25, relGain - 0.92), 0.1, 3);
    if (bestScore >= zeroScore * 0.999) {
      bandPoints.push({
        yNorm: (yA + yB) * 0.5,
        deg: Math.round(bestDeg * 100) / 100,
        strength,
      });
    }
  }

  if (bandPoints.length < 3) return null;

  // Robust weighted linear regression of angle(yNorm) = a + b * yNorm
  // Run IRLS (3 iterations with Huber weighting) so a single noisy checkbox/logo band can't distort the fit
  let a = 0;
  let b = 0;
  const weights = bandPoints.map((p) => p.strength);

  for (let iter = 0; iter < 4; iter++) {
    let sw = 0;
    let sySum = 0;
    let sdSum = 0;
    let syy = 0;
    let syd = 0;
    for (let i = 0; i < bandPoints.length; i++) {
      const w = weights[i];
      const y = bandPoints[i].yNorm;
      const d = bandPoints[i].deg;
      sw += w;
      sySum += w * y;
      sdSum += w * d;
      syy += w * y * y;
      syd += w * y * d;
    }
    const denom = sw * syy - sySum * sySum;
    if (Math.abs(denom) < 1e-6) return null;
    b = (sw * syd - sySum * sdSum) / denom;
    a = (sdSum - b * sySum) / sw;

    // Update Huber weights against residuals
    for (let i = 0; i < bandPoints.length; i++) {
      const resid = Math.abs(bandPoints[i].deg - (a + b * bandPoints[i].yNorm));
      const huber = resid <= 0.65 ? 1 : 0.65 / resid;
      weights[i] = bandPoints[i].strength * huber;
    }
  }

  // Ensure span across vertical bands is wide enough to measure genuine fan
  const minY = Math.min(...bandPoints.map((p) => p.yNorm));
  const maxY = Math.max(...bandPoints.map((p) => p.yNorm));
  if (maxY - minY < 0.32) return null;

  const topDeg = clamp(a, -12, 12); // slope at y = 0
  const bottomDeg = clamp(a + b, -12, 12); // slope at y = 1
  const deltaDeg = bottomDeg - topDeg;

  // Ignore negligible keystone or implausibly extreme distortion
  if (Math.abs(deltaDeg) < 0.65 || Math.abs(deltaDeg) > 14) return null;

  // Check goodness-of-fit: residuals should be smaller than the fan itself
  let weightedResid = 0;
  let wTotal = 0;
  for (let i = 0; i < bandPoints.length; i++) {
    const pred = a + b * bandPoints[i].yNorm;
    weightedResid += Math.abs(bandPoints[i].deg - pred) * bandPoints[i].strength;
    wTotal += bandPoints[i].strength;
  }
  const mae = wTotal > 0 ? weightedResid / wTotal : 99;
  if (mae > Math.max(0.85, Math.abs(deltaDeg) * 0.45)) return null;

  // Construct exact source trapezoid matching top slope and bottom slope centered horizontally
  const slopeTop = Math.tan((topDeg * Math.PI) / 180);
  const slopeBot = Math.tan((bottomDeg * Math.PI) / 180);
  const aspect = width / Math.max(1, height);

  // Convert Δy in pixels from slope across width W into normalized Y coordinates (ΔyNorm = slope * W / (2*H))
  const halfDyTop = slopeTop * 0.5 * aspect;
  const halfDyBot = slopeBot * 0.5 * aspect;

  // Center vertically with slight safe expansion so no text near corners gets sliced off
  const rawTL = { x: 0, y: -halfDyTop };
  const rawTR = { x: 1, y: halfDyTop };
  const rawBR = { x: 1, y: 1 + halfDyBot };
  const rawBL = { x: 0, y: 1 - halfDyBot };

  // Check left/right vertical margins don't invert or collapse
  const leftSpan = rawBL.y - rawTL.y;
  const rightSpan = rawBR.y - rawTR.y;
  if (leftSpan < 0.6 || rightSpan < 0.6) return null;

  // Return exact unscaled trapezoid so homography cancels top & bottom slopes 1:1 without shrinking or clipping;
  // out-of-bounds samples near frame edges fill cleanly with paper white (#FFFFFF) during rendering.
  const clampSafe = (v: number) => Math.round(clamp(v, -0.22, 1.22) * 10000) / 10000;
  return {
    quad: [
      { x: 0, y: clampSafe(rawTL.y) },
      { x: 1, y: clampSafe(rawTR.y) },
      { x: 1, y: clampSafe(rawBR.y) },
      { x: 0, y: clampSafe(rawBL.y) },
    ],
    topDeg: Math.round(topDeg * 100) / 100,
    bottomDeg: Math.round(bottomDeg * 100) / 100,
    deltaDeg: Math.round(deltaDeg * 100) / 100,
  };
}

/**
 * Resolve CSS font-family stack, numeric weight, italic, and underline attributes for translated rendering
 * so replaced text faithfully mirrors the original document typography.
 */
export function resolveBlockTypography(block: {
  fontStyle?: 'sans' | 'serif' | 'mono';
  weight?: 'normal' | 'medium' | 'semibold' | 'bold';
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  inkBoldRatio?: number;
}): {
  fontFamily: string;
  fontWeight: number;
  fontStyleCss: 'normal' | 'italic';
  underline: boolean;
} {
  const fontFamily =
    block.fontStyle === 'serif'
      ? 'Georgia, "Times New Roman", Times, serif'
      : block.fontStyle === 'mono'
      ? '"IBM Plex Mono", "Courier New", monospace'
      : '"DM Sans", "Helvetica Neue", Arial, sans-serif';

  let fontWeight = 400;
  if (block.weight === 'bold' || block.bold) {
    fontWeight = 700;
  } else if (block.weight === 'semibold') {
    fontWeight = 600;
  } else if (block.weight === 'medium') {
    fontWeight = 500;
  } else if (typeof block.inkBoldRatio === 'number' && block.inkBoldRatio > 0.25) {
    fontWeight = block.inkBoldRatio > 0.34 ? 700 : 600;
  }

  return {
    fontFamily,
    fontWeight,
    fontStyleCss: block.italic ? 'italic' : 'normal',
    underline: Boolean(block.underline),
  };
}

/**
 * Compute a safe shrink/fit factor (<= 1) so rotating a W×H page by deg never clips outer edges.
 */
export function computeDeskewFitScale(width: number, height: number, skewDeg: number): number {
  const absDeg = Math.abs(skewDeg);
  if (absDeg < 0.25 || width <= 0 || height <= 0) return 1;
  const rad = (absDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rotW = width * cos + height * sin;
  const rotH = width * sin + height * cos;
  return clamp(Math.min(width / rotW, height / rotH), 0.72, 1);
}

/**
 * Resolve noisy per-block LLM angleDeg predictions against the document's consensus baseline
 * after subtracting global deskew, so individual lines stay strictly parallel to form rules.
 */
export function resolveConsensusTextAngle(
  rawAngles: Array<number | undefined>,
  globalSkewDeg = 0
): {
  consensusAngleDeg: number;
  resolveBlockAngle: (rawAngle?: number) => number;
} {
  const adjusted = rawAngles
    .filter((v): v is number => Number.isFinite(v))
    .map((v) => clamp(v - globalSkewDeg, -45, 45));

  if (adjusted.length === 0) {
    return {
      consensusAngleDeg: 0,
      resolveBlockAngle: () => 0,
    };
  }

  const sorted = [...adjusted].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) * 0.5 : sorted[mid];
  const consensusAngleDeg = Math.abs(median) < 2.0 ? 0 : clampOcrAngle(median);

  return {
    consensusAngleDeg,
    resolveBlockAngle: (rawAngle?: number) => {
      if (!Number.isFinite(rawAngle)) return consensusAngleDeg;
      const rel = clamp((rawAngle as number) - globalSkewDeg, -45, 45);
      // Only allow a block to diverge from the page consensus when it is genuinely tilted (e.g. a stamp/note)
      if (Math.abs(rel - consensusAngleDeg) < 7.0) {
        return consensusAngleDeg;
      }
      return clampOcrAngle(rel);
    },
  };
}

/**
 * Transform a normalized [ymin, xmin, ymax, xmax] (0..1000) box around the image center
 * using the exact same rotation (clockwise deg) and fitScale applied to the canvas.
 */
export function rotateNormalizedBox(
  box: [number, number, number, number],
  rotateDegCW: number,
  width: number,
  height: number,
  fitScale = 1
): [number, number, number, number] {
  const [ymin, xmin, ymax, xmax] = box;
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const ox = (xmin / 1000) * safeW;
  const oy = (ymin / 1000) * safeH;
  const bw = Math.max(4, ((xmax - xmin) / 1000) * safeW) * fitScale;
  const bh = Math.max(4, ((ymax - ymin) / 1000) * safeH) * fitScale;

  const cx = ox + ((xmax - xmin) / 2000) * safeW;
  const cy = oy + ((ymax - ymin) / 2000) * safeH;
  const dx = (cx - safeW / 2) * fitScale;
  const dy = (cy - safeH / 2) * fitScale;

  const rad = (rotateDegCW * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const ncx = safeW / 2 + dx * cos - dy * sin;
  const ncy = safeH / 2 + dx * sin + dy * cos;

  const nxmin = clamp(((ncx - bw / 2) / safeW) * 1000, 0, 992);
  const nymin = clamp(((ncy - bh / 2) / safeH) * 1000, 0, 992);
  const nxmax = clamp(((ncx + bw / 2) / safeW) * 1000, nxmin + 8, 1000);
  const nymax = clamp(((ncy + bh / 2) / safeH) * 1000, nymin + 6, 1000);

  return [
    Math.round(nymin * 10) / 10,
    Math.round(nxmin * 10) / 10,
    Math.round(nymax * 10) / 10,
    Math.round(nxmax * 10) / 10,
  ];
}

const GENERIC_NON_CATEGORIES = new Set([
  'inconnu',
  'non classe',
  'non classé',
  'divers',
  'other',
  'autre',
  'autres',
  'document',
  'documents',
  'scan',
  'scans',
  'image',
  'images',
  'fichier',
  'fichiers',
  'page',
  'pages',
  'papier',
  'papiers',
  'pdf',
  'texte',
  'textes',
  'photo',
  'photos',
]);

/**
 * Normalize an AI-generated French category tag cleanly, falling back to 'Autre' if empty or generic.
 */
export function normalizeCategoryTag(raw: unknown): string {
  if (typeof raw !== 'string') return 'Autre';
  const cleaned = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 28);
  if (!cleaned) return 'Autre';
  const lower = cleaned.toLowerCase();
  if (GENERIC_NON_CATEGORIES.has(lower)) {
    return 'Autre';
  }
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Categories that should only apply when explicitly clear for an individual form document,
 * never as a batch umbrella sweeping unrelated invoices/notes/letters together.
 */
export function isBroadCatchAllCategory(category: string): boolean {
  const norm = normalizeCategoryTag(category).toLowerCase();
  return norm === 'autre' || norm === 'formulaires' || norm === 'formulaire' || norm === 'administratif';
}

/**
 * Derive dynamic home filter categories containing 'Tous' plus every tag with >= 1 document.
 * Sorted by document count descending, with 'Autre' always placed last.
 */
export function deriveDynamicCategories(docs: Array<{ category?: string }>): string[] {
  const counts = new Map<string, number>();
  for (const doc of docs) {
    const tag = normalizeCategoryTag(doc.category);
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const tags = Array.from(counts.entries())
    .filter(([, count]) => count > 0)
    .sort((a, b) => {
      if (a[0] === 'Autre') return 1;
      if (b[0] === 'Autre') return -1;
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0], 'fr');
    })
    .map(([tag]) => tag);

  return ['Tous', ...tags];
}

/**
 * Compute cosine similarity between two equal-length vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Format byte sizes in crisp French units (o, Ko, Mo).
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 o';
  if (bytes < 1024) return `${Math.round(bytes)} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`;
}

/**
 * Format an ISO date string into concise French metadata.
 */
export function formatShortDate(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startToday - startDate) / 86_400_000);
  if (diffDays === 0) return "Aujourd'hui";
  if (diffDays === 1) return 'Hier';
  return date.toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'short',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
}

/**
 * Produce a filesystem-safe filename with given extension.
 */
export function sanitizeFilename(name: string, ext = 'pdf'): string {
  const cleaned = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const safeBase = cleaned || 'document-folioscan';
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'pdf';
  return `${safeBase}.${safeExt}`;
}

/**
 * Allow only http/https external URLs.
 */
export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Extract readable short label for a MIME type.
 */
export function mimeToShortLabel(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('pdf')) return 'PDF';
  if (m.includes('word') || m.includes('docx') || m.includes('officedocument.wordprocessingml')) return 'DOCX';
  if (m.includes('sheet') || m.includes('excel') || m.includes('spreadsheetml')) return 'XLSX';
  if (m.includes('presentation') || m.includes('powerpoint') || m.includes('presentationml')) return 'PPTX';
  if (m.includes('image/png')) return 'PNG';
  if (m.includes('image/jpeg') || m.includes('image/jpg')) return 'JPG';
  return 'DOC';
}

export interface InlineTextRun {
  text: string;
  bold: boolean;
}

export function hasInlineBoldMarkers(text?: string): boolean {
  return typeof text === 'string' && /\*\*[^*\n]+?\*\*/.test(text);
}

export function stripBoldMarkers(text: string): string {
  return text.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
}

export function parseInlineBoldRuns(input: string, defaultBold = false): InlineTextRun[] {
  if (!input) return [];
  if (!input.includes('**')) {
    return [{ text: input, bold: defaultBold }];
  }
  const runs: InlineTextRun[] = [];
  const regex = /\*\*([^*\n]+?)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input)) !== null) {
    if (match.index > lastIdx) {
      runs.push({ text: input.slice(lastIdx, match.index), bold: defaultBold });
    }
    if (match[1]) {
      runs.push({ text: match[1], bold: true });
    }
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < input.length) {
    runs.push({ text: input.slice(lastIdx), bold: defaultBold });
  }
  return runs.length > 0 ? runs : [{ text: input, bold: defaultBold }];
}

export interface Rect2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface CellCorridor {
  leftLimit: number;
  rightLimit: number;
  topLimit: number;
  botLimit: number;
}

/**
 * Compute 4-way collision-free corridor limits around an OCR block against all neighboring
 * blocks (both vertical & horizontal), preventing whiteout or translated text from bleeding
 * across columns or into adjacent form rows.
 */
export function computeCellSafeCorridor(
  rect: Rect2D,
  allRects: readonly Rect2D[],
  pageWidth: number,
  pageHeight: number
): CellCorridor {
  let leftLimit = 0;
  let rightLimit = Math.max(1, pageWidth - 1);
  let topLimit = 0;
  let botLimit = Math.max(1, pageHeight - 1);

  const cx = (rect.x0 + rect.x1) * 0.5;
  const cy = (rect.y0 + rect.y1) * 0.5;

  for (const other of allRects) {
    const ocx = (other.x0 + other.x1) * 0.5;
    const ocy = (other.y0 + other.y1) * 0.5;
    if (
      Math.abs(ocy - cy) < 2 &&
      Math.abs(other.x0 - rect.x0) < 4 &&
      Math.abs(other.x1 - rect.x1) < 4
    ) {
      continue;
    }

    const xOverlap = Math.min(rect.x1, other.x1) - Math.max(rect.x0, other.x0);
    const yOverlap = Math.min(rect.y1, other.y1) - Math.max(rect.y0, other.y0);

    // Vertical neighbors (same column / horizontal overlap)
    if (xOverlap > 6) {
      if (ocy < cy) {
        const mid = other.y1 <= rect.y0 ? (other.y1 + rect.y0) * 0.5 : other.y1;
        topLimit = Math.max(topLimit, mid + 1);
      } else {
        const mid = rect.y1 <= other.y0 ? (rect.y1 + other.y0) * 0.5 : other.y0;
        botLimit = Math.min(botLimit, mid - 1);
      }
    }

    // Horizontal neighbors (same row / vertical overlap)
    if (yOverlap > 4) {
      if (ocx < cx) {
        const mid = other.x1 <= rect.x0 ? (other.x1 + rect.x0) * 0.5 : other.x1;
        leftLimit = Math.max(leftLimit, mid + 1.5);
      } else {
        const mid = rect.x1 <= other.x0 ? (rect.x1 + other.x0) * 0.5 : other.x0;
        rightLimit = Math.min(rightLimit, mid - 1.5);
      }
    }
  }

  return {
    leftLimit: Math.min(leftLimit, rect.x0),
    rightLimit: Math.max(rightLimit, rect.x1),
    topLimit: Math.min(topLimit, rect.y0),
    botLimit: Math.max(botLimit, rect.y1),
  };
}

export interface PdfPageLayout {
  pageW: number;
  pageH: number;
  orientation: 'portrait' | 'landscape';
  ox: number;
  oy: number;
  drawW: number;
  drawH: number;
}

/**
 * Compute orientation- and aspect-matched PDF page dimensions (in mm) so landscape forms,
 * narrow receipts, square cards, and A4 sheets all fit edge-to-edge without giant letterbox offsets.
 */
export function computePdfPageLayout(imgWidthPx: number, imgHeightPx: number): PdfPageLayout {
  const safeW = Math.max(1, imgWidthPx);
  const safeH = Math.max(1, imgHeightPx);
  const ratio = safeW / safeH;
  const margin = 3;

  if (ratio > 1.05) {
    // Landscape page
    const drawW = 297 - margin * 2;
    const drawH = clamp(Math.round((drawW / ratio) * 10) / 10, 80, 297 - margin * 2);
    const pageW = 297;
    const pageH = Math.round((drawH + margin * 2) * 10) / 10;
    return {
      pageW,
      pageH,
      orientation: pageW >= pageH ? 'landscape' : 'portrait',
      ox: margin,
      oy: margin,
      drawW,
      drawH,
    };
  }

  // Portrait or near-square page
  const drawW = 210 - margin * 2;
  const drawH = clamp(Math.round((drawW / ratio) * 10) / 10, 80, 420);
  const pageW = 210;
  const pageH = Math.round((drawH + margin * 2) * 10) / 10;
  return {
    pageW,
    pageH,
    orientation: pageH >= pageW ? 'portrait' : 'landscape',
    ox: margin,
    oy: margin,
    drawW,
    drawH,
  };
}

export interface PdfTextPlacement {
  bx: number;
  cy: number;
  bw: number;
  bh: number;
  fontPt: number;
  horizontalScale: number;
  angleDeg: number;
}

const MM_TO_PT = 72 / 25.4;

/**
 * Calibrate invisible PDF text coordinates, physical font size (pt), horizontal scale,
 * and vertical middle anchor so selectable PDF text overlaps scanned glyphs accurately.
 */
export function computePdfTextBlockPlacement(
  box: [number, number, number, number],
  layout: PdfPageLayout,
  measuredWidthMmAtComputedPt: number,
  angleDegInput = 0
): PdfTextPlacement {
  const [ymin, xmin, ymax, xmax] = box;
  const bx = layout.ox + (clamp(xmin, 0, 1000) / 1000) * layout.drawW;
  const by = layout.oy + (clamp(ymin, 0, 1000) / 1000) * layout.drawH;
  const bw = Math.max(2.5, ((clamp(xmax, 0, 1000) - clamp(xmin, 0, 1000)) / 1000) * layout.drawW);
  const bh = Math.max(1.8, ((clamp(ymax, 0, 1000) - clamp(ymin, 0, 1000)) / 1000) * layout.drawH);

  const fontPt = clamp(Math.round(bh * MM_TO_PT * 0.82 * 10) / 10, 4.5, 42);
  const safeMeasured =
    Number.isFinite(measuredWidthMmAtComputedPt) && measuredWidthMmAtComputedPt > 0.2
      ? measuredWidthMmAtComputedPt
      : bw;
  const horizontalScale = clamp(Math.round((bw / safeMeasured) * 1000) / 1000, 0.35, 2.15);
  const rawAngle = clampOcrAngle(angleDegInput);
  const angleDeg = Math.abs(rawAngle) >= 2.2 ? rawAngle : 0;

  return {
    bx: Math.round(bx * 1000) / 1000,
    cy: Math.round((by + bh * 0.5) * 1000) / 1000,
    bw: Math.round(bw * 1000) / 1000,
    bh: Math.round(bh * 1000) / 1000,
    fontPt,
    horizontalScale,
    angleDeg,
  };
}


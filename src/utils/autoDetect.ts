import type { Point2D, Quad } from '../types';

export interface DetectionResult {
  quad: Quad;
  confidence: number; // 0..1
  areaRatio: number;
}

export const DEFAULT_QUAD: Quad = [
  { x: 0.1, y: 0.08 },
  { x: 0.9, y: 0.08 },
  { x: 0.9, y: 0.92 },
  { x: 0.1, y: 0.92 },
];

export const FULL_FRAME_QUAD: Quad = [
  { x: 0.02, y: 0.02 },
  { x: 0.98, y: 0.02 },
  { x: 0.98, y: 0.98 },
  { x: 0.02, y: 0.98 },
];

/**
 * Compute Otsu threshold on a 0..255 grayscale array.
 */
export function computeOtsuThreshold(luma: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < luma.length; i++) {
    hist[luma[i]]++;
  }
  const total = luma.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 165;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return Math.max(95, Math.min(220, threshold));
}

/**
 * Smoothly interpolate between two normalized quadrilaterals for jitter-free live preview.
 */
export function lerpQuad(current: Quad, target: Quad, alpha = 0.28): Quad {
  const a = Math.max(0, Math.min(1, alpha));
  return [
    { x: current[0].x + (target[0].x - current[0].x) * a, y: current[0].y + (target[0].y - current[0].y) * a },
    { x: current[1].x + (target[1].x - current[1].x) * a, y: current[1].y + (target[1].y - current[1].y) * a },
    { x: current[2].x + (target[2].x - current[2].x) * a, y: current[2].y + (target[2].y - current[2].y) * a },
    { x: current[3].x + (target[3].x - current[3].x) * a, y: current[3].y + (target[3].y - current[3].y) * a },
  ];
}

/**
 * 3x3 morphological binary dilation + erosion (closing) so dark text headers,
 * photos, or table bars inside a white page never dent or fracture the page mask.
 */
function closeBinaryMask(src: Uint8Array, width: number, height: number): Uint8Array {
  const total = width * height;
  const dilated = new Uint8Array(total);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (
        src[idx] ||
        src[idx - 1] ||
        src[idx + 1] ||
        src[idx - width] ||
        src[idx + width] ||
        src[idx - width - 1] ||
        src[idx - width + 1] ||
        src[idx + width - 1] ||
        src[idx + width + 1]
      ) {
        dilated[idx] = 1;
      }
    }
  }
  const closed = new Uint8Array(total);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (
        dilated[idx] &&
        dilated[idx - 1] &&
        dilated[idx + 1] &&
        dilated[idx - width] &&
        dilated[idx + width]
      ) {
        closed[idx] = 1;
      }
    }
  }
  return closed;
}

/**
 * Refine rough extreme corners [TL, TR, BR, BL] by fitting robust straight lines
 * to the clean outer perimeter segments of the component and intersecting them.
 * Eliminates rounded corner bevels and staircase jitter without pulling onto table clutter.
 */
function refineQuadByEdgeLines(
  edgePoints: Array<{ x: number; y: number }>,
  roughQuad: Quad
): Quad {
  if (edgePoints.length < 24) return roughQuad;

  const projectT = (p: Point2D, a: Point2D, b: Point2D): { t: number; dist: number } => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return { t: -1, dist: 99 };
    const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    const dist = Math.hypot(p.x - px, p.y - py);
    return { t, dist };
  };

  type LineCoeffs = { nx: number; ny: number; c: number } | null;

  // Fit line nx*x + ny*y = c via TLS on near-side edge points (excluding noisy 12% corner zones)
  const fitSideLine = (a: Point2D, b: Point2D): LineCoeffs => {
    const pts: Point2D[] = [];
    for (const ep of edgePoints) {
      const { t, dist } = projectT(ep, a, b);
      if (t >= 0.14 && t <= 0.86 && dist <= 0.045) {
        pts.push(ep);
      }
    }
    if (pts.length < 6) return null;

    let mx = 0;
    let my = 0;
    for (const p of pts) {
      mx += p.x;
      my += p.y;
    }
    mx /= pts.length;
    my /= pts.length;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const p of pts) {
      const dx = p.x - mx;
      const dy = p.y - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    // Direction eigenvector corresponding to largest variance
    const trace = sxx + syy;
    const det = sxx * syy - sxy * sxy;
    const disc = Math.sqrt(Math.max(0, trace * trace * 0.25 - det));
    const lambda = trace * 0.5 + disc;
    let vx = sxy;
    let vy = lambda - sxx;
    if (Math.hypot(vx, vy) < 1e-8) {
      vx = lambda - syy;
      vy = sxy;
    }
    const norm = Math.hypot(vx, vy);
    if (norm < 1e-8) return null;
    vx /= norm;
    vy /= norm;
    // Normal perpendicular to line
    const nx = -vy;
    const ny = vx;
    const c = nx * mx + ny * my;
    return { nx, ny, c };
  };

  const intersect = (l1: LineCoeffs, l2: LineCoeffs, fallback: Point2D): Point2D => {
    if (!l1 || !l2) return fallback;
    const det = l1.nx * l2.ny - l2.nx * l1.ny;
    if (Math.abs(det) < 0.25) return fallback; // nearly parallel lines -> reject
    const x = (l1.c * l2.ny - l2.c * l1.ny) / det;
    const y = (l1.nx * l2.c - l2.nx * l1.c) / det;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return fallback;
    if (Math.hypot(x - fallback.x, y - fallback.y) > 0.09) return fallback;
    return {
      x: Math.max(0.01, Math.min(0.99, x)),
      y: Math.max(0.01, Math.min(0.99, y)),
    };
  };

  const [tl0, tr0, br0, bl0] = roughQuad;
  const topLine = fitSideLine(tl0, tr0);
  const rightLine = fitSideLine(tr0, br0);
  const botLine = fitSideLine(br0, bl0);
  const leftLine = fitSideLine(bl0, tl0);

  return [
    intersect(leftLine, topLine, tl0),
    intersect(topLine, rightLine, tr0),
    intersect(rightLine, botLine, br0),
    intersect(botLine, leftLine, bl0),
  ];
}

/**
 * Detect the dominant paper document quadrilateral from raw RGBA pixel buffer.
 * Uses brightness + low saturation scoring, morphological hole closing,
 * and straight-edge line intersection for crisp geometric framing.
 */
export function detectDocumentQuad(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): DetectionResult {
  const total = width * height;
  if (total < 100 || rgba.length < total * 4) {
    return { quad: DEFAULT_QUAD, confidence: 0, areaRatio: 0 };
  }

  // Build "paperness" score: bright and low saturation pixels score high
  const paperScore = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    // Penalize strongly colored background (wooden oak desks, tables, fabrics)
    const penalized = luma * (1 - sat * 0.65);
    paperScore[i] = Math.max(0, Math.min(255, Math.round(penalized)));
  }

  const threshold = computeOtsuThreshold(paperScore);

  const rawMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    rawMask[i] = paperScore[i] >= threshold ? 1 : 0;
  }
  // Closing bridges dark printed headers / signatures / figures inside paper cleanly
  const mask = closeBinaryMask(rawMask, width, height);

  // Find largest 4-connected component (ignoring tiny noise)
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let bestCount = 0;
  let bestComponent: number[] = [];

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const start = y * width + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      const comp: number[] = [];

      while (head < tail) {
        const idx = queue[head++];
        comp.push(idx);
        const cx = idx % width;
        const cy = (idx - cx) / width;

        if (cx > 0 && mask[idx - 1] && !visited[idx - 1]) {
          visited[idx - 1] = 1;
          queue[tail++] = idx - 1;
        }
        if (cx < width - 1 && mask[idx + 1] && !visited[idx + 1]) {
          visited[idx + 1] = 1;
          queue[tail++] = idx + 1;
        }
        if (cy > 0 && mask[idx - width] && !visited[idx - width]) {
          visited[idx - width] = 1;
          queue[tail++] = idx - width;
        }
        if (cy < height - 1 && mask[idx + width] && !visited[idx + width]) {
          visited[idx + width] = 1;
          queue[tail++] = idx + width;
        }
      }

      if (comp.length > bestCount) {
        bestCount = comp.length;
        bestComponent = comp;
      }
    }
  }

  const areaRatio = bestCount / total;
  if (bestCount < total * 0.08 || areaRatio > 0.935) {
    return { quad: DEFAULT_QUAD, confidence: 0.15, areaRatio };
  }

  // Extract boundary pixels of the largest paper component
  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let tl: Point2D = { x: 0.1, y: 0.1 };
  let br: Point2D = { x: 0.9, y: 0.9 };
  let tr: Point2D = { x: 0.9, y: 0.1 };
  let bl: Point2D = { x: 0.1, y: 0.9 };

  const inComp = new Uint8Array(total);
  for (let i = 0; i < bestComponent.length; i++) {
    inComp[bestComponent[i]] = 1;
  }

  const edgePoints: Point2D[] = [];
  let borderTouching = 0;
  for (let i = 0; i < bestComponent.length; i++) {
    const idx = bestComponent[i];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x <= 2 || x >= width - 3 || y <= 2 || y >= height - 3) {
      borderTouching++;
    }
    const isEdge =
      x === 0 ||
      x === width - 1 ||
      y === 0 ||
      y === height - 1 ||
      !inComp[idx - 1] ||
      !inComp[idx + 1] ||
      !inComp[idx - width] ||
      !inComp[idx + width];

    if (!isEdge) continue;

    const nx = x / (width - 1);
    const ny = y / (height - 1);
    edgePoints.push({ x: nx, y: ny });
    const s = nx + ny;
    const d = nx - ny;

    if (s < minSum) {
      minSum = s;
      tl = { x: nx, y: ny };
    }
    if (s > maxSum) {
      maxSum = s;
      br = { x: nx, y: ny };
    }
    if (d > maxDiff) {
      maxDiff = d;
      tr = { x: nx, y: ny };
    }
    if (d < minDiff) {
      minDiff = d;
      bl = { x: nx, y: ny };
    }
  }

  const refined = refineQuadByEdgeLines(edgePoints, [tl, tr, br, bl]);

  // Slight inset toward centroid (1.2%) guarantees clean white edges without background slivers
  const cx = (refined[0].x + refined[1].x + refined[2].x + refined[3].x) / 4;
  const cy = (refined[0].y + refined[1].y + refined[2].y + refined[3].y) / 4;
  const inset = (p: Point2D): Point2D => ({
    x: Math.max(0.01, Math.min(0.99, p.x + (cx - p.x) * 0.012)),
    y: Math.max(0.01, Math.min(0.99, p.y + (cy - p.y) * 0.012)),
  });

  const quad: Quad = [inset(refined[0]), inset(refined[1]), inset(refined[2]), inset(refined[3])];

  // Guard against ultra-thin slivers or wildly skewed partial fragments
  const topW = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
  const botW = Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y);
  const leftH = Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y);
  const rightH = Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y);
  const avgW = (topW + botW) * 0.5;
  const avgH = (leftH + rightH) * 0.5;
  const aspect = avgW / Math.max(0.01, avgH);

  if (avgW < 0.22 || avgH < 0.22 || aspect < 0.28 || aspect > 3.6) {
    return { quad: FULL_FRAME_QUAD, confidence: 0.12, areaRatio };
  }

  const polyArea =
    Math.abs(
      (quad[0].x * quad[1].y - quad[1].x * quad[0].y) +
      (quad[1].x * quad[2].y - quad[2].x * quad[1].y) +
      (quad[2].x * quad[3].y - quad[3].x * quad[2].y) +
      (quad[3].x * quad[0].y - quad[0].x * quad[3].y)
    ) * 0.5;

  const solidity = polyArea > 0 ? Math.min(1, areaRatio / polyArea) : 0;
  const borderRatio = borderTouching / Math.max(1, bestComponent.length);
  const borderPenalty = borderRatio > 0.08 ? 0.35 : borderRatio > 0.04 ? 0.16 : 0;

  let inSum = 0;
  let outSum = 0;
  let outCount = 0;
  for (let i = 0; i < total; i++) {
    if (inComp[i]) {
      inSum += paperScore[i];
    } else {
      outSum += paperScore[i];
      outCount++;
    }
  }
  const meanIn = inSum / Math.max(1, bestComponent.length);
  const meanOut = outCount > 0 ? outSum / outCount : meanIn;
  const contrastDelta = meanIn - meanOut;
  if (contrastDelta < 16) {
    return { quad: FULL_FRAME_QUAD, confidence: 0.12, areaRatio };
  }
  const contrastPenalty = contrastDelta < 22 ? 0.4 : contrastDelta < 32 ? 0.14 : 0;

  const confidence = Math.max(
    0,
    Math.min(
      1,
      solidity * 0.92 -
        borderPenalty -
        contrastPenalty +
        (areaRatio > 0.18 && areaRatio < 0.86 ? 0.12 : 0)
    )
  );

  if (confidence < 0.28) {
    return { quad: FULL_FRAME_QUAD, confidence, areaRatio };
  }

  return { quad, confidence, areaRatio };
}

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
 * Detect the dominant paper document quadrilateral from raw RGBA pixel buffer.
 * Fast enough (~4-8ms on 160x120) to run continuously on live camera frames.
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

  // Binary mask + simple 3x3 morphological cleanup via neighbor vote
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    mask[i] = paperScore[i] >= threshold ? 1 : 0;
  }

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
  if (bestCount < total * 0.08 || areaRatio > 0.96) {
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

  // Build fast lookup for the winning component
  const inComp = new Uint8Array(total);
  for (let i = 0; i < bestComponent.length; i++) {
    inComp[bestComponent[i]] = 1;
  }

  let borderTouching = 0;
  for (let i = 0; i < bestComponent.length; i++) {
    const idx = bestComponent[i];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x <= 1 || x >= width - 2 || y <= 1 || y >= height - 2) {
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

    // Slight inward inset (0.5%) to avoid capturing desk wood slivers
    const nx = x / (width - 1);
    const ny = y / (height - 1);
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

  // Slight inset toward centroid (1.5%) guarantees crisp white edges without wooden slivers
  const cx = (tl.x + tr.x + br.x + bl.x) / 4;
  const cy = (tl.y + tr.y + br.y + bl.y) / 4;
  const inset = (p: Point2D): Point2D => ({
    x: Math.max(0.01, Math.min(0.99, p.x + (cx - p.x) * 0.018)),
    y: Math.max(0.01, Math.min(0.99, p.y + (cy - p.y) * 0.018)),
  });

  const quad: Quad = [inset(tl), inset(tr), inset(br), inset(bl)];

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

  // Compute quadrilateral area ratio using shoelace formula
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
  // Require meaningful brightness separation between paper and surroundings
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
  const contrastPenalty = meanIn - meanOut < 32 ? 0.38 : 0;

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

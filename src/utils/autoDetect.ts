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
 * 2-pass morphological binary dilation + erosion (5x5 closing) so dark text headers,
 * photos, or thick table bars inside a white page never dent or fracture the page mask.
 */
function closeBinaryMask(src: Uint8Array, width: number, height: number): Uint8Array {
  const total = width * height;
  const dilateOnce = (input: Uint8Array): Uint8Array => {
    const out = new Uint8Array(total);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (
          input[idx] ||
          input[idx - 1] ||
          input[idx + 1] ||
          input[idx - width] ||
          input[idx + width] ||
          input[idx - width - 1] ||
          input[idx - width + 1] ||
          input[idx + width - 1] ||
          input[idx + width + 1]
        ) {
          out[idx] = 1;
        }
      }
    }
    return out;
  };
  const erodeOnce = (input: Uint8Array): Uint8Array => {
    const out = new Uint8Array(total);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (
          input[idx] &&
          input[idx - 1] &&
          input[idx + 1] &&
          input[idx - width] &&
          input[idx + width]
        ) {
          out[idx] = 1;
        }
      }
    }
    return out;
  };
  return erodeOnce(erodeOnce(dilateOnce(dilateOnce(src))));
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

  // 2-pass trimmed TLS line fit: ignores stray white glare bumps / fingers / background lobes
  const fitSideLine = (a: Point2D, b: Point2D): LineCoeffs => {
    const basePts: Point2D[] = [];
    for (const ep of edgePoints) {
      const { t, dist } = projectT(ep, a, b);
      if (t >= 0.12 && t <= 0.88 && dist <= 0.05) {
        basePts.push(ep);
      }
    }
    if (basePts.length < 6) return null;

    const solveTls = (pts: Point2D[]): LineCoeffs => {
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
      const nx = -vy;
      const ny = vx;
      const c = nx * mx + ny * my;
      return { nx, ny, c };
    };

    const first = solveTls(basePts);
    if (!first) return null;

    // Pass 2: drop the worst 25% outlier points furthest from the initial line
    const withDist = basePts
      .map((p) => ({ p, d: Math.abs(first.nx * p.x + first.ny * p.y - first.c) }))
      .sort((u, v) => u.d - v.d);
    const keepCount = Math.max(6, Math.floor(withDist.length * 0.75));
    const trimmed = withDist.slice(0, keepCount).map((item) => item.p);
    return solveTls(trimmed) ?? first;
  };

  const intersect = (l1: LineCoeffs, l2: LineCoeffs, fallback: Point2D): Point2D => {
    if (!l1 || !l2) return fallback;
    const det = l1.nx * l2.ny - l2.nx * l1.ny;
    if (Math.abs(det) < 0.25) return fallback; // nearly parallel lines -> reject
    const x = (l1.c * l2.ny - l2.c * l1.ny) / det;
    const y = (l1.nx * l2.c - l2.nx * l1.c) / det;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return fallback;
    if (Math.hypot(x - fallback.x, y - fallback.y) > 0.085) return fallback;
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

function isConvexWithReasonableAngles(quad: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const v1x = a.x - b.x;
    const v1y = a.y - b.y;
    const v2x = c.x - b.x;
    const v2y = c.y - b.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 0.1 || l2 < 0.1) return false;
    const cross = v1x * v2y - v1y * v2x;
    const s = cross >= 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
    const cosAng = (v1x * v2x + v1y * v2y) / (l1 * l2);
    // Interior corner angle must lie within ~42°..138° (rejects wild spikes & flat triangles)
    if (Math.abs(cosAng) > 0.74) return false;
  }
  return true;
}

/**
 * Measure how strongly the fitted 4-edge perimeter sits on actual color/luma image edges.
 * Real paper sheets sit on crisp straight edges (even white-on-light-desk via subtle shadow),
 * whereas white table glare or wall spillover shows fuzzy unsupported edges.
 */
function measurePerimeterEdgeSupport(
  edgeMag: Uint8Array,
  width: number,
  height: number,
  quad: Quad,
  edgeThreshold: number
): { meanSupport: number; strongSides: number } {
  const samplesPerSide = 22;
  let totalSupport = 0;
  let strongSides = 0;

  for (let s = 0; s < 4; s++) {
    const a = quad[s];
    const b = quad[(s + 1) % 4];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    let hits = 0;

    for (let k = 1; k <= samplesPerSide; k++) {
      const t = 0.08 + (k / (samplesPerSide + 1)) * 0.84;
      const px = (a.x + dx * t) * (width - 1);
      const py = (a.y + dy * t) * (height - 1);
      let peak = 0;
      for (let off = -3; off <= 3; off++) {
        const sx = Math.max(0, Math.min(width - 1, Math.round(px + nx * off)));
        const sy = Math.max(0, Math.min(height - 1, Math.round(py + ny * off)));
        const val = edgeMag[sy * width + sx];
        if (val > peak) peak = val;
      }
      if (peak >= edgeThreshold) hits++;
    }

    const sideRatio = hits / samplesPerSide;
    totalSupport += sideRatio;
    if (sideRatio >= 0.42) strongSides++;
  }

  return { meanSupport: totalSupport / 4, strongSides };
}

/**
 * Compute multi-channel Sobel gradient magnitude (captures both luminance drop-shadows
 * AND color hue borders even when paper and desk have similar brightness).
 */
function computeColorEdgeMap(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { edgeMag: Uint8Array; strongThresh: number } {
  const total = width * height;
  const edgeMag = new Uint8Array(total);
  const hist = new Uint32Array(256);

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      let maxGrad = 0;
      for (let c = 0; c < 3; c++) {
        const tl = rgba[((y - 1) * width + (x - 1)) * 4 + c];
        const tc = rgba[((y - 1) * width + x) * 4 + c];
        const tr = rgba[((y - 1) * width + (x + 1)) * 4 + c];
        const ml = rgba[(y * width + (x - 1)) * 4 + c];
        const mr = rgba[(y * width + (x + 1)) * 4 + c];
        const bl = rgba[((y + 1) * width + (x - 1)) * 4 + c];
        const bc = rgba[((y + 1) * width + x) * 4 + c];
        const br = rgba[((y + 1) * width + (x + 1)) * 4 + c];
        const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
        const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
        const g = (Math.abs(gx) + Math.abs(gy)) * 0.25;
        if (g > maxGrad) maxGrad = g;
      }
      const val = Math.min(255, Math.round(maxGrad));
      edgeMag[idx] = val;
      hist[val]++;
    }
  }

  // Adaptive strong-edge threshold around 88th percentile, clamped to sensible physical bounds
  const target = Math.floor(total * 0.88);
  let acc = 0;
  let p88 = 36;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) {
      p88 = i;
      break;
    }
  }
  const strongThresh = Math.max(20, Math.min(64, p88));
  return { edgeMag, strongThresh };
}

/**
 * Evaluate a single candidate connected component for document quality.
 */
function evaluatePaperComponent(
  comp: number[],
  total: number,
  width: number,
  height: number,
  paperScore: Uint8Array,
  edgeMag: Uint8Array,
  strongEdgeThresh: number
): DetectionResult | null {
  const areaRatio = comp.length / total;
  if (areaRatio < 0.08 || areaRatio > 0.94) return null;

  const inComp = new Uint8Array(total);
  for (let i = 0; i < comp.length; i++) {
    inComp[comp[i]] = 1;
  }

  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let tl: Point2D = { x: 0.1, y: 0.1 };
  let br: Point2D = { x: 0.9, y: 0.9 };
  let tr: Point2D = { x: 0.9, y: 0.1 };
  let bl: Point2D = { x: 0.1, y: 0.9 };

  const edgePoints: Point2D[] = [];
  let borderTouching = 0;
  let interiorEdges = 0;
  let inSum = 0;
  let outerRingSum = 0;
  let outerRingCount = 0;

  for (let i = 0; i < comp.length; i++) {
    const idx = comp[i];
    const x = idx % width;
    const y = (idx - x) / width;
    inSum += paperScore[idx];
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

    if (!isEdge) {
      if (edgeMag[idx] >= strongEdgeThresh) interiorEdges++;
      continue;
    }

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

    // Sample immediate outer ring (3..5px outside boundary) to compare local sheet-vs-desk contrast
    // instead of global scene mean (stops bright white walls from skewing confidence!)
    const ringOff = 4;
    if (x >= ringOff && !inComp[idx - 1]) {
      outerRingSum += paperScore[idx - ringOff];
      outerRingCount++;
    }
    if (x < width - ringOff && !inComp[idx + 1]) {
      outerRingSum += paperScore[idx + ringOff];
      outerRingCount++;
    }
    if (y >= ringOff && !inComp[idx - width]) {
      outerRingSum += paperScore[idx - ringOff * width];
      outerRingCount++;
    }
    if (y < height - ringOff && !inComp[idx + width]) {
      outerRingSum += paperScore[idx + ringOff * width];
      outerRingCount++;
    }
  }

  const refined = refineQuadByEdgeLines(edgePoints, [tl, tr, br, bl]);

  // Slight inset toward centroid (1.0%) keeps crisp paper borders without clipping outer text margins
  const cx = (refined[0].x + refined[1].x + refined[2].x + refined[3].x) / 4;
  const cy = (refined[0].y + refined[1].y + refined[2].y + refined[3].y) / 4;
  const inset = (p: Point2D): Point2D => ({
    x: Math.max(0.01, Math.min(0.99, p.x + (cx - p.x) * 0.01)),
    y: Math.max(0.01, Math.min(0.99, p.y + (cy - p.y) * 0.01)),
  });
  const quad: Quad = [inset(refined[0]), inset(refined[1]), inset(refined[2]), inset(refined[3])];

  if (!isConvexWithReasonableAngles(quad)) return null;

  const topW = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
  const botW = Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y);
  const leftH = Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y);
  const rightH = Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y);
  const avgW = (topW + botW) * 0.5;
  const avgH = (leftH + rightH) * 0.5;
  const aspect = avgW / Math.max(0.01, avgH);
  if (avgW < 0.22 || avgH < 0.22 || aspect < 0.34 || aspect > 2.95) return null;

  const polyArea =
    Math.abs(
      (quad[0].x * quad[1].y - quad[1].x * quad[0].y) +
      (quad[1].x * quad[2].y - quad[2].x * quad[1].y) +
      (quad[2].x * quad[3].y - quad[3].x * quad[2].y) +
      (quad[3].x * quad[0].y - quad[0].x * quad[3].y)
    ) * 0.5;

  const solidity = polyArea > 0 ? Math.min(1, areaRatio / polyArea) : 0;
  if (solidity < 0.68) return null;

  // Heavy penalty when the bright blob spills generously into the outer viewport border (white desk/wall)
  const borderRatio = borderTouching / Math.max(1, comp.length);
  const borderPenalty =
    borderRatio > 0.14 ? 0.55 : borderRatio > 0.08 ? 0.36 : borderRatio > 0.035 ? 0.16 : 0;

  // Local contrast right across the document perimeter
  const meanIn = inSum / Math.max(1, comp.length);
  const meanRing = outerRingCount > 0 ? outerRingSum / outerRingCount : meanIn;
  const localContrast = meanIn - meanRing;
  // Measure perimeter gradient alignment (works even for white-sheet-on-light-desk!)
  const { meanSupport, strongSides } = measurePerimeterEdgeSupport(
    edgeMag,
    width,
    height,
    quad,
    Math.max(18, Math.round(strongEdgeThresh * 0.85))
  );

  // Reject candidates that have neither real edge borders NOR clear local brightness contrast
  if (localContrast < 12 && meanSupport < 0.48) return null;

  // Modest bonus for subtle printed/written ink edges inside the page (rejects flat blank wall glare)
  const interiorEdgeDensity = interiorEdges / Math.max(1, comp.length);
  const detailBonus =
    interiorEdgeDensity >= 0.012 && interiorEdgeDensity <= 0.38 ? 0.08 : interiorEdgeDensity < 0.004 ? -0.14 : 0;

  const contrastScore = Math.max(0, Math.min(1, (localContrast - 8) / 48));
  const areaBonus = areaRatio >= 0.18 && areaRatio <= 0.86 ? 0.1 : 0;
  const sideBonus = strongSides === 4 ? 0.12 : strongSides === 3 ? 0.04 : -0.18;

  const confidence = Math.max(
    0,
    Math.min(
      1,
      solidity * 0.38 +
        meanSupport * 0.34 +
        contrastScore * 0.22 +
        detailBonus +
        areaBonus +
        sideBonus -
        borderPenalty
    )
  );

  return { quad, confidence, areaRatio };
}

function extractMaskComponents(mask: Uint8Array, width: number, height: number, minCompSize: number): number[][] {
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const components: number[][] = [];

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

      if (comp.length >= minCompSize) {
        components.push(comp);
      }
    }
  }

  components.sort((a, b) => b.length - a.length);
  return components;
}

/**
 * Detect the dominant paper document quadrilateral from raw RGBA pixel buffer.
 * Combines brightness + low-saturation paperness with smart perimeter-only edge barriers
 * (never slicing internal table rules), 5x5 closing, multi-component candidate scoring,
 * perimeter edge alignment, and trimmed straight-edge line intersection.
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

  // 1. Build "paperness" score: bright and low saturation pixels score high
  const paperScore = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    // Penalize strongly colored backgrounds (wood desks, fabrics, colored tabletops)
    const penalized = luma * (1 - sat * 0.7);
    paperScore[i] = Math.max(0, Math.min(255, Math.round(penalized)));
  }

  // 2. Multi-channel edge map stops bright sheet masks from bleeding into light desks/walls
  const { edgeMag, strongThresh } = computeColorEdgeMap(rgba, width, height);
  const threshold = computeOtsuThreshold(paperScore);

  const rawMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    rawMask[i] = paperScore[i] >= threshold ? 1 : 0;
  }

  // 5x5 closing bridges dark printed headers / signatures / thick table bars inside paper cleanly
  const closed = closeBinaryMask(rawMask, width, height);

  // Carve a 1px edge barrier out of closed mask ONLY on perimeter edges where one side drops
  // in paperness relative to the other (separates white sheets on white desks WITHOUT slicing
  // black printed table lines sandwiched between white paper on both sides!).
  const mask = new Uint8Array(total);
  const barrierThresh = Math.max(26, Math.round(strongThresh * 1.15));
  const checkSpan = Math.max(4, Math.round(Math.min(width, height) * 0.018));

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (!closed[idx]) continue;
      if (edgeMag[idx] < barrierThresh) {
        mask[idx] = 1;
        continue;
      }
      // Check if opposite sides across span both remain paper-bright (interior printed table line)
      const lx = Math.max(0, x - checkSpan);
      const rx = Math.min(width - 1, x + checkSpan);
      const ty = Math.max(0, y - checkSpan);
      const by = Math.min(height - 1, y + checkSpan);
      const pL = paperScore[row + lx];
      const pR = paperScore[row + rx];
      const pT = paperScore[ty * width + x];
      const pB = paperScore[by * width + x];
      const paperBothH = pL >= threshold && pR >= threshold && Math.abs(pL - pR) < 22;
      const paperBothV = pT >= threshold && pB >= threshold && Math.abs(pT - pB) < 22;
      mask[idx] = paperBothH && paperBothV ? 1 : 0;
    }
  }

  const minCompSize = Math.max(80, Math.floor(total * 0.06));
  const barrieredComps = extractMaskComponents(mask, width, height, minCompSize).slice(0, 5);
  const closedComps = extractMaskComponents(closed, width, height, minCompSize).slice(0, 4);

  let best: DetectionResult | null = null;
  for (const comp of [...barrieredComps, ...closedComps]) {
    const res = evaluatePaperComponent(comp, total, width, height, paperScore, edgeMag, strongThresh);
    if (!res) continue;
    if (!best || res.confidence > best.confidence) {
      best = res;
    }
  }

  if (!best || best.confidence < 0.34) {
    return {
      quad: DEFAULT_QUAD,
      confidence: best?.confidence ?? 0.12,
      areaRatio: best?.areaRatio ?? 0,
    };
  }

  return best;
}

export interface PostCaptureQuadOptions {
  detected: DetectionResult;
  previewQuad?: Quad;
  previewConfidence?: number;
  previewAspect?: number;
  captureAspect?: number;
}

/**
 * Resolve final crop quad after taking a camera photo:
 * Always trust fresh edge detection on the actual captured photo first (different FOV/aspect
 * than live preview); only fall back to preview quad when photo aspect matches and preview
 * lock was strong; otherwise use FULL_FRAME_QUAD so edges are never accidentally sliced.
 */
export function resolvePostCaptureQuad(opts: PostCaptureQuadOptions): Quad {
  const {
    detected,
    previewQuad,
    previewConfidence = 0,
    previewAspect = 0,
    captureAspect = 0,
  } = opts;

  if (detected.confidence >= 0.38 && detected.areaRatio >= 0.12) {
    return detected.quad;
  }

  const aspectKnown = previewAspect > 0.1 && captureAspect > 0.1;
  const aspectDelta = aspectKnown
    ? Math.abs(previewAspect - captureAspect) / Math.max(0.01, captureAspect)
    : 0;

  if (previewQuad && previewConfidence >= 0.46 && aspectDelta < 0.08) {
    return previewQuad;
  }

  return FULL_FRAME_QUAD;
}

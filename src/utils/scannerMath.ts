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
    // Crisp high-contrast monochrome print curve that erases creases completely
    const t = clamp((luma - 122) / (206 - 122), 0, 1);
    const smooth = t * t * (3 - 2 * t);
    const out = Math.round(smooth > 0.68 ? 255 : smooth * 224);
    return [out, out, out];
  }

  // 'auto' ("Original") look: preserve authentic colors & crisp ink while snapping
  // low-saturation grey shadows/folds/creases seamlessly to spotless pure white (#FFFFFF).
  const maxC = Math.max(nr, ng, nb);
  const minC = Math.min(nr, ng, nb);
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

  let whiteSnap = 0;
  if (sat < 0.16 && luma > 196) {
    // Aggressively bleach low-saturation paper folds & subtle creases to pure white
    whiteSnap = clamp((luma - 196) / 30, 0, 1);
  } else if (luma > 224) {
    whiteSnap = clamp((luma - 224) / 28, 0, 1);
  }

  const inkDeepen = luma < 180 ? 0.66 + (luma / 180) * 0.34 : 1;
  const satBoost = luma < 216 ? 1.14 : 0.65;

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
 * Normalize an AI-generated French category tag cleanly, falling back to 'Autre' if empty or generic.
 */
export function normalizeCategoryTag(raw: unknown): string {
  if (typeof raw !== 'string') return 'Autre';
  const cleaned = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 28);
  if (!cleaned) return 'Autre';
  const lower = cleaned.toLowerCase();
  if (lower === 'inconnu' || lower === 'non classe' || lower === 'non classé' || lower === 'divers' || lower === 'other') {
    return 'Autre';
  }
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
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

import type { OcrBlock } from '../types';

export interface OcrCoverageReport {
  isComplete: boolean;
  blockCount: number;
  blockWordCount: number;
  ocrWordCount: number;
  ocrLineCount: number;
  coverageRatio: number;
  shouldRetryStronger: boolean;
  reason: 'ok' | 'empty' | 'missing_blocks' | 'low_block_coverage' | 'too_few_lines';
}

export interface UncoveredInkBand {
  box: [number, number, number, number]; // normalized [ymin, xmin, ymax, xmax] 0..1000
  inkRatio: number;
  heightRatio: number;
}

export interface UncoveredInkReport {
  uncoveredRatio: number;
  bands: UncoveredInkBand[];
}

export interface UncoveredInkRegion {
  box: [number, number, number, number]; // normalized [ymin, xmin, ymax, xmax] 0..1000
  inkScore: number;
  areaRatio: number;
  cellCount: number;
}

export interface UncoveredInkGridReport {
  uncoveredRatio: number;
  totalTextCells: number;
  uncoveredTextCells: number;
  regions: UncoveredInkRegion[];
}

function normalizeWords(input: string): string[] {
  const spaced = input
    .toLowerCase()
    .replace(/\*\*/g, '')
    // Separate CJK ideographs / Japanese kana so dense CJK lines without spaces are measured character-by-character
    .replace(/([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/gu, ' $1 ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!spaced) return [];
  return spaced
    .split(/\s+/)
    .filter((w) => w.length >= 2 || /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u.test(w));
}

function normalizeBlockText(input: string): string {
  return input
    .toLowerCase()
    .replace(/\*\*/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function stripOcrBoldMarkers(text: string): string {
  return text.replace(/\*\*/g, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Filter and clamp raw OCR blocks returned by vision models, removing
 * empty text or degenerate zero-area/inverted bounding boxes.
 */
export function sanitizeOcrBlocks(rawBlocks: unknown[]): OcrBlock[] {
  if (!Array.isArray(rawBlocks)) return [];
  const result: OcrBlock[] = [];
  for (const item of rawBlocks) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    const rawText = typeof b.text === 'string' ? b.text.trim() : '';
    const cleanText = stripOcrBoldMarkers(rawText);
    if (!cleanText) continue;

    if (!Array.isArray(b.box) || b.box.length !== 4) continue;
    const coords = b.box.map((v) => Number(v));
    if (coords.some((n) => !Number.isFinite(n))) continue;

    let [ymin, xmin, ymax, xmax] = coords;
    // Normalize 0..1 float boxes if a model ignored the 0..1000 instruction
    const maxVal = Math.max(Math.abs(ymin), Math.abs(xmin), Math.abs(ymax), Math.abs(xmax));
    if (maxVal > 0 && maxVal <= 1.2) {
      ymin *= 1000;
      xmin *= 1000;
      ymax *= 1000;
      xmax *= 1000;
    }

    ymin = Math.max(0, Math.min(1000, Math.round(ymin)));
    xmin = Math.max(0, Math.min(1000, Math.round(xmin)));
    ymax = Math.max(0, Math.min(1000, Math.round(ymax)));
    xmax = Math.max(0, Math.min(1000, Math.round(xmax)));

    if (ymax <= ymin + 1 || xmax <= xmin + 1) continue;

    const align = b.align === 'center' || b.align === 'right' ? b.align : 'left';
    const fontStyle = b.fontStyle === 'serif' || b.fontStyle === 'mono' ? b.fontStyle : 'sans';
    const weight =
      b.weight === 'bold' || b.weight === 'semibold' || b.weight === 'medium'
        ? b.weight
        : b.bold
        ? 'bold'
        : 'normal';
    const angleRaw = Number(b.angleDeg);
    const angleDeg =
      Number.isFinite(angleRaw) && Math.abs(angleRaw) >= 1.2
        ? Math.max(-45, Math.min(45, Math.round(angleRaw * 10) / 10))
        : 0;

    result.push({
      text: cleanText,
      ...(rawText !== cleanText ? { formattedText: rawText } : {}),
      box: [ymin, xmin, ymax, xmax],
      bold: Boolean(b.bold || weight === 'bold'),
      italic: Boolean(b.italic),
      underline: Boolean(b.underline),
      fontStyle,
      weight,
      align,
      angleDeg,
    });
  }
  return result;
}

/**
 * Measure whether the geometric `blocks` array faithfully covers the full `ocrText`.
 * Detects common lite-model failures where `ocrText` contains the whole document
 * but `blocks` stops halfway through or is missing.
 */
export function assessOcrCoverage(
  blocks: readonly OcrBlock[],
  ocrText: string
): OcrCoverageReport {
  const safeBlocks = Array.isArray(blocks) ? blocks : [];
  const blockText = safeBlocks.map((b) => b.text).join(' ');
  const blockWords = normalizeWords(blockText);
  const ocrWords = normalizeWords(ocrText || '');
  const ocrLines = (ocrText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 2);

  if (safeBlocks.length === 0 && ocrWords.length === 0) {
    return {
      isComplete: false,
      blockCount: 0,
      blockWordCount: 0,
      ocrWordCount: 0,
      ocrLineCount: 0,
      coverageRatio: 0,
      shouldRetryStronger: true,
      reason: 'empty',
    };
  }

  if (safeBlocks.length === 0 && ocrWords.length > 0) {
    return {
      isComplete: false,
      blockCount: 0,
      blockWordCount: 0,
      ocrWordCount: ocrWords.length,
      ocrLineCount: ocrLines.length,
      coverageRatio: 0,
      shouldRetryStronger: true,
      reason: 'missing_blocks',
    };
  }

  // Count how many ocrText words appear in blockWords (multiset aware for repeated words)
  const blockFreq = new Map<string, number>();
  for (const w of blockWords) {
    blockFreq.set(w, (blockFreq.get(w) ?? 0) + 1);
  }
  let matchedWords = 0;
  for (const w of ocrWords) {
    const avail = blockFreq.get(w) ?? 0;
    if (avail > 0) {
      matchedWords++;
      blockFreq.set(w, avail - 1);
    }
  }

  const coverageRatio =
    ocrWords.length > 0 ? matchedWords / ocrWords.length : blockWords.length > 0 ? 1 : 0;

  // Noticeable word deficit: e.g. ocrText has 16+ words and blocks missed >22% of them
  if (ocrWords.length >= 12 && coverageRatio < 0.78) {
    return {
      isComplete: false,
      blockCount: safeBlocks.length,
      blockWordCount: blockWords.length,
      ocrWordCount: ocrWords.length,
      ocrLineCount: ocrLines.length,
      coverageRatio,
      shouldRetryStronger: true,
      reason: 'low_block_coverage',
    };
  }

  // Noticeable line-count deficit: e.g. ocrText has 10 lines while blocks only emitted 5
  if (ocrLines.length >= 6 && safeBlocks.length < Math.floor(ocrLines.length * 0.65)) {
    return {
      isComplete: false,
      blockCount: safeBlocks.length,
      blockWordCount: blockWords.length,
      ocrWordCount: ocrWords.length,
      ocrLineCount: ocrLines.length,
      coverageRatio,
      shouldRetryStronger: true,
      reason: 'too_few_lines',
    };
  }

  return {
    isComplete: true,
    blockCount: safeBlocks.length,
    blockWordCount: blockWords.length,
    ocrWordCount: ocrWords.length,
    ocrLineCount: ocrLines.length,
    coverageRatio,
    shouldRetryStronger: false,
    reason: 'ok',
  };
}

function boxIoU(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

function boxOverlapMin(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / Math.min(areaA, areaB);
}

function textSimilarity(a: string, b: string): number {
  const na = normalizeBlockText(a);
  const nb = normalizeBlockText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  }
  const wa = new Set(na.split(' ').filter(Boolean));
  const wb = new Set(nb.split(' ').filter(Boolean));
  let inter = 0;
  for (const w of wa) {
    if (wb.has(w)) inter++;
  }
  const union = wa.size + wb.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Check if a candidate OCR box merges multiple visually distinct single-line blocks.
 */
function findSplitChildrenIndices(
  parent: OcrBlock,
  others: readonly OcrBlock[]
): number[] {
  const parentH = Math.max(1, parent.box[2] - parent.box[0]);
  const children: number[] = [];
  for (let i = 0; i < others.length; i++) {
    const c = others[i];
    if (!c?.box || c.box.length !== 4) continue;
    const ch = Math.max(1, c.box[2] - c.box[0]);
    if (ch >= parentH * 0.72) continue;
    const ovMin = boxOverlapMin(parent.box, c.box);
    if (ovMin >= 0.55) {
      children.push(i);
    }
  }
  if (children.length < 2) return [];
  // Ensure at least two children occupy clearly distinct vertical rows (not duplicate overlapping boxes)
  let distinctRows = 1;
  const sorted = children
    .map((idx) => others[idx])
    .sort((a, b) => (a.box[0] + a.box[2]) / 2 - (b.box[0] + b.box[2]) / 2);
  let lastCy = (sorted[0].box[0] + sorted[0].box[2]) / 2;
  for (let k = 1; k < sorted.length; k++) {
    const cy = (sorted[k].box[0] + sorted[k].box[2]) / 2;
    const minH = Math.max(8, Math.min(sorted[k - 1].box[2] - sorted[k - 1].box[0], sorted[k].box[2] - sorted[k].box[0]));
    if (cy - lastCy >= minH * 0.55) {
      distinctRows++;
      lastCy = cy;
    }
  }
  return distinctRows >= 2 ? children : [];
}

/**
 * Detect whether a set of blocks cleanly splits into two side-by-side columns
 * (e.g. facing book pages or bilingual split screenshot) so reading order stays
 * Left column top-to-bottom -> Right column top-to-bottom instead of interleaving.
 */
function sortBlocksInReadingOrder(blocks: OcrBlock[]): OcrBlock[] {
  if (blocks.length < 4) {
    return blocks.sort((a, b) => {
      const rowTol = Math.max(10, Math.min(a.box[2] - a.box[0], b.box[2] - b.box[0]) * 0.5);
      if (Math.abs(a.box[0] - b.box[0]) > rowTol) return a.box[0] - b.box[0];
      return a.box[1] - b.box[1];
    });
  }

  // Test for a clear vertical split around x in [330..620] where very few blocks cross the divider
  let bestSplit = -1;
  let bestScore = 0;
  for (let splitX = 340; splitX <= 620; splitX += 20) {
    let leftCount = 0;
    let rightCount = 0;
    let crossing = 0;
    for (const b of blocks) {
      if (b.box[3] <= splitX + 12) leftCount++;
      else if (b.box[1] >= splitX - 12) rightCount++;
      else crossing++;
    }
    if (leftCount >= 3 && rightCount >= 3 && crossing <= Math.max(1, Math.floor(blocks.length * 0.08))) {
      const balance = Math.min(leftCount, rightCount);
      if (balance > bestScore) {
        bestScore = balance;
        bestSplit = splitX;
      }
    }
  }

  const cmpRow = (a: OcrBlock, b: OcrBlock) => {
    const rowTol = Math.max(10, Math.min(a.box[2] - a.box[0], b.box[2] - b.box[0]) * 0.5);
    if (Math.abs(a.box[0] - b.box[0]) > rowTol) return a.box[0] - b.box[0];
    return a.box[1] - b.box[1];
  };

  if (bestSplit > 0) {
    const left = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 < bestSplit).sort(cmpRow);
    const right = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 >= bestSplit).sort(cmpRow);
    return [...left, ...right];
  }
  return blocks.sort(cmpRow);
}

/**
 * Merge two sets of OCR blocks, keeping the richer block on overlapping duplicates,
 * preferring split single-line blocks over merged multi-line blobs, and preserving
 * newly discovered missed lines in column-aware reading order.
 */
export function mergeAndDedupeOcrBlocks(
  primary: readonly OcrBlock[],
  secondary: readonly OcrBlock[]
): OcrBlock[] {
  let merged: OcrBlock[] = primary.map((b) => ({ ...b, box: [...b.box] as [number, number, number, number] }));

  // First, drop any primary block that clearly merges 2+ distinct secondary single-line blocks
  if (secondary.length >= 2 && merged.length > 0) {
    merged = merged.filter((p) => findSplitChildrenIndices(p, secondary).length < 2);
  }

  for (const cand of secondary) {
    if (!cand?.text?.trim() || !Array.isArray(cand.box) || cand.box.length !== 4) continue;
    // Skip secondary candidate if merged already holds 2+ distinct single-line blocks inside it
    if (findSplitChildrenIndices(cand, merged).length >= 2) continue;

    let dupIdx = -1;
    for (let i = 0; i < merged.length; i++) {
      const existing = merged[i];
      const iou = boxIoU(existing.box, cand.box);
      const ovMin = boxOverlapMin(existing.box, cand.box);
      const sim = textSimilarity(existing.text, cand.text);
      const sameLineCenter =
        Math.abs((existing.box[0] + existing.box[2]) / 2 - (cand.box[0] + cand.box[2]) / 2) <
        Math.max(12, Math.min(existing.box[2] - existing.box[0], cand.box[2] - cand.box[0]) * 0.55);

      if (
        iou >= 0.42 ||
        (ovMin >= 0.65 && sim >= 0.35) ||
        (sameLineCenter && sim >= 0.72 && Math.min(existing.box[3], cand.box[3]) > Math.max(existing.box[1], cand.box[1]))
      ) {
        dupIdx = i;
        break;
      }
    }

    if (dupIdx === -1) {
      merged.push({ ...cand, box: [...cand.box] as [number, number, number, number] });
    } else {
      // Keep the block with strictly richer text content when replacing a truncated duplicate,
      // and union the box slightly if one pass clipped an edge of the same line.
      const existing = merged[dupIdx];
      const existingLen = normalizeBlockText(existing.text).length;
      const candLen = normalizeBlockText(cand.text).length;
      const sim = textSimilarity(existing.text, cand.text);
      if (candLen > existingLen + 3) {
        merged[dupIdx] = {
          ...cand,
          box:
            sim >= 0.55
              ? [
                  Math.min(existing.box[0], cand.box[0]),
                  Math.min(existing.box[1], cand.box[1]),
                  Math.max(existing.box[2], cand.box[2]),
                  Math.max(existing.box[3], cand.box[3]),
                ]
              : ([...cand.box] as [number, number, number, number]),
        };
      }
    }
  }

  return sortBlocksInReadingOrder(merged);
}

/**
 * Pick the strictly more complete OCR result between two model passes,
 * optionally merging missed unique lines from the secondary pass.
 */
export function pickRicherOcrResult<
  T extends { blocks: OcrBlock[]; ocrText: string }
>(primary: T, secondary: T): T {
  const score = (res: { blocks: OcrBlock[]; ocrText: string }) => {
    const cov = assessOcrCoverage(res.blocks, res.ocrText);
    const words = cov.blockWordCount;
    const textWords = cov.ocrWordCount;
    return words * 2.2 + res.blocks.length * 4 + textWords * 0.8 + (cov.isComplete ? 12 : 0);
  };

  const pScore = score(primary);
  const sScore = score(secondary);
  const winner = sScore > pScore ? secondary : primary;
  const loser = sScore > pScore ? primary : secondary;

  const mergedBlocks = mergeAndDedupeOcrBlocks(winner.blocks, loser.blocks);
  const winnerText = winner.ocrText?.trim() || '';
  const loserText = loser.ocrText?.trim() || '';
  const mergedText =
    normalizeWords(mergedBlocks.map((b) => b.text).join(' ')).length >
    normalizeWords(winnerText).length + 3
      ? mergedBlocks.map((b) => b.text).join('\n')
      : winnerText || loserText || mergedBlocks.map((b) => b.text).join('\n');

  return {
    ...winner,
    blocks: mergedBlocks,
    ocrText: mergedText,
  };
}

/**
 * Remap a bounding box detected inside a cropped region back into full-page
 * normalized 0..1000 coordinates.
 */
export function remapCroppedBoxToFullPage(
  box: [number, number, number, number],
  cropBox: [number, number, number, number]
): [number, number, number, number] {
  const [cy0, cx0, cy1, cx1] = cropBox;
  const cw = Math.max(1, cx1 - cx0);
  const ch = Math.max(1, cy1 - cy0);
  const ymin = Math.max(0, Math.min(1000, Math.round(cy0 + (box[0] / 1000) * ch)));
  const xmin = Math.max(0, Math.min(1000, Math.round(cx0 + (box[1] / 1000) * cw)));
  const ymax = Math.max(ymin + 2, Math.min(1000, Math.round(cy0 + (box[2] / 1000) * ch)));
  const xmax = Math.max(xmin + 2, Math.min(1000, Math.round(cx0 + (box[3] / 1000) * cw)));
  return [ymin, xmin, ymax, xmax];
}

/**
 * Detect substantial horizontal bands containing text-like ink transitions that
 * have ZERO overlapping OCR boxes — catches partial OCR passes (e.g. model stopped
 * halfway down a page or skipped a footer/badge).
 */
export function findUncoveredInkBands(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  blocks: readonly OcrBlock[]
): UncoveredInkReport {
  if (width < 40 || height < 40 || rgba.length < width * height * 4) {
    return { uncoveredRatio: 0, bands: [] };
  }

  // Analyze in 25 horizontal strips (4% height each) inside the interior X range [3%..97%]
  const stripCount = 25;
  const stripH = height / stripCount;
  const xStart = Math.max(1, Math.floor(width * 0.03));
  const xEnd = Math.min(width - 2, Math.ceil(width * 0.97));
  const stepX = Math.max(1, Math.floor((xEnd - xStart) / 180));

  // Estimate global paper brightness (80th percentile)
  const lumSamples: number[] = [];
  const sySample = Math.max(1, Math.floor(height / 36));
  const sxSample = Math.max(1, Math.floor(width / 36));
  for (let y = 0; y < height; y += sySample) {
    for (let x = 0; x < width; x += sxSample) {
      const i = (y * width + x) * 4;
      lumSamples.push(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
    }
  }
  lumSamples.sort((a, b) => a - b);
  const paperRef = lumSamples[Math.floor(lumSamples.length * 0.8)] ?? 245;
  const inkThresh = Math.min(208, Math.max(105, paperRef - 42));

  // For each strip, count text-like ink transitions (edge crossings per row) — ignores solid bars/photos
  const stripHasTextInk: boolean[] = new Array(stripCount).fill(false);
  const stripInkScore: number[] = new Array(stripCount).fill(0);
  const stripCovered: boolean[] = new Array(stripCount).fill(false);

  for (let s = 0; s < stripCount; s++) {
    const sy0 = Math.floor(s * stripH);
    const sy1 = Math.min(height - 1, Math.ceil((s + 1) * stripH));
    const normY0 = (s / stripCount) * 1000;
    const normY1 = ((s + 1) / stripCount) * 1000;

    // Covered if any OCR block overlaps vertically by at least 22% of strip height
    for (const b of blocks) {
      if (!b?.box || b.box.length !== 4) continue;
      const ov = Math.min(normY1, b.box[2]) - Math.max(normY0, b.box[0]);
      if (ov >= (normY1 - normY0) * 0.22) {
        stripCovered[s] = true;
        break;
      }
    }

    const rowStep = Math.max(1, Math.floor((sy1 - sy0) / 8));
    let transitionsTotal = 0;
    let darkTotal = 0;
    let sampleTotal = 0;
    let minX = xEnd;
    let maxX = xStart;

    for (let y = sy0; y < sy1; y += rowStep) {
      let prevDark = false;
      let rowTransitions = 0;
      for (let x = xStart; x < xEnd; x += stepX) {
        const i = (y * width + x) * 4;
        const luma = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
        const isDark = luma < inkThresh;
        sampleTotal++;
        if (isDark) {
          darkTotal++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
        if (isDark !== prevDark) {
          rowTransitions++;
          prevDark = isDark;
        }
      }
      // Text lines create multiple light/dark crossings (unlike blank margins or solid dark frames)
      if (rowTransitions >= 6) {
        transitionsTotal += rowTransitions;
      }
    }

    const darkRatio = sampleTotal > 0 ? darkTotal / sampleTotal : 0;
    const avgTransitions = transitionsTotal / Math.max(1, Math.ceil((sy1 - sy0) / rowStep));
    // Must look like printed text: moderate dark ratio (0.8%..62%) AND rich light-dark crossings
    if (darkRatio >= 0.008 && darkRatio <= 0.62 && avgTransitions >= 8) {
      stripHasTextInk[s] = true;
      stripInkScore[s] = Math.min(1, avgTransitions / 28);
    }
  }

  const totalTextStrips = stripHasTextInk.filter(Boolean).length;
  if (totalTextStrips === 0) {
    return { uncoveredRatio: 0, bands: [] };
  }

  // Group contiguous uncovered text-ink strips into normalized crop boxes with vertical padding
  const bands: UncoveredInkBand[] = [];
  let s = 0;
  let uncoveredTextStrips = 0;
  while (s < stripCount) {
    if (!stripHasTextInk[s] || stripCovered[s]) {
      s++;
      continue;
    }
    const start = s;
    let sumScore = 0;
    while (s < stripCount && stripHasTextInk[s] && !stripCovered[s]) {
      sumScore += stripInkScore[s];
      uncoveredTextStrips++;
      s++;
    }
    const count = s - start;
    // Only emit meaningful missed bands (>= 2 strips = 8% of page height)
    if (count >= 2) {
      const padNorm = 35;
      const ymin = Math.max(0, Math.round((start / stripCount) * 1000 - padNorm));
      const ymax = Math.min(1000, Math.round((s / stripCount) * 1000 + padNorm));
      bands.push({
        box: [ymin, 0, ymax, 1000],
        inkRatio: Math.round((sumScore / count) * 100) / 100,
        heightRatio: Math.round(((ymax - ymin) / 1000) * 100) / 100,
      });
    }
  }

  return {
    uncoveredRatio: Math.round((uncoveredTextStrips / totalTextStrips) * 100) / 100,
    bands,
  };
}

/**
 * 2D spatial uncovered-ink grid detector (16×20 cells).
 * Unlike full-width horizontal strip scanning, this catches:
 * - Entire dropped columns / facing pages (e.g. Arabic left page + French right page)
 * - Missing margin notes, stamps, badges, footers
 * - Faint cursive or pencil handwriting blocks with lower contrast
 * - Partially read paragraphs on the left or right side of a page
 */
export function findUncoveredInkRegions(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  blocks: readonly OcrBlock[]
): UncoveredInkGridReport {
  if (width < 60 || height < 60 || rgba.length < width * height * 4) {
    return { uncoveredRatio: 0, totalTextCells: 0, uncoveredTextCells: 0, regions: [] };
  }

  const cols = 16;
  const rows = 20;
  const cellW = width / cols;
  const cellH = height / rows;

  // Estimate per-row paper reference (82nd percentile) to stay resilient to shadows/split pages
  const lumRowRef = new Float32Array(rows);
  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor(r * cellH);
    const y1 = Math.min(height - 1, Math.ceil((r + 1) * cellH));
    const samples: number[] = [];
    const sy = Math.max(1, Math.floor((y1 - y0) / 4));
    const sx = Math.max(1, Math.floor(width / 48));
    for (let y = y0; y < y1; y += sy) {
      for (let x = 0; x < width; x += sx) {
        const i = (y * width + x) * 4;
        samples.push(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
      }
    }
    samples.sort((a, b) => a - b);
    lumRowRef[r] = samples[Math.floor(samples.length * 0.82)] ?? 245;
  }

  const hasInk = new Uint8Array(rows * cols);
  const cellScore = new Float32Array(rows * cols);
  const covered = new Uint8Array(rows * cols);

  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor(r * cellH);
    const y1 = Math.min(height - 1, Math.ceil((r + 1) * cellH));
    const ny0 = (r / rows) * 1000;
    const ny1 = ((r + 1) / rows) * 1000;
    // Lower delta catches pencil / faint handwriting while staying above white JPEG noise
    const inkThresh = Math.min(220, Math.max(115, lumRowRef[r] - 32));

    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const nx0 = (c / cols) * 1000;
      const nx1 = ((c + 1) / cols) * 1000;
      const cellArea = Math.max(1, (nx1 - nx0) * (ny1 - ny0));

      // Covered only if an OCR box actually overlaps THIS 2D cell
      for (const b of blocks) {
        if (!b?.box || b.box.length !== 4) continue;
        const ovX = Math.min(nx1, b.box[3]) - Math.max(nx0, b.box[1]);
        const ovY = Math.min(ny1, b.box[2]) - Math.max(ny0, b.box[0]);
        if (ovX > 0 && ovY > 0 && (ovX * ovY) / cellArea >= 0.16) {
          covered[idx] = 1;
          break;
        }
      }

      const x0 = Math.floor(c * cellW);
      const x1 = Math.min(width - 1, Math.ceil((c + 1) * cellW));
      const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 14));

      let dark = 0;
      let total = 0;
      let transitions = 0;
      let rowCount = 0;
      let activeEdgeRows = 0;
      let colorVar = 0;

      for (let y = y0; y < y1; y += stepY) {
        let prevDark = false;
        let rowTrans = 0;
        let rowMin = 255;
        let rowMax = 0;
        for (let x = x0; x < x1; x += stepX) {
          const pi = (y * width + x) * 4;
          const r = rgba[pi];
          const g = rgba[pi + 1];
          const b = rgba[pi + 2];
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          // Boost blue/purple/red pen strokes cleanly even when stroke luma is fairly light
          const penSignal = Math.max(0, luma - (maxC - minC) * 0.38);
          if (penSignal < rowMin) rowMin = penSignal;
          if (penSignal > rowMax) rowMax = penSignal;
          const isDark = penSignal < inkThresh;
          total++;
          if (isDark) dark++;
          if (isDark !== prevDark) {
            rowTrans++;
            prevDark = isDark;
          }
        }
        rowCount++;
        transitions += rowTrans;
        if (rowTrans >= 2) activeEdgeRows++;
        colorVar += rowMax - rowMin;
      }

      const darkRatio = total > 0 ? dark / total : 0;
      const avgTrans = transitions / Math.max(1, rowCount);
      const avgContrast = colorVar / Math.max(1, rowCount);

      // Text-like cell: printed OR fine pen handwriting strokes (moderate dark ratio, crossings, real contrast)
      // Excludes pure blank paper (<0.35% dark) and flat solid borders (>68% dark with few crossings)
      if (
        darkRatio >= 0.0035 &&
        darkRatio <= 0.68 &&
        activeEdgeRows >= 2 &&
        avgTrans >= 1.4 &&
        avgContrast >= 24
      ) {
        hasInk[idx] = 1;
        cellScore[idx] = Math.min(1, avgTrans / 9);
      }
    }
  }

  let totalTextCells = 0;
  let uncoveredTextCells = 0;
  for (let i = 0; i < hasInk.length; i++) {
    if (hasInk[i]) {
      totalTextCells++;
      if (!covered[i]) uncoveredTextCells++;
    }
  }
  if (totalTextCells === 0) {
    return { uncoveredRatio: 0, totalTextCells: 0, uncoveredTextCells: 0, regions: [] };
  }

  // 8-connected grouping of uncovered text cells with 1-cell bridge tolerance (keeps nearby lines together)
  const visited = new Uint8Array(rows * cols);
  const regions: UncoveredInkRegion[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const start = r * cols + c;
      if (!hasInk[start] || covered[start] || visited[start]) continue;

      const queue: Array<[number, number]> = [[r, c]];
      visited[start] = 1;
      let minR = r;
      let maxR = r;
      let minC = c;
      let maxC = c;
      let cellCount = 0;
      let sumScore = 0;

      while (queue.length > 0) {
        const [cr, cc] = queue.shift()!;
        const ci = cr * cols + cc;
        cellCount++;
        sumScore += cellScore[ci];
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;

        // Jump up to 2 cells vertically or 2 horizontally if uncovered text sits right next to it
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = cr + dr;
            const nc = cc + dc;
            if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
            const ni = nr * cols + nc;
            if (hasInk[ni] && !covered[ni] && !visited[ni]) {
              visited[ni] = 1;
              queue.push([nr, nc]);
            }
          }
        }
      }

      // Filter out single stray logo/corner speckles while keeping footer badges (2+ cells)
      if (cellCount >= 2) {
        const padY = 42;
        const padX = 36;
        const ymin = Math.max(0, Math.round((minR / rows) * 1000 - padY));
        const xmin = Math.max(0, Math.round((minC / cols) * 1000 - padX));
        const ymax = Math.min(1000, Math.round(((maxR + 1) / rows) * 1000 + padY));
        const xmax = Math.min(1000, Math.round(((maxC + 1) / cols) * 1000 + padX));
        const areaRatio = ((ymax - ymin) * (xmax - xmin)) / 1_000_000;
        regions.push({
          box: [ymin, xmin, ymax, xmax],
          inkScore: Math.round((sumScore / cellCount) * 100) / 100,
          areaRatio: Math.round(areaRatio * 1000) / 1000,
          cellCount,
        });
      }
    }
  }

  // Merge vertically nearby regions that share strong horizontal overlap (e.g. stacked paragraphs
  // in a dropped column) so one high-context zoomed crop reads the whole column cleanly.
  const mergedRegions: UncoveredInkRegion[] = [...regions];
  let didMerge = true;
  while (didMerge) {
    didMerge = false;
    for (let i = 0; i < mergedRegions.length; i++) {
      for (let j = i + 1; j < mergedRegions.length; j++) {
        const a = mergedRegions[i];
        const b = mergedRegions[j];
        const xOv = Math.min(a.box[3], b.box[3]) - Math.max(a.box[1], b.box[1]);
        const minW = Math.max(1, Math.min(a.box[3] - a.box[1], b.box[3] - b.box[1]));
        const yGap = Math.max(a.box[0], b.box[0]) - Math.min(a.box[2], b.box[2]);
        const horizClose = xOv >= minW * 0.45 && yGap <= 130;
        const touching = xOv >= -20 && yGap <= 20;
        if (horizClose || touching) {
          const box: [number, number, number, number] = [
            Math.min(a.box[0], b.box[0]),
            Math.min(a.box[1], b.box[1]),
            Math.max(a.box[2], b.box[2]),
            Math.max(a.box[3], b.box[3]),
          ];
          const totalCells = a.cellCount + b.cellCount;
          mergedRegions[i] = {
            box,
            cellCount: totalCells,
            inkScore: Math.round(((a.inkScore * a.cellCount + b.inkScore * b.cellCount) / totalCells) * 100) / 100,
            areaRatio: Math.round((((box[2] - box[0]) * (box[3] - box[1])) / 1_000_000) * 1000) / 1000,
          };
          mergedRegions.splice(j, 1);
          didMerge = true;
          break;
        }
      }
      if (didMerge) break;
    }
  }

  mergedRegions.sort((a, b) => b.cellCount * b.inkScore - a.cellCount * a.inkScore);

  return {
    uncoveredRatio: Math.round((uncoveredTextCells / totalTextCells) * 100) / 100,
    totalTextCells,
    uncoveredTextCells,
    regions: mergedRegions,
  };
}

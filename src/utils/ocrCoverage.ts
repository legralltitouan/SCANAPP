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

function normalizeWords(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/\*\*/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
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
 * Merge two sets of OCR blocks, keeping the richer block on overlapping duplicates
 * and preserving newly discovered missed lines in reading order.
 */
export function mergeAndDedupeOcrBlocks(
  primary: readonly OcrBlock[],
  secondary: readonly OcrBlock[]
): OcrBlock[] {
  const merged: OcrBlock[] = primary.map((b) => ({ ...b, box: [...b.box] as [number, number, number, number] }));

  for (const cand of secondary) {
    if (!cand?.text?.trim() || !Array.isArray(cand.box) || cand.box.length !== 4) continue;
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
      // Keep the block with strictly richer text content when replacing a truncated duplicate
      const existing = merged[dupIdx];
      const existingLen = normalizeBlockText(existing.text).length;
      const candLen = normalizeBlockText(cand.text).length;
      if (candLen > existingLen + 3) {
        merged[dupIdx] = { ...cand, box: [...cand.box] as [number, number, number, number] };
      }
    }
  }

  return merged.sort((a, b) => {
    const rowTol = Math.max(10, Math.min(a.box[2] - a.box[0], b.box[2] - b.box[0]) * 0.5);
    if (Math.abs(a.box[0] - b.box[0]) > rowTol) {
      return a.box[0] - b.box[0];
    }
    return a.box[1] - b.box[1];
  });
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

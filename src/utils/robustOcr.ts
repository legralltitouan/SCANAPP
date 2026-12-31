import type { ExtractedField, OcrBlock } from '../types';
import { postAiJson } from './aiClient';
import {
  analyzeUncoveredInkRegionsFromImage,
  cropRegionToJpegDataUrl,
  toJpegDataUrl,
} from './imageProcessor';
import {
  mergeAndDedupeOcrBlocks,
  remapCroppedBoxToFullPage,
} from './ocrCoverage';

export interface OcrLayoutPayload {
  title?: string;
  category?: string;
  language?: string;
  summary?: string;
  ocrText?: string;
  blocks?: OcrBlock[];
  promotedDocIds?: string[];
  keyFields?: ExtractedField[];
  actionItems?: string[];
  tags?: string[];
}

export interface RobustOcrResult {
  result: OcrLayoutPayload | null;
  blocks: OcrBlock[];
  ocrText: string;
  hasExtractedText: boolean;
  recoveredBands: number;
}

export async function runRobustPageOcr(options: {
  imageUrl: string;
  rawFallbackUrl?: string;
  existingCategories?: string[];
  galleryContext?: Array<{ id: string; title: string; category: string; summary: string }>;
  signal?: AbortSignal;
}): Promise<RobustOcrResult> {
  const {
    imageUrl,
    rawFallbackUrl,
    existingCategories = [],
    galleryContext = [],
    signal,
  } = options;

  const callOcr = async (url: string, focusRegionOnly = false, handwritingMode = false) => {
    const { base64, width, height } = await toJpegDataUrl(
      url,
      focusRegionOnly ? 1650 : 2200,
      0.93
    );
    if (signal?.aborted) throw new Error('AbortError');
    const data = await postAiJson<{ result?: OcrLayoutPayload }>(
      'ocr-layout',
      {
        imageBase64: base64,
        mimeType: 'image/jpeg',
        existingCategories: focusRegionOnly ? [] : existingCategories,
        galleryContext: focusRegionOnly ? [] : galleryContext,
        focusRegionOnly,
        handwritingMode,
      },
      signal
    );
    return { data, width, height };
  };

  let data: { result?: OcrLayoutPayload } | null = null;
  let r: OcrLayoutPayload | null = null;
  let blocks: OcrBlock[] = [];
  let ocrText = '';
  let usedUrl = imageUrl;
  let imgW = 1200;
  let imgH = 1600;
  let primaryError: unknown = null;

  try {
    const first = await callOcr(imageUrl, false, false);
    data = first.data;
    imgW = first.width;
    imgH = first.height;
    r = data?.result ?? null;
    blocks = Array.isArray(r?.blocks) ? r!.blocks : [];
    ocrText =
      typeof r?.ocrText === 'string' && r.ocrText.trim()
        ? r.ocrText.trim()
        : blocks.map((b) => b.text).join('\n').trim();
  } catch (err) {
    if (signal?.aborted) throw err;
    primaryError = err;
  }

  // Fallback 1: if normalized scan failed OR returned very few blocks (< 3), retry once on the raw
  // unwashed image with handwritingMode enabled (catches faint pen/pencil AND dense low-contrast CJK forms).
  if (
    blocks.length <= 2 &&
    rawFallbackUrl &&
    rawFallbackUrl !== imageUrl &&
    !signal?.aborted
  ) {
    try {
      const rawResWrap = await callOcr(rawFallbackUrl, false, true);
      const rawRes = rawResWrap.data?.result ?? null;
      const rawBlocks: OcrBlock[] = Array.isArray(rawRes?.blocks) ? rawRes!.blocks : [];
      const rawText =
        typeof rawRes?.ocrText === 'string' && rawRes.ocrText.trim()
          ? rawRes.ocrText.trim()
          : rawBlocks.map((b) => b.text).join('\n').trim();
      if (rawBlocks.length > blocks.length || (!ocrText && rawText)) {
        data = rawResWrap.data;
        r = rawRes;
        blocks = rawBlocks;
        ocrText = rawText;
        usedUrl = rawFallbackUrl;
        imgW = rawResWrap.width;
        imgH = rawResWrap.height;
        primaryError = null;
      }
    } catch {
      // Proceed to zoomed horizontal strip subdivision below
    }
  }

  // Fallback 2: 2D spatial uncovered-ink recovery + zoomed horizontal strips!
  // On dense CJK forms (~100+ cells) or messy handwritten pages where full-page OCR timed out or returned
  // sparse results, subdividing into 3 overlapping horizontal strips guarantees each strip stays compact
  // and high-resolution so neither token limits nor timeouts drop content.
  let recoveredBands = 0;
  if (!signal?.aborted) {
    try {
      const cropTasks: Array<[number, number, number, number]> = [];
      const gapReport = await analyzeUncoveredInkRegionsFromImage(usedUrl, blocks);

      if (blocks.length <= 3) {
        // Full-page OCR missed almost everything or crashed -> always run 3 zoomed overlapping horizontal strips!
        cropTasks.push([0, 0, 390, 1000], [300, 0, 710, 1000], [610, 0, 1000, 1000]);
      } else {
        // Select up to 4 most significant uncovered 2D ink regions; subdivide any tall mega-region into strips
        const significantRegions = gapReport.regions
          .filter((reg) => reg.cellCount >= 3 || (reg.cellCount >= 2 && reg.inkScore >= 0.42))
          .slice(0, 4);

        for (const reg of significantRegions) {
          const regH = reg.box[2] - reg.box[0];
          const regW = reg.box[3] - reg.box[1];
          if (regH >= 540 && regW >= 520) {
            const midY = Math.round((reg.box[0] + reg.box[2]) / 2);
            cropTasks.push(
              [reg.box[0], reg.box[1], Math.min(reg.box[2], midY + 45), reg.box[3]],
              [Math.max(reg.box[0], midY - 45), reg.box[1], reg.box[2], reg.box[3]]
            );
          } else {
            cropTasks.push(reg.box);
          }
        }

        // Split wide double-page scans when one entire page has very few boxes
        if (cropTasks.length === 0 && imgW > imgH * 1.18) {
          const leftCount = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 < 500).length;
          const rightCount = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 >= 500).length;
          if (leftCount <= 2 && rightCount >= 5) {
            cropTasks.push([0, 0, 1000, 520]);
          } else if (rightCount <= 2 && leftCount >= 5) {
            cropTasks.push([0, 480, 1000, 1000]);
          }
        }

        // If Pass 1 returned sparse blocks despite dense ink cells (e.g. printed headers captured
        // while handwritten ballpoint/pencil answers in cells were missed), run top/bottom zoomed halves!
        if (
          blocks.length <= 7 &&
          gapReport.totalTextCells >= 8 &&
          cropTasks.length === 0
        ) {
          cropTasks.push([0, 0, 540, 1000], [460, 0, 1000, 1000]);
        }
      }

      if (cropTasks.length > 0 && !signal?.aborted) {
        const runRegionPatch = async (cropBox: [number, number, number, number]) => {
          const cropped = await cropRegionToJpegDataUrl(usedUrl, cropBox, 1650, true);
          if (signal?.aborted) return { blocks: [] as OcrBlock[], result: null as OcrLayoutPayload | null };
          const patchData = await postAiJson<{ result?: OcrLayoutPayload }>(
            'ocr-layout',
            {
              imageBase64: cropped.base64,
              mimeType: 'image/jpeg',
              existingCategories: [],
              galleryContext: [],
              focusRegionOnly: true,
              handwritingMode: true,
            },
            signal
          );
          const patchRes = patchData?.result ?? null;
          const patchBlocksRaw = Array.isArray(patchRes?.blocks)
            ? patchRes!.blocks
            : [];
          return {
            blocks: patchBlocksRaw.map((b) => ({
              ...b,
              box: remapCroppedBoxToFullPage(b.box, cropBox),
            })),
            result: patchRes,
          };
        };

        const settled = await Promise.allSettled(cropTasks.slice(0, 4).map((box) => runRegionPatch(box)));
        const prevLen = blocks.length;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            if (!r && outcome.value.result) {
              r = outcome.value.result;
            }
            if (outcome.value.blocks.length > 0) {
              const before = blocks.length;
              blocks = mergeAndDedupeOcrBlocks(blocks, outcome.value.blocks);
              if (blocks.length > before) {
                recoveredBands++;
              }
            }
          }
        }
        if (blocks.length !== prevLen) {
          ocrText = blocks.map((b) => b.text).join('\n').trim();
        }
      }
    } catch {
      // Skip gap analysis gracefully if canvas reading fails
    }
  }

  if (blocks.length === 0 && !ocrText && primaryError) {
    throw primaryError;
  }

  return {
    result: r,
    blocks,
    ocrText,
    hasExtractedText: blocks.length > 0 || ocrText.length > 0,
    recoveredBands,
  };
}

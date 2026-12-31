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

  const callOcr = async (url: string, focusRegionOnly = false) => {
    const { base64, width, height } = await toJpegDataUrl(
      url,
      focusRegionOnly ? 1600 : 2200,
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
      },
      signal
    );
    return { data, width, height };
  };

  let { data, width: imgW, height: imgH } = await callOcr(imageUrl, false);
  let r = data?.result ?? null;
  let blocks: OcrBlock[] = Array.isArray(r?.blocks) ? r!.blocks : [];
  let ocrText =
    typeof r?.ocrText === 'string' && r.ocrText.trim()
      ? r.ocrText.trim()
      : blocks.map((b) => b.text).join('\n').trim();
  let usedUrl = imageUrl;

  // Fallback 1: if normalized scan returned zero text, retry once on the raw unwashed image
  // (catches faint pencil / blue ink handwriting washed out by aggressive whiteout).
  if (
    blocks.length === 0 &&
    !ocrText &&
    rawFallbackUrl &&
    rawFallbackUrl !== imageUrl &&
    !signal?.aborted
  ) {
    try {
      const rawResWrap = await callOcr(rawFallbackUrl, false);
      const rawRes = rawResWrap.data?.result ?? null;
      const rawBlocks: OcrBlock[] = Array.isArray(rawRes?.blocks) ? rawRes!.blocks : [];
      const rawText =
        typeof rawRes?.ocrText === 'string' && rawRes.ocrText.trim()
          ? rawRes.ocrText.trim()
          : rawBlocks.map((b) => b.text).join('\n').trim();
      if ((rawBlocks.length > 0 || rawText) && rawRes) {
        data = rawResWrap.data;
        r = rawRes;
        blocks = rawBlocks;
        ocrText = rawText;
        usedUrl = rawFallbackUrl;
        imgW = rawResWrap.width;
        imgH = rawResWrap.height;
      }
    } catch {
      // Keep original empty result
    }
  }

  // Fallback 2: 2D spatial uncovered-ink recovery!
  // Detects ANY missed region in 2D (entire dropped column/facing page, missed paragraphs,
  // stamps, badges, footers, faint cursive/handwritten blocks), crops with gentle contrast boost,
  // runs zoomed OCR in parallel, remaps coordinates back to full-page 0..1000, and merges cleanly.
  let recoveredBands = 0;
  if (!signal?.aborted) {
    try {
      const cropTasks: Array<[number, number, number, number]> = [];
      const gapReport = await analyzeUncoveredInkRegionsFromImage(usedUrl, blocks);

      // Select up to 4 most significant uncovered 2D ink regions
      const significantRegions = gapReport.regions
        .filter((reg) => reg.cellCount >= 3 || (reg.cellCount >= 2 && reg.inkScore >= 0.42))
        .slice(0, 4);

      for (const reg of significantRegions) {
        cropTasks.push(reg.box);
      }

      // If this is a wide split / double-page scan and one full side has very few boxes,
      // ensure that side gets a crisp dedicated zoomed OCR pass!
      if (cropTasks.length === 0 && imgW > imgH * 1.18) {
        const leftCount = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 < 500).length;
        const rightCount = blocks.filter((b) => (b.box[1] + b.box[3]) / 2 >= 500).length;
        if (leftCount <= 2 && rightCount >= 5) {
          cropTasks.push([0, 0, 1000, 520]);
        } else if (rightCount <= 2 && leftCount >= 5) {
          cropTasks.push([0, 480, 1000, 1000]);
        }
      }

      // If Pass 1 returned sparse blocks despite substantial ink cells (e.g. printed headers captured
      // while handwritten ballpoint/pencil answers in cells were missed), run top/bottom zoomed halves!
      if (
        blocks.length <= 5 &&
        gapReport.totalTextCells >= 8 &&
        cropTasks.length === 0
      ) {
        cropTasks.push([0, 0, 540, 1000], [460, 0, 1000, 1000]);
      }

      if (cropTasks.length > 0 && !signal?.aborted) {
        const runRegionPatch = async (cropBox: [number, number, number, number]) => {
          const cropped = await cropRegionToJpegDataUrl(usedUrl, cropBox, 1600, true);
          if (signal?.aborted) return [];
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
          const patchBlocksRaw = Array.isArray(patchData?.result?.blocks)
            ? patchData.result!.blocks
            : [];
          return patchBlocksRaw.map((b) => ({
            ...b,
            box: remapCroppedBoxToFullPage(b.box, cropBox),
          }));
        };

        const settled = await Promise.allSettled(cropTasks.map((box) => runRegionPatch(box)));
        const prevLen = blocks.length;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled' && outcome.value.length > 0) {
            const before = blocks.length;
            blocks = mergeAndDedupeOcrBlocks(blocks, outcome.value);
            if (blocks.length > before) {
              recoveredBands++;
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

  return {
    result: r,
    blocks,
    ocrText,
    hasExtractedText: blocks.length > 0 || ocrText.length > 0,
    recoveredBands,
  };
}

import type { ExtractedField, OcrBlock } from '../types';
import { postAiJson } from './aiClient';
import {
  analyzeUncoveredInkBandsFromImage,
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
    const { base64 } = await toJpegDataUrl(url, focusRegionOnly ? 1600 : 2200, 0.93);
    if (signal?.aborted) throw new Error('AbortError');
    return postAiJson<{ result?: OcrLayoutPayload }>(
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
  };

  let data = await callOcr(imageUrl, false);
  let r = data?.result ?? null;
  let blocks: OcrBlock[] = Array.isArray(r?.blocks) ? r!.blocks : [];
  let ocrText =
    typeof r?.ocrText === 'string' && r.ocrText.trim()
      ? r.ocrText.trim()
      : blocks.map((b) => b.text).join('\n').trim();
  let usedUrl = imageUrl;

  // Fallback 1: if normalized scan returned zero text, retry once on the raw unwashed image
  if (
    blocks.length === 0 &&
    !ocrText &&
    rawFallbackUrl &&
    rawFallbackUrl !== imageUrl &&
    !signal?.aborted
  ) {
    try {
      const rawData = await callOcr(rawFallbackUrl, false);
      const rawRes = rawData?.result ?? null;
      const rawBlocks: OcrBlock[] = Array.isArray(rawRes?.blocks) ? rawRes!.blocks : [];
      const rawText =
        typeof rawRes?.ocrText === 'string' && rawRes.ocrText.trim()
          ? rawRes.ocrText.trim()
          : rawBlocks.map((b) => b.text).join('\n').trim();
      if ((rawBlocks.length > 0 || rawText) && rawRes) {
        data = rawData;
        r = rawRes;
        blocks = rawBlocks;
        ocrText = rawText;
        usedUrl = rawFallbackUrl;
      }
    } catch {
      // Keep original empty result
    }
  }

  // Fallback 2: detect large un-boxed text-ink bands (e.g. model read only top half or missed footer badge)
  // and run a zoomed recovery pass on up to the 2 largest missed bands, then merge cleanly.
  let recoveredBands = 0;
  if (blocks.length > 0 && !signal?.aborted) {
    try {
      const gapReport = await analyzeUncoveredInkBandsFromImage(usedUrl, blocks);
      const missedBands = gapReport.bands
        .filter((b) => b.heightRatio >= 0.12 && b.inkRatio >= 0.25)
        .sort((a, b) => b.heightRatio * b.inkRatio - a.heightRatio * a.inkRatio)
        .slice(0, 2);

      for (const band of missedBands) {
        if (signal?.aborted) break;
        try {
          const cropped = await cropRegionToJpegDataUrl(usedUrl, band.box, 1600);
          if (signal?.aborted) break;
          const patchData = await postAiJson<{ result?: OcrLayoutPayload }>(
            'ocr-layout',
            {
              imageBase64: cropped.base64,
              mimeType: 'image/jpeg',
              existingCategories: [],
              galleryContext: [],
              focusRegionOnly: true,
            },
            signal
          );
          const patchBlocksRaw = Array.isArray(patchData?.result?.blocks)
            ? patchData.result!.blocks
            : [];
          if (patchBlocksRaw.length === 0) continue;

          const remapped: OcrBlock[] = patchBlocksRaw.map((b) => ({
            ...b,
            box: remapCroppedBoxToFullPage(b.box, band.box),
          }));
          const prevLen = blocks.length;
          blocks = mergeAndDedupeOcrBlocks(blocks, remapped);
          if (blocks.length > prevLen) {
            recoveredBands++;
          }
        } catch {
          // Best-effort band recovery; keep already-extracted blocks
        }
      }

      if (recoveredBands > 0) {
        ocrText = blocks.map((b) => b.text).join('\n').trim();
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

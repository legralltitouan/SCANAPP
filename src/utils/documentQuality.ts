import type { OcrBlock, Quad, ScannedDocument, ScanPage } from '../types';

export type ReadabilityStatus = 'good' | 'doubtful' | 'illegible';

export type GallerySortCriterion =
  | 'date_desc'
  | 'date_asc'
  | 'title_asc'
  | 'size_desc'
  | 'pages_desc'
  | 'quality_asc'
  | 'category';

export interface PageQualityAssessment {
  status: ReadabilityStatus;
  score: number; // 0..100
  issues: string[];
  charCount: number;
  wordCount: number;
}

export interface FlaggedPageSummary {
  docId: string;
  docTitle: string;
  pageIndex: number;
  pageNumber: number;
  pageId: string;
  totalPages: number;
  status: 'doubtful' | 'illegible';
  score: number;
  reason: string;
}

export interface DocumentQualityReport {
  overallStatus: ReadabilityStatus;
  averageScore: number;
  flaggedPages: FlaggedPageSummary[];
  summaryMessage: string;
}

function quadAreaNormalized(quad?: Quad): number {
  if (!quad || quad.length !== 4) return 1;
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

function countGibberishChars(text: string): number {
  if (!text) return 0;
  const matches = text.match(/[^a-zA-ZÀ-ÿ0-9\s.,;:'"!?()€$£%+\-/°@#&]/g);
  return matches ? matches.length : 0;
}

export function assessPageReadability(
  page: ScanPage,
  docOcrFallback = ''
): PageQualityAssessment {
  const issues: string[] = [];
  let score = 95;

  const blockText = (page.ocrBlocks || []).map((b) => b.text).join(' ').trim();
  const useFallback =
    !blockText &&
    (page.ocrSource === 'starter' || Boolean(docOcrFallback.trim()));
  const text = blockText || (useFallback ? docOcrFallback.trim() : '');
  const charCount = text.replace(/\s+/g, '').length;
  const words = text.trim() ? text.trim().split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;

  // Resolution check
  const minEdge = Math.min(page.width || 0, page.height || 0);
  if (minEdge > 0 && minEdge < 380) {
    score -= 32;
    issues.push('Résolution faible (image petite ou trop éloignée)');
  } else if (minEdge > 0 && minEdge < 560) {
    score -= 14;
    issues.push('Netteté moyenne (résolution un peu juste)');
  }

  // Quad coverage check (tiny sliver / cropped wrong)
  const area = quadAreaNormalized(page.quad);
  if (area < 0.14) {
    score -= 28;
    issues.push('Zone cadrée très étroite ou bords coupés');
  }

  // Text & noise checks
  if (charCount === 0) {
    score -= 62;
    issues.push('Aucun texte lisible détecté sur cette page');
  } else if (charCount < 18 || wordCount < 3) {
    score -= 38;
    issues.push('Très peu de texte détecté (image possiblement floue ou sombre)');
  } else if (charCount < 45 && page.ocrSource === 'ai') {
    score -= 18;
    issues.push('Texte partiel — certaines zones peuvent manquer de netteté');
  }

  if (charCount >= 12) {
    const noiseCount = countGibberishChars(text);
    const noiseRatio = noiseCount / charCount;
    if (noiseRatio > 0.16) {
      score -= 34;
      issues.push('Nombreux caractères illisibles ou ambigus');
    } else if (noiseRatio > 0.08) {
      score -= 16;
      issues.push('Quelques caractères incertains');
    }
  }

  // Check if blocks only cover a suspiciously tiny corner on a non-starter AI scan
  if (page.ocrBlocks && page.ocrBlocks.length > 0 && charCount < 30 && page.ocrBlocks.length <= 2) {
    score -= 12;
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const status: ReadabilityStatus =
    score < 46 ? 'illegible' : score < 74 ? 'doubtful' : 'good';

  return {
    status,
    score,
    issues: issues.length > 0 ? issues : [],
    charCount,
    wordCount,
  };
}

export function assessDocumentQuality(doc: ScannedDocument): DocumentQualityReport {
  if (!doc.pages || doc.pages.length === 0) {
    const hasText = (doc.ocrText || doc.summary || '').trim().length >= 25;
    return {
      overallStatus: hasText ? 'good' : 'doubtful',
      averageScore: hasText ? 90 : 52,
      flaggedPages: hasText
        ? []
        : [
            {
              docId: doc.id,
              docTitle: doc.title,
              pageIndex: 0,
              pageNumber: 1,
              pageId: doc.id,
              totalPages: 0,
              status: 'doubtful',
              score: 52,
              reason: 'Contenu textuel très court ou absent dans ce document.',
            },
          ],
      summaryMessage: hasText
        ? 'Document lisible.'
        : 'Contenu textuel très court ou absent dans ce document.',
    };
  }

  const flaggedPages: FlaggedPageSummary[] = [];
  let sum = 0;

  doc.pages.forEach((page, idx) => {
    const res = assessPageReadability(
      page,
      doc.pages.length === 1 || idx === 0 ? doc.ocrText : ''
    );
    sum += res.score;
    if (res.status !== 'good') {
      flaggedPages.push({
        docId: doc.id,
        docTitle: doc.title,
        pageIndex: idx,
        pageNumber: idx + 1,
        pageId: page.id,
        totalPages: doc.pages.length,
        status: res.status,
        score: res.score,
        reason: res.issues[0] || 'Lisibilité incertaine sur cette page.',
      });
    }
  });

  const avg = Math.round(sum / doc.pages.length);
  const hasIllegible = flaggedPages.some((f) => f.status === 'illegible');
  const overallStatus: ReadabilityStatus = hasIllegible
    ? 'illegible'
    : flaggedPages.length > 0
    ? 'doubtful'
    : 'good';

  const summaryMessage =
    flaggedPages.length === 0
      ? 'Toutes les pages semblent nettes et lisibles.'
      : doc.pages.length === 1
      ? flaggedPages[0].reason
      : flaggedPages
          .map((f) => `Page ${f.pageNumber} : ${f.reason}`)
          .join(' · ');

  return {
    overallStatus,
    averageScore: avg,
    flaggedPages,
    summaryMessage,
  };
}

export function assessGalleryQuality(docs: ScannedDocument[]): FlaggedPageSummary[] {
  const allFlagged: FlaggedPageSummary[] = [];
  for (const doc of docs) {
    const report = assessDocumentQuality(doc);
    allFlagged.push(...report.flaggedPages);
  }
  return allFlagged.sort((a, b) => a.score - b.score);
}

export function reorderGalleryByIds(
  docs: readonly ScannedDocument[],
  orderedIds: readonly string[]
): ScannedDocument[] {
  if (docs.length <= 1 || orderedIds.length === 0) return [...docs];
  const byId = new Map(docs.map((d) => [d.id, d]));
  const picked = new Set<string>();
  const result: ScannedDocument[] = [];

  for (const id of orderedIds) {
    const match = byId.get(id);
    if (match && !picked.has(id)) {
      picked.add(id);
      result.push(match);
    }
  }
  for (const d of docs) {
    if (!picked.has(d.id)) {
      result.push(d);
    }
  }
  return result;
}

export function moveDocumentPosition(
  docs: readonly ScannedDocument[],
  docId: string,
  targetIndex: number
): ScannedDocument[] {
  const fromIdx = docs.findIndex((d) => d.id === docId);
  if (fromIdx === -1 || docs.length <= 1) return [...docs];
  const safeTarget = Math.min(docs.length - 1, Math.max(0, targetIndex));
  if (safeTarget === fromIdx) return [...docs];
  const next = [...docs];
  const [item] = next.splice(fromIdx, 1);
  next.splice(safeTarget, 0, item);
  return next;
}

export function sortGalleryDeterministically(
  docs: readonly ScannedDocument[],
  criterion: GallerySortCriterion
): ScannedDocument[] {
  const copy = [...docs];
  switch (criterion) {
    case 'date_desc':
      return copy.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    case 'date_asc':
      return copy.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    case 'title_asc':
      return copy.sort((a, b) => a.title.localeCompare(b.title, 'fr'));
    case 'size_desc':
      return copy.sort((a, b) => b.sizeBytes - a.sizeBytes);
    case 'pages_desc':
      return copy.sort((a, b) => b.pages.length - a.pages.length);
    case 'quality_asc':
      return copy.sort(
        (a, b) => assessDocumentQuality(a).averageScore - assessDocumentQuality(b).averageScore
      );
    case 'category':
      return copy.sort(
        (a, b) =>
          a.category.localeCompare(b.category, 'fr') ||
          a.title.localeCompare(b.title, 'fr')
      );
    default:
      return copy;
  }
}

export function applyOneBasedPageOrder(
  pages: readonly ScanPage[],
  oneBasedOrder: readonly number[],
  currentActiveIdx: number
): { pages: ScanPage[]; activeIdx: number } {
  if (pages.length <= 1) return { pages: [...pages], activeIdx: pages.length === 1 ? 0 : 0 };
  const activeId = pages[currentActiveIdx]?.id;
  const used = new Set<number>();
  const ordered: ScanPage[] = [];

  for (const num of oneBasedOrder) {
    const idx = Math.trunc(num) - 1;
    if (idx >= 0 && idx < pages.length && !used.has(idx)) {
      used.add(idx);
      ordered.push(pages[idx]);
    }
  }
  for (let i = 0; i < pages.length; i++) {
    if (!used.has(i)) ordered.push(pages[i]);
  }
  const nextActive = activeId ? Math.max(0, ordered.findIndex((p) => p.id === activeId)) : 0;
  return { pages: ordered, activeIdx: nextActive };
}

export function removeOneBasedPages(
  pages: readonly ScanPage[],
  oneBasedNumbers: readonly number[],
  currentActiveIdx: number
): { pages: ScanPage[]; activeIdx: number; removedCount: number } {
  const removeSet = new Set(
    oneBasedNumbers.map((n) => Math.trunc(n) - 1).filter((idx) => idx >= 0 && idx < pages.length)
  );
  if (removeSet.size === 0) {
    return { pages: [...pages], activeIdx: currentActiveIdx, removedCount: 0 };
  }
  const activeId = pages[currentActiveIdx]?.id;
  const remaining = pages.filter((_, idx) => !removeSet.has(idx));
  let nextActive = 0;
  if (remaining.length > 0 && activeId) {
    const found = remaining.findIndex((p) => p.id === activeId);
    nextActive = found >= 0 ? found : Math.min(currentActiveIdx, remaining.length - 1);
  }
  return {
    pages: remaining,
    activeIdx: nextActive,
    removedCount: pages.length - remaining.length,
  };
}

export function replacePageInDocument(
  doc: ScannedDocument,
  pageIndex: number,
  replacement: {
    rawDataUrl: string;
    processedDataUrl: string;
    quad: Quad;
    width: number;
    height: number;
    ocrBlocks: OcrBlock[];
    summary?: string;
    title?: string;
    keyFields?: ScannedDocument['keyFields'];
    actionItems?: string[];
  }
): ScannedDocument {
  if (doc.pages.length === 0) {
    const newPage: ScanPage = {
      id: `p-retake-${Date.now()}`,
      rawDataUrl: replacement.rawDataUrl,
      processedDataUrl: replacement.processedDataUrl,
      quad: replacement.quad,
      look: 'auto',
      hd: true,
      rotation: 0,
      width: replacement.width,
      height: replacement.height,
      ocrBlocks: replacement.ocrBlocks,
      ocrSource: 'ai',
    };
    const nextText = replacement.ocrBlocks.map((b) => b.text).join('\n').trim();
    return {
      ...doc,
      pages: [newPage],
      ocrText: nextText || doc.ocrText,
      summary: replacement.summary || doc.summary,
      title: replacement.title || doc.title,
      keyFields: replacement.keyFields?.length ? replacement.keyFields : doc.keyFields,
      actionItems: replacement.actionItems?.length ? replacement.actionItems : doc.actionItems,
      sizeBytes: Math.round((replacement.processedDataUrl.length * 3) / 4),
      updatedAt: new Date().toISOString(),
    };
  }

  const safeIdx = Math.min(doc.pages.length - 1, Math.max(0, pageIndex));
  const updatedPages = doc.pages.map((p, idx) =>
    idx === safeIdx
      ? {
          ...p,
          rawDataUrl: replacement.rawDataUrl,
          processedDataUrl: replacement.processedDataUrl,
          quad: replacement.quad,
          look: 'auto' as const,
          hd: true,
          rotation: 0,
          width: replacement.width,
          height: replacement.height,
          ocrBlocks: replacement.ocrBlocks,
          ocrSource: 'ai' as const,
          translatedDataUrl: undefined,
          translatedBlocks: undefined,
          translatedLang: undefined,
        }
      : p
  );

  const combinedText = updatedPages
    .flatMap((p) => (p.ocrBlocks || []).map((b) => b.text))
    .join('\n')
    .trim();

  const totalSize = updatedPages.reduce(
    (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
    0
  );

  return {
    ...doc,
    pages: updatedPages,
    ocrText: combinedText || doc.ocrText,
    summary:
      doc.pages.length === 1 && replacement.summary ? replacement.summary : doc.summary,
    keyFields:
      doc.pages.length === 1 && replacement.keyFields?.length
        ? replacement.keyFields
        : doc.keyFields,
    actionItems:
      doc.pages.length === 1 && replacement.actionItems?.length
        ? replacement.actionItems
        : doc.actionItems,
    sizeBytes: totalSize || doc.sizeBytes,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Appends a newly captured/imported page to an existing document while keeping
 * its custom title, starred flag, category, and prior pages intact.
 */
export function appendPageToDocument(
  doc: ScannedDocument,
  newPageInput: {
    rawDataUrl: string;
    processedDataUrl: string;
    quad: Quad;
    width: number;
    height: number;
    ocrBlocks: OcrBlock[];
    summary?: string;
    keyFields?: ScannedDocument['keyFields'];
    actionItems?: string[];
  }
): ScannedDocument {
  const pageId = `p-add-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const newPage: ScanPage = {
    id: pageId,
    rawDataUrl: newPageInput.rawDataUrl,
    processedDataUrl: newPageInput.processedDataUrl,
    quad: newPageInput.quad,
    look: 'auto',
    hd: true,
    rotation: 0,
    width: newPageInput.width,
    height: newPageInput.height,
    ocrBlocks: newPageInput.ocrBlocks,
    ocrSource: newPageInput.ocrBlocks.length > 0 ? 'ai' : undefined,
  };

  const updatedPages = [...doc.pages, newPage];
  const addedText = (newPageInput.ocrBlocks || [])
    .map((b) => b.text)
    .join('\n')
    .trim();
  const nextOcrText = [doc.ocrText?.trim(), addedText].filter(Boolean).join('\n\n');
  const totalSize = updatedPages.reduce(
    (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
    0
  );
  const prevMs = Date.parse(doc.updatedAt || '') || 0;
  const nextUpdatedAt = new Date(Math.max(Date.now(), prevMs + 1)).toISOString();

  return {
    ...doc,
    pages: updatedPages,
    ocrText: nextOcrText,
    summary: doc.summary || newPageInput.summary || '',
    keyFields:
      doc.keyFields.length > 0
        ? doc.keyFields
        : newPageInput.keyFields?.length
        ? newPageInput.keyFields
        : [],
    actionItems:
      doc.actionItems.length > 0
        ? doc.actionItems
        : newPageInput.actionItems?.length
        ? newPageInput.actionItems
        : [],
    sizeBytes: totalSize || doc.sizeBytes,
    updatedAt: nextUpdatedAt,
  };
}


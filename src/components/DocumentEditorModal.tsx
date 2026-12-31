import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpDown,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  ExternalLink,
  FileDown,
  FileText,
  FolderUp,
  Image as ImageIcon,
  Languages,
  Loader2,
  Mail,
  Plus,
  RotateCw,
  Search,
  Send,
  Share2,
  SlidersHorizontal,
  Square,
  Star,
  Tag,
  Trash2,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  ExecutedChatAction,
  OcrBlock,
  Point2D,
  Quad,
  ScannedDocument,
  ScanLook,
  ScanPage,
} from '../types';
import {
  decodeAndPreloadImage,
  exportImageInFormat,
  generateDocumentPdf,
  getSupportedExportFormats,
  renderPerspectiveScan,
  renderTranslatedPageImage,
  toJpegDataUrl,
  triggerBlobDownload,
} from '../utils/imageProcessor';
import { runRobustPageOcr } from '../utils/robustOcr';
import { postAiJson } from '../utils/aiClient';
import type { ExportImageFormat } from '../utils/fileFormats';
import {
  clamp,
  computeCalibratedOcrMetrics,
  formatBytes,
  formatShortDate,
  normalizeCategoryTag,
  orderQuadPoints,
  parseInlineBoldRuns,
  resolveBlockTypography,
} from '../utils/scannerMath';
import {
  filterLanguages,
  getLanguageShortCode,
  getSuggestedTargetLanguage,
  TRANSLATION_LANGUAGES,
} from '../utils/languages';
import { DEFAULT_QUAD } from '../utils/autoDetect';
import { removePageAtIndex } from '../utils/touchGestures';
import {
  applyOneBasedPageOrder,
  assessDocumentQuality,
  assessGalleryQuality,
  moveDocumentPosition,
  removeOneBasedPages,
  reorderGalleryByIds,
  replacePageInDocument,
  type FlaggedPageSummary,
} from '../utils/documentQuality';
import { buildQualityContext, buildRichGalleryContext } from '../utils/galleryChatHelpers';
import { extractMentionedDocuments } from '../utils/chatDocLinks';
import { type GalleryDocSummary, useDocumentTasks } from '../context/DocumentTasksContext';
import { ChatCameraRetakeCard, type RetakeReplacementPayload } from './ChatCameraRetakeCard';
import { ChatDocumentCard } from './ChatDocumentCard';
import { ConfirmDialog } from './ConfirmDialog';
import { AuthDiagnosticCard } from './WorkspaceGate';
import { ExportDocIcon, GmailIcon, GeminiSparkle, GoogleDriveIcon } from './BrandIcons';
import { DriveFolderPicker } from './DriveFolderPicker';
import { LanguageFlag } from './LanguageFlag';
import { PageStripBar } from './PageStripBar';
import { ScannerView, type AppendPagesOcrMeta } from './ScannerView';
import { TranslationRevealOverlay } from './TranslationRevealOverlay';
import { ZoomablePageStage } from './ZoomablePageStage';
import { createGmailDraftWithAttachment, uploadFileToDrive } from '../utils/workspaceClient';
import { buildGmailMobileAppUrl, detectMobilePlatform } from '../utils/gmailMime';

type DrawerTab = 'none' | 'retouch' | 'translate' | 'insights' | 'export';

async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea execCommand fallback for mobile / restricted contexts
  }
  try {
    if (typeof document === 'undefined') return false;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

const LOOK_OPTIONS: Array<{ id: ScanLook; label: string }> = [
  { id: 'auto', label: 'Original' },
  { id: 'bw', label: 'N&B' },
];

// Cached offscreen canvas for pixel-exact OCR glyph width calibration
let measureCanvasCtx: CanvasRenderingContext2D | null = null;
const textWidthCache = new Map<string, number>();

function measureTextWidthAt100Px(text: string, bold = false): number {
  const key = `${bold ? '7' : '4'}:${text}`;
  const hit = textWidthCache.get(key);
  if (hit !== undefined) return hit;
  if (typeof document === 'undefined') return text.length * 52;
  if (!measureCanvasCtx) {
    const c = document.createElement('canvas');
    measureCanvasCtx = c.getContext('2d');
  }
  if (!measureCanvasCtx) return text.length * 52;
  measureCanvasCtx.font = `${bold ? '700' : '400'} 100px "DM Sans", "Helvetica Neue", Arial, sans-serif`;
  const w = measureCanvasCtx.measureText(text).width || text.length * 52;
  if (textWidthCache.size > 400) textWidthCache.clear();
  textWidthCache.set(key, w);
  return w;
}

function quadToPointsAttr(quad: Quad): string {
  return quad.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
}

interface DocumentEditorModalProps {
  doc: ScannedDocument;
  allDocs?: ScannedDocument[];
  fromScanner?: boolean;
  existingCategories?: string[];
  galleryContext?: GalleryDocSummary[];
  onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
  onReplaceDocs?: (updater: (prev: ScannedDocument[]) => ScannedDocument[]) => void;
  onOpenDocument?: (docId: string) => void;
  onClose: () => void;
  onUpdate: (doc: ScannedDocument) => void;
  onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  onDelete: (id: string) => void;
  user: User | null;
  accessToken: string | null;
  isSigningIn: boolean;
  authError?: string | null;
  authIsDomainError?: boolean;
  onSignIn: () => Promise<string | null> | void;
  onUnauthorized: () => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
}

export const DocumentEditorModal: React.FC<DocumentEditorModalProps> = ({
  doc,
  allDocs,
  fromScanner = false,
  existingCategories = [],
  galleryContext = [],
  onPromotedDocs,
  onReplaceDocs,
  onOpenDocument,
  onClose,
  onUpdate,
  onPatchDocument,
  onDelete,
  user,
  accessToken,
  isSigningIn,
  authError = null,
  authIsDomainError = false,
  onSignIn,
  onUnauthorized,
  onToast,
}) => {
  const {
    getChatState,
    sendChatQuestion,
    stopChat,
    appendAssistantActionMessage,
    markRetakeResolved,
    getTranslationState,
    startPageTranslation,
    stopPageTranslation,
    finishTranslationReveal,
    clearTranslationError,
    isDocTranslating,
  } = useDocumentTasks();

  const [pageIdx, setPageIdx] = useState(0);
  const [title, setTitle] = useState(doc.title);
  const [drawer, setDrawer] = useState<DrawerTab>('none');
  const [showTranslated, setShowTranslated] = useState(false);
  const [copied, setCopied] = useState(false);
  const [langSearch, setLangSearch] = useState('');
  const [showAllLanguages, setShowAllLanguages] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Retouch / Adjust state (unified with ScannerView!)
  const [reprocessing, setReprocessing] = useState(false);
  const [adjustingEdges, setAdjustingEdges] = useState(false);
  const [adjustQuad, setAdjustQuad] = useState<Quad>(DEFAULT_QUAD);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const adjustContainerRef = useRef<HTMLDivElement>(null);

  // Persistent inline Q&A state (continues seamlessly across drawers, modals & document switches!)
  const chatState = getChatState(doc.id);
  const chatMessages = chatState.messages;
  const chatLoading = chatState.loading;
  const [chatInput, setChatInput] = useState('');
  const [undoneActionIds, setUndoneActionIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const chatEndRef = useRef<HTMLDivElement>(null);

  const hasActiveRestoreTimer = React.useMemo(
    () =>
      chatMessages.some((m) =>
        m.actions?.some(
          (a) => a.undoExpiresAt && !undoneActionIds[a.id] && a.undoExpiresAt > nowMs
        )
      ),
    [chatMessages, undoneActionIds, nowMs]
  );

  useEffect(() => {
    if (!hasActiveRestoreTimer) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveRestoreTimer]);

  // Refs keeping latest state available inside async sequential chat tool actions
  const docRef = useRef<ScannedDocument>(doc);
  docRef.current = doc;
  const allDocsRef = useRef<ScannedDocument[]>(allDocs && allDocs.length > 0 ? allDocs : [doc]);
  allDocsRef.current = allDocs && allDocs.length > 0 ? allDocs : [doc];
  const pageIdxRef = useRef<number>(pageIdx);
  pageIdxRef.current = pageIdx;
  const showTranslatedRef = useRef<boolean>(showTranslated);
  showTranslatedRef.current = showTranslated;
  const accessTokenRef = useRef<string | null>(accessToken);
  accessTokenRef.current = accessToken;

  const docQualityReport = React.useMemo(() => assessDocumentQuality(doc), [doc]);

  // Export & Workspace state
  const [exporting, setExporting] = useState<string | null>(null);
  const [gmailDraftUrl, setGmailDraftUrl] = useState<string | null>(null);
  const [gmailWebDraftUrl, setGmailWebDraftUrl] = useState<string | null>(null);
  const [showDrivePicker, setShowDrivePicker] = useState(false);
  const [driveSavedLink, setDriveSavedLink] = useState<{ url: string; folder: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<null | { kind: 'delete' }>(null);
  const [addingPageScanner, setAddingPageScanner] = useState(false);
  const [ocrRetrying, setOcrRetrying] = useState(false);
  const [ocrRetryError, setOcrRetryError] = useState<string | null>(null);

  const mobilePlatform = React.useMemo(() => detectMobilePlatform(), []);
  const isMobileDevice = mobilePlatform !== 'desktop';
  const canNativeSharePdf = React.useMemo(() => {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
    if (typeof navigator.canShare !== 'function') return isMobileDevice;
    try {
      const probe = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'probe.pdf', {
        type: 'application/pdf',
      });
      return navigator.canShare({ files: [probe] });
    } catch {
      return isMobileDevice;
    }
  }, [isMobileDevice]);

  const activePage = doc.pages[pageIdx] ?? null;
  const transState = getTranslationState(doc.id, activePage?.id);
  const translating = transState.phase !== 'idle';
  const translateError = transState.error;
  const anyPageTranslating = isDocTranslating(doc.id);

  const hasTranslation = Boolean(activePage?.translatedDataUrl);
  const isShowingTranslated = Boolean(showTranslated && hasTranslation);

  const activeBlocks: OcrBlock[] = activePage
    ? isShowingTranslated && activePage.translatedBlocks?.length
      ? activePage.translatedBlocks
      : activePage.ocrBlocks || []
    : [];

  // Keep original source visible underneath during the translation optical reveal wipe
  const activeImageUrl = activePage
    ? translating && transState.sourceUrl
      ? transState.sourceUrl
      : isShowingTranslated
      ? activePage.translatedDataUrl!
      : activePage.processedDataUrl || activePage.rawDataUrl
    : null;

  const activeDisplayText = isShowingTranslated && activePage?.translatedBlocks?.length
    ? activePage.translatedBlocks.map((b) => b.text).join('\n')
    : doc.ocrText || activeBlocks.map((b) => b.text).join('\n');

  useEffect(() => {
    setTitle(doc.title);
  }, [doc.title]);

  useEffect(() => {
    setGmailDraftUrl(null);
    setGmailWebDraftUrl(null);
    setDriveSavedLink(null);
    setShowDrivePicker(false);
    setOcrRetryError(null);
    setOcrRetrying(false);
  }, [doc.id]);

  useEffect(() => {
    setShowTranslated(Boolean(activePage?.translatedDataUrl));
    setAdjustingEdges(false);
  }, [pageIdx, doc.id]);

  // Clear previously generated draft/drive links when switching Original <-> Translated so users never open a stale language draft
  useEffect(() => {
    setGmailDraftUrl(null);
    setGmailWebDraftUrl(null);
    setDriveSavedLink(null);
  }, [isShowingTranslated]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (addingPageScanner) return;
      if (confirmAction) {
        setConfirmAction(null);
      } else if (adjustingEdges) {
        setAdjustingEdges(false);
      } else if (drawer !== 'none') {
        setDrawer('none');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addingPageScanner, confirmAction, adjustingEdges, drawer, onClose]);

  const lastMessageContent = chatMessages[chatMessages.length - 1]?.content ?? '';
  useEffect(() => {
    if (drawer === 'insights' && chatMessages.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [chatMessages.length, lastMessageContent, chatLoading, drawer]);

  // Track un-transformed CSS layout dimensions so OCR overlay scales cleanly inside ZoomablePageStage
  useEffect(() => {
    const el = imgRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = el.offsetWidth || el.getBoundingClientRect().width;
      const h = el.offsetHeight || el.getBoundingClientRect().height;
      if (w > 0 && h > 0) {
        setImgSize({ w, h });
      }
    };
    syncSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeImageUrl, adjustingEdges]);

  const commitTitle = () => {
    const trimmed = title.trim();
    if (!trimmed || trimmed === doc.title) {
      setTitle(doc.title);
      return;
    }
    onUpdate({
      ...doc,
      title: trimmed,
      updatedAt: new Date().toISOString(),
    });
  };

  // Unified retouch renderer inside editor (Original / N&B, Pivoter, Bords — implicit HD always on)
  const rerenderPage = async (
    patch: Partial<Pick<ScanPage, 'look' | 'rotation' | 'quad'>>
  ): Promise<boolean> => {
    const currentDoc = docRef.current;
    const currentIdx = pageIdxRef.current;
    const currentPage = currentDoc.pages[currentIdx];
    if (!currentPage) return false;
    setReprocessing(true);
    try {
      const nextLook = patch.look ?? currentPage.look;
      const nextRot = patch.rotation ?? currentPage.rotation;
      const nextQuad = patch.quad ?? currentPage.quad;
      const rendered = await renderPerspectiveScan({
        sourceUrl: currentPage.rawDataUrl,
        quad: nextQuad,
        look: nextLook,
        rotation: nextRot,
        maxEdge: 2300,
      });

      // Pre-decode so Original <-> N&B swaps cleanly with zero white flash
      await decodeAndPreloadImage(rendered.dataUrl);

      const geometryChanged = patch.rotation !== undefined || patch.quad !== undefined;

      // Preserve existing translation when only paper look changed (Original <-> N&B)
      let preservedTranslatedUrl = currentPage.translatedDataUrl;
      let preservedTranslatedBlocks = currentPage.translatedBlocks;
      let preservedTranslatedLang = currentPage.translatedLang;
      if (
        !geometryChanged &&
        currentPage.translatedBlocks?.length &&
        currentPage.ocrBlocks?.length &&
        currentPage.translatedLang
      ) {
        try {
          const rerenderedTrans = await renderTranslatedPageImage({
            baseDataUrl: rendered.dataUrl,
            originalBlocks: currentPage.ocrBlocks,
            translatedBlocks: currentPage.translatedBlocks,
          });
          await decodeAndPreloadImage(rerenderedTrans.dataUrl);
          preservedTranslatedUrl = rerenderedTrans.dataUrl;
          preservedTranslatedBlocks = rerenderedTrans.translatedBlocks;
        } catch {
          preservedTranslatedUrl = undefined;
          preservedTranslatedBlocks = undefined;
          preservedTranslatedLang = undefined;
        }
      } else if (geometryChanged) {
        preservedTranslatedUrl = undefined;
        preservedTranslatedBlocks = undefined;
        preservedTranslatedLang = undefined;
      }

      const updatedPages = currentDoc.pages.map((p, i) =>
        i === currentIdx
          ? {
              ...p,
              look: nextLook,
              hd: true,
              rotation: nextRot,
              quad: nextQuad,
              processedDataUrl: rendered.dataUrl,
              width: rendered.width,
              height: rendered.height,
              translatedDataUrl: preservedTranslatedUrl,
              translatedBlocks: preservedTranslatedBlocks,
              translatedLang: preservedTranslatedLang,
              ...(geometryChanged ? { ocrBlocks: [], ocrSource: undefined } : {}),
            }
          : p
      );

      const updatedDoc: ScannedDocument = {
        ...currentDoc,
        pages: updatedPages,
        sizeBytes: updatedPages.reduce(
          (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
          0
        ),
        updatedAt: new Date().toISOString(),
      };
      docRef.current = updatedDoc;
      onUpdate(updatedDoc);
      if (geometryChanged || !preservedTranslatedUrl) {
        setShowTranslated(false);
      }

      // Refresh OCR layout in background when crop or rotation changes
      if (geometryChanged && typeof navigator !== 'undefined' && navigator.onLine) {
        const targetDocId = currentDoc.id;
        const targetPageId = currentPage.id;
        void (async () => {
          try {
            const ocrRes = await runRobustPageOcr({
              imageUrl: rendered.dataUrl,
              rawFallbackUrl: currentPage.rawDataUrl,
              existingCategories,
              galleryContext,
            });
            if (!ocrRes.hasExtractedText) return;
            onPatchDocument(targetDocId, (prev) => ({
              ...prev,
              pages: prev.pages.map((p) =>
                p.id === targetPageId
                  ? { ...p, ocrBlocks: ocrRes.blocks, ocrSource: 'ai' as const }
                  : p
              ),
              ocrText:
                ocrRes.ocrText && (prev.pages.length === 1 || !prev.ocrText.trim())
                  ? ocrRes.ocrText
                  : prev.ocrText,
            }));
          } catch {
            setOcrRetryError('Impossible de relire le texte automatiquement. Touchez « Lire le texte » pour réessayer.');
          }
        })();
      }
      return true;
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur de retouche.', 'error');
      return false;
    } finally {
      setReprocessing(false);
    }
  };

  const openEdgeAdjust = () => {
    if (!activePage) return;
    setAdjustQuad(activePage.quad || DEFAULT_QUAD);
    setDrawer('none');
    setAdjustingEdges(true);
  };

  const handlePointerMove = useCallback(
    (e: PointerEvent) => {
      if (draggingCorner === null || !adjustContainerRef.current) return;
      const rect = adjustContainerRef.current.getBoundingClientRect();
      const nx = clamp((e.clientX - rect.left) / rect.width, 0.01, 0.99);
      const ny = clamp((e.clientY - rect.top) / rect.height, 0.01, 0.99);
      setAdjustQuad((prev) => {
        const next = [...prev] as [Point2D, Point2D, Point2D, Point2D];
        next[draggingCorner] = { x: nx, y: ny };
        return next;
      });
    },
    [draggingCorner]
  );

  const handlePointerUp = useCallback(() => {
    if (draggingCorner !== null) {
      setAdjustQuad((prev) => orderQuadPoints(prev));
      setDraggingCorner(null);
    }
  }, [draggingCorner]);

  useEffect(() => {
    if (draggingCorner === null) return;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [draggingCorner, handlePointerMove, handlePointerUp]);

  const applyEdgeAdjust = async () => {
    const ordered = orderQuadPoints(adjustQuad);
    setAdjustingEdges(false);
    await rerenderPage({ quad: ordered });
    onToast('Recadrage mis à jour.');
  };

  const handleReorderPages = useCallback(
    (nextPages: ScanPage[], nextActiveIdx: number) => {
      const currentDoc = docRef.current;
      const updatedDoc: ScannedDocument = {
        ...currentDoc,
        pages: nextPages,
        updatedAt: new Date().toISOString(),
      };
      docRef.current = updatedDoc;
      onUpdate(updatedDoc);
      setPageIdx(nextActiveIdx);
    },
    [onUpdate]
  );

  const handleDeleteSinglePage = useCallback(
    (idx: number) => {
      const currentDoc = docRef.current;
      if (currentDoc.pages.length <= 1) {
        setConfirmAction({ kind: 'delete' });
        return;
      }
      const { items: nextPages, activeIdx: nextActive } = removePageAtIndex(
        currentDoc.pages,
        idx,
        pageIdxRef.current
      );
      const nextOcr = nextPages
        .flatMap((p) => (p.ocrBlocks || []).map((b) => b.text))
        .join('\n')
        .trim();
      const updatedDoc: ScannedDocument = {
        ...currentDoc,
        pages: nextPages,
        ocrText: nextOcr || currentDoc.ocrText,
        sizeBytes: nextPages.reduce(
          (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
          0
        ),
        updatedAt: new Date().toISOString(),
      };
      docRef.current = updatedDoc;
      onUpdate(updatedDoc);
      setPageIdx(nextActive);
      onToast(`Page ${idx + 1} supprimée.`);
    },
    [onToast, onUpdate]
  );

  const handleAppendPages = useCallback(
    (newPages: ScanPage[], meta: AppendPagesOcrMeta) => {
      if (newPages.length === 0) {
        setAddingPageScanner(false);
        return;
      }
      const cur = docRef.current;
      const firstAddedIdx = cur.pages.length;
      const mergedPages = [...cur.pages, ...newPages];
      const mergedOcr = [cur.ocrText, meta.ocrText].filter(Boolean).join('\n\n').trim();
      const updatedDoc: ScannedDocument = {
        ...cur,
        pages: mergedPages,
        ocrText: mergedOcr || cur.ocrText,
        summary: cur.summary || meta.summary || '',
        keyFields: cur.keyFields.length > 0 ? cur.keyFields : meta.keyFields || [],
        actionItems: cur.actionItems.length > 0 ? cur.actionItems : meta.actionItems || [],
        sizeBytes: mergedPages.reduce(
          (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
          0
        ),
        updatedAt: new Date().toISOString(),
      };
      docRef.current = updatedDoc;
      onUpdate(updatedDoc);
      setPageIdx(firstAddedIdx);
      setShowTranslated(false);
      setAddingPageScanner(false);
      onToast(
        newPages.length > 1
          ? `${newPages.length} pages ajoutées au document.`
          : 'Nouvelle page ajoutée au document.'
      );
    },
    [onToast, onUpdate]
  );

  const handleRunPageOcr = async () => {
    const currentDoc = docRef.current;
    const currentPage = currentDoc.pages[pageIdxRef.current];
    if (!currentPage || ocrRetrying) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const msg = 'Connexion internet requise pour analyser le texte.';
      setOcrRetryError(msg);
      onToast(msg, 'error');
      return;
    }
    setOcrRetrying(true);
    setOcrRetryError(null);
    try {
      const primaryUrl = currentPage.processedDataUrl || currentPage.rawDataUrl;
      const robust = await runRobustPageOcr({
        imageUrl: primaryUrl,
        rawFallbackUrl: currentPage.rawDataUrl,
        existingCategories,
        galleryContext,
      });
      const r = robust.result ?? {};
      const blocks = robust.blocks;
      const extractedText = robust.ocrText;

      if (!robust.result && !robust.hasExtractedText) {
        throw new Error('Réponse OCR vide.');
      }
      if (!robust.hasExtractedText) {
        const emptyMsg = 'Aucun texte lisible détecté sur cette image.';
        setOcrRetryError(emptyMsg);
        onToast(emptyMsg, 'error');
        return;
      }
      const detectedCat = normalizeCategoryTag(r.category);
      if (Array.isArray(r.promotedDocIds) && r.promotedDocIds.length > 0 && detectedCat !== 'Autre') {
        onPromotedDocs?.(detectedCat, r.promotedDocIds);
      }
      onPatchDocument(currentDoc.id, (prev) => ({
        ...prev,
        title:
          (prev.title.startsWith('Scan du ') || prev.sourceType === 'upload') && r.title
            ? String(r.title)
            : prev.title,
        category:
          prev.category === 'Autre' || prev.category === 'Documents' ? detectedCat : prev.category,
        language: r.language || prev.language,
        summary: prev.summary || r.summary || '',
        ocrText:
          prev.pages.length === 1 || !prev.ocrText.trim()
            ? extractedText
            : [prev.ocrText, extractedText].filter(Boolean).join('\n\n'),
        keyFields: prev.keyFields.length ? prev.keyFields : r.keyFields || [],
        actionItems: prev.actionItems.length ? prev.actionItems : r.actionItems || [],
        tags: prev.tags.length ? prev.tags : r.tags || [],
        pages: prev.pages.map((p) =>
          p.id === currentPage.id ? { ...p, ocrBlocks: blocks, ocrSource: 'ai' as const } : p
        ),
        updatedAt: new Date().toISOString(),
      }));
      clearTranslationError(currentDoc.id, currentPage.id);
      onToast('Texte détecté et prêt à être copié ou traduit.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Analyse du texte impossible.';
      setOcrRetryError(msg);
      onToast(msg, 'error');
    } finally {
      setOcrRetrying(false);
    }
  };

  const handleCopyText = async () => {
    const text = activeDisplayText || '';
    if (!text.trim()) {
      onToast('Aucun texte détecté sur cette page.', 'error');
      return;
    }
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopied(true);
      onToast(isShowingTranslated ? 'Texte traduit copié.' : 'Texte copié.');
      setTimeout(() => setCopied(false), 1800);
    } else {
      onToast('Impossible de copier automatiquement.', 'error');
    }
  };

  // Persistent background translation with choreographed optical wipe reveal
  const handleTranslatePage = (targetLanguage: string) => {
    if (!activePage || translating) return;
    clearTranslationError(doc.id, activePage.id);
    setDrawer('none');
    setLangSearch('');
    void startPageTranslation({
      doc,
      pageId: activePage.id,
      targetLanguage,
      existingCategories,
      galleryContext,
      onPromotedDocs,
      onPatchDocument,
      onToast,
      onRevealReady: (readyDocId, readyPageId) => {
        if (readyDocId === doc.id && readyPageId === activePage.id) {
          setShowTranslated(true);
        }
      },
    });
  };

  const handleTranslationRevealComplete = useCallback(() => {
    if (!activePage) return;
    finishTranslationReveal(doc.id, activePage.id);
    setShowTranslated(true);
  }, [activePage, doc.id, finishTranslationReveal]);

  const buildChatExtraContext = () => {
    const cur = docRef.current;
    const pIdx = pageIdxRef.current;
    const p = cur.pages[pIdx];
    return [
      `Page active: ${cur.pages.length > 0 ? `${pIdx + 1}/${cur.pages.length}` : 'Aucune image (fichier texte/doc)'}`,
      p ? `Filtre actuel: ${p.look === 'bw' ? 'Noir & Blanc' : 'Original couleur'}` : '',
      p ? `Rotation: ${p.rotation}°` : '',
      p?.translatedDataUrl
        ? `Traduction visuelle disponible (${p.translatedLang || 'oui'}), vue actuelle: ${showTranslatedRef.current ? 'Traduite' : 'Originale'}`
        : 'Aucune traduction visuelle générée pour cette page',
      `Compte Google connecté: ${accessTokenRef.current ? 'oui' : 'non'}`,
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const applyDocUpdate = (nextDoc: ScannedDocument) => {
    docRef.current = nextDoc;
    onUpdate(nextDoc);
  };

  const makeActionId = () => `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const executeChatAction = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<ExecutedChatAction | null> => {
    const cur = docRef.current;
    const pIdx = pageIdxRef.current;
    const curPage = cur.pages[pIdx] ?? null;

    switch (name) {
      case 'translate_document': {
        const rawLang = String(args.language || 'Anglais').trim();
        const matched = filterLanguages(rawLang)[0];
        const language = matched ? matched.name : rawLang || 'Anglais';
        if (!curPage) {
          return {
            id: makeActionId(),
            name,
            label: 'Traduction visuelle indisponible',
            detail: 'Ce document ne contient pas de page image.',
            status: 'warning',
          };
        }
        handleTranslatePage(language);
        return {
          id: makeActionId(),
          name,
          label: `Traduction vers ${language} lancée`,
          detail: 'Remplacement visuel en cours sur la page active',
          status: 'done',
        };
      }

      case 'rename_document': {
        const nextTitle = String(args.title || '').trim().slice(0, 120);
        if (!nextTitle) {
          return {
            id: makeActionId(),
            name,
            label: 'Titre invalide',
            status: 'warning',
          };
        }
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          title: nextTitle,
          updatedAt: new Date().toISOString(),
        });
        setTitle(nextTitle);
        onToast(`Renommé en « ${nextTitle} ».`);
        return {
          id: makeActionId(),
          name,
          label: 'Document renommé',
          detail: nextTitle,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'change_category': {
        const nextCat = normalizeCategoryTag(String(args.category || 'Autre'));
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          category: nextCat,
          updatedAt: new Date().toISOString(),
        });
        onToast(`Catégorie : ${nextCat}.`);
        return {
          id: makeActionId(),
          name,
          label: 'Catégorie mise à jour',
          detail: nextCat,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'apply_filter': {
        if (!curPage) {
          return {
            id: makeActionId(),
            name,
            label: 'Filtre indisponible',
            detail: 'Aucune page image à retoucher.',
            status: 'warning',
          };
        }
        const nextLook: ScanLook = args.look === 'bw' ? 'bw' : 'auto';
        const snapshot = cur;
        const ok = await rerenderPage({ look: nextLook });
        if (!ok) {
          return {
            id: makeActionId(),
            name,
            label: 'Échec du filtre',
            status: 'error',
          };
        }
        const lookLabel = nextLook === 'bw' ? 'Noir & Blanc' : 'Original couleur';
        onToast(`Rendu appliqué : ${lookLabel}.`);
        return {
          id: makeActionId(),
          name,
          label: 'Rendu du scan modifié',
          detail: lookLabel,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'rotate_page': {
        if (!curPage) {
          return {
            id: makeActionId(),
            name,
            label: 'Rotation indisponible',
            detail: 'Aucune page image à pivoter.',
            status: 'warning',
          };
        }
        const rawDeg = Number(args.degrees);
        const deg = rawDeg === 180 ? 180 : rawDeg === -90 ? 270 : 90;
        const nextRot = (curPage.rotation + deg) % 360;
        const snapshot = cur;
        const ok = await rerenderPage({ rotation: nextRot });
        if (!ok) {
          return {
            id: makeActionId(),
            name,
            label: 'Échec de la rotation',
            status: 'error',
          };
        }
        const labelDeg = rawDeg === -90 ? '-90°' : rawDeg === 180 ? '180°' : '+90°';
        onToast(`Page pivotée de ${labelDeg}.`);
        return {
          id: makeActionId(),
          name,
          label: `Page pivotée (${labelDeg})`,
          detail: `Orientation : ${nextRot}°`,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'export_pdf': {
        const wantTrans =
          typeof args.useTranslated === 'boolean' ? args.useTranslated : showTranslatedRef.current;
        await handleExportPdf(wantTrans);
        return {
          id: makeActionId(),
          name,
          label: 'PDF HD exporté',
          detail: wantTrans && curPage?.translatedDataUrl ? 'Version traduite' : 'Version originale',
          status: 'done',
        };
      }

      case 'export_image': {
        const rawFmt = String(args.format || 'jpg').toLowerCase();
        const fmt: ExportImageFormat =
          rawFmt === 'png' || rawFmt === 'webp' ? rawFmt : 'jpg';
        if (!curPage) {
          return {
            id: makeActionId(),
            name,
            label: 'Export image indisponible',
            detail: 'Ce document ne contient pas de page image.',
            status: 'warning',
          };
        }
        await handleExportGallery(fmt);
        return {
          id: makeActionId(),
          name,
          label: `Image ${fmt.toUpperCase()} exportée`,
          status: 'done',
        };
      }

      case 'copy_text': {
        const scope = String(args.scope || 'current');
        const text =
          scope === 'translated' && curPage?.translatedBlocks?.length
            ? curPage.translatedBlocks.map((b) => b.text).join('\n')
            : scope === 'original'
            ? cur.ocrText || curPage?.ocrBlocks.map((b) => b.text).join('\n') || ''
            : activeDisplayText || '';
        if (!text.trim()) {
          return {
            id: makeActionId(),
            name,
            label: 'Aucun texte à copier',
            status: 'warning',
          };
        }
        const ok = await copyTextSafely(text);
        if (ok) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
          onToast('Texte copié dans le presse-papiers.');
          return {
            id: makeActionId(),
            name,
            label: 'Texte copié',
            detail: `${text.length} caractères`,
            status: 'done',
          };
        }
        return {
          id: makeActionId(),
          name,
          label: 'Copie automatique bloquée',
          detail: 'Utilisez le bouton « Copier le texte ».',
          status: 'warning',
        };
      }

      case 'toggle_translation_view': {
        if (!curPage?.translatedDataUrl) {
          return {
            id: makeActionId(),
            name,
            label: 'Aucune traduction disponible',
            detail: 'Demandez d’abord de traduire ce document.',
            status: 'warning',
          };
        }
        const wantTranslated = args.mode === 'translated';
        setShowTranslated(wantTranslated);
        return {
          id: makeActionId(),
          name,
          label: wantTranslated ? 'Vue traduite affichée' : 'Vue originale affichée',
          status: 'done',
        };
      }

      case 'save_to_drive': {
        setDrawer('export');
        if (!accessTokenRef.current) {
          return {
            id: makeActionId(),
            name,
            label: 'Connexion Google requise',
            detail: 'Connectez votre compte Google dans Exporter.',
            status: 'warning',
          };
        }
        if (args.openFolderPicker === false) {
          await handleSaveToDriveFolder(null, 'Mon Drive');
          return {
            id: makeActionId(),
            name,
            label: 'Enregistré sur Google Drive',
            detail: 'Mon Drive',
            status: 'done',
          };
        }
        setShowDrivePicker(true);
        return {
          id: makeActionId(),
          name,
          label: 'Sélecteur Google Drive ouvert',
          detail: 'Choisissez le dossier de destination',
          status: 'done',
        };
      }

      case 'open_gmail_draft': {
        if (!accessTokenRef.current) {
          setDrawer('export');
          return {
            id: makeActionId(),
            name,
            label: 'Connexion Google requise',
            detail: 'Connectez votre compte Google pour créer le brouillon Gmail.',
            status: 'warning',
          };
        }
        const ok = await handleOpenInGmailDirect({
          to: typeof args.to === 'string' ? args.to : undefined,
          subject: typeof args.subject === 'string' ? args.subject : undefined,
          body: typeof args.body === 'string' ? args.body : undefined,
        });
        return {
          id: makeActionId(),
          name,
          label: ok ? 'Brouillon Gmail ouvert' : 'Erreur Gmail',
          detail: typeof args.to === 'string' && args.to ? `Pour : ${args.to}` : 'PDF joint prêt',
          status: ok ? 'done' : 'error',
        };
      }

      case 'update_summary': {
        const nextSummary = String(args.summary || '').trim();
        if (!nextSummary) {
          return { id: makeActionId(), name, label: 'Résumé vide', status: 'warning' };
        }
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          summary: nextSummary,
          updatedAt: new Date().toISOString(),
        });
        onToast('Résumé mis à jour.');
        return {
          id: makeActionId(),
          name,
          label: 'Résumé mis à jour',
          detail: nextSummary.length > 72 ? `${nextSummary.slice(0, 72)}…` : nextSummary,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'add_tag': {
        const tag = String(args.tag || '').trim().slice(0, 32);
        if (!tag) {
          return { id: makeActionId(), name, label: 'Tag vide', status: 'warning' };
        }
        const exists = cur.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
        if (exists) {
          return {
            id: makeActionId(),
            name,
            label: 'Tag déjà présent',
            detail: tag,
            status: 'warning',
          };
        }
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          tags: [...cur.tags, tag],
          updatedAt: new Date().toISOString(),
        });
        onToast(`Tag ajouté : #${tag}`);
        return {
          id: makeActionId(),
          name,
          label: 'Tag ajouté',
          detail: `#${tag}`,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'add_action_item': {
        const item = String(args.item || '').trim().slice(0, 160);
        if (!item) {
          return { id: makeActionId(), name, label: 'Tâche vide', status: 'warning' };
        }
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          actionItems: [...cur.actionItems, item],
          updatedAt: new Date().toISOString(),
        });
        onToast('Tâche ajoutée.');
        return {
          id: makeActionId(),
          name,
          label: 'Tâche ajoutée',
          detail: item,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'complete_action_item': {
        const idx = Number(args.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cur.actionItems.length) {
          return {
            id: makeActionId(),
            name,
            label: 'Tâche introuvable',
            status: 'warning',
          };
        }
        const removed = cur.actionItems[idx];
        const snapshot = cur;
        applyDocUpdate({
          ...cur,
          actionItems: cur.actionItems.filter((_, i) => i !== idx),
          updatedAt: new Date().toISOString(),
        });
        onToast('Tâche marquée terminée.');
        return {
          id: makeActionId(),
          name,
          label: 'Tâche terminée',
          detail: removed,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'switch_panel': {
        const p = String(args.panel || 'none') as DrawerTab;
        const allowed: DrawerTab[] = ['none', 'retouch', 'translate', 'insights', 'export'];
        if (allowed.includes(p)) {
          setDrawer(p);
          const labels: Record<DrawerTab, string> = {
            none: 'Panneau fermé',
            retouch: 'Retoucher',
            translate: 'Traduire',
            insights: 'Analyser',
            export: 'Exporter',
          };
          return {
            id: makeActionId(),
            name,
            label: p === 'none' ? 'Panneau fermé' : `Panneau ${labels[p]} ouvert`,
            status: 'done',
          };
        }
        return null;
      }

      case 'reorder_pages': {
        if (cur.pages.length <= 1) {
          return {
            id: makeActionId(),
            name,
            label: 'Document à une seule page',
            status: 'warning',
          };
        }
        const snapshot = cur;
        let targetOrder: number[] = cur.pages.map((_, i) => i + 1);
        if (args.reverse === true) {
          targetOrder = [...targetOrder].reverse();
        } else if (Array.isArray(args.order) && args.order.length > 0) {
          targetOrder = args.order.map((n) => Number(n));
        } else if (
          Number.isFinite(Number(args.moveFrom)) &&
          Number.isFinite(Number(args.moveTo))
        ) {
          const fromIdx = Math.max(0, Math.min(cur.pages.length - 1, Math.round(Number(args.moveFrom)) - 1));
          const toIdx = Math.max(0, Math.min(cur.pages.length - 1, Math.round(Number(args.moveTo)) - 1));
          const [moved] = targetOrder.splice(fromIdx, 1);
          targetOrder.splice(toIdx, 0, moved);
        }
        const { pages: nextPages, activeIdx } = applyOneBasedPageOrder(cur.pages, targetOrder, pIdx);
        applyDocUpdate({
          ...cur,
          pages: nextPages,
          updatedAt: new Date().toISOString(),
        });
        setPageIdx(activeIdx);
        onToast('Ordre des pages mis à jour.');
        return {
          id: makeActionId(),
          name,
          label: 'Pages réorganisées',
          detail: `${nextPages.length} pages`,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'delete_pages': {
        const nums = Array.isArray(args.pageNumbers)
          ? args.pageNumbers.map((n) => Number(n)).filter(Number.isFinite)
          : [];
        if (nums.length === 0 || cur.pages.length === 0) {
          return { id: makeActionId(), name, label: 'Aucune page spécifiée', status: 'warning' };
        }
        const { pages: remaining, activeIdx, removedCount } = removeOneBasedPages(cur.pages, nums, pIdx);
        if (removedCount === 0) {
          return { id: makeActionId(), name, label: 'Numéro de page invalide', status: 'warning' };
        }
        if (remaining.length === 0) {
          if (onReplaceDocs) {
            const snapshotList = [...allDocsRef.current];
            onReplaceDocs((prev) => prev.filter((d) => d.id !== cur.id));
            const expiresAt = Date.now() + 60_000;
            setNowMs(Date.now());
            onToast(`« ${cur.title} » supprimé (restauration possible 1 min).`);
            onClose();
            return {
              id: makeActionId(),
              name,
              label: 'Document complet supprimé',
              detail: cur.title,
              status: 'done',
              undoDocsSnapshot: snapshotList,
              undoExpiresAt: expiresAt,
            };
          }
          setConfirmAction({ kind: 'delete' });
          return {
            id: makeActionId(),
            name,
            label: 'Confirmation demandée',
            detail: 'Suppression de la dernière page = supprimer le document',
            status: 'warning',
          };
        }
        const snapshot = cur;
        const nextOcr = remaining.flatMap((p) => (p.ocrBlocks || []).map((b) => b.text)).join('\n').trim();
        applyDocUpdate({
          ...cur,
          pages: remaining,
          ocrText: nextOcr || cur.ocrText,
          sizeBytes: remaining.reduce((s, p) => s + Math.round(((p.processedDataUrl || '').length * 3) / 4), 0),
          updatedAt: new Date().toISOString(),
        });
        setPageIdx(activeIdx);
        onToast(`${removedCount} page${removedCount > 1 ? 's' : ''} supprimée${removedCount > 1 ? 's' : ''}.`);
        return {
          id: makeActionId(),
          name,
          label: `${removedCount} page${removedCount > 1 ? 's' : ''} supprimée${removedCount > 1 ? 's' : ''}`,
          detail: `${remaining.length} page${remaining.length > 1 ? 's' : ''} restante${remaining.length > 1 ? 's' : ''}`,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'delete_document': {
        const rawIds = [
          ...(Array.isArray(args.docIds) ? args.docIds.map((x) => String(x || '').trim()) : []),
          typeof args.docId === 'string' ? args.docId.trim() : '',
        ].filter(Boolean);
        const targetIdSet = new Set(rawIds.length > 0 ? rawIds : [cur.id]);
        const matches = allDocsRef.current.filter((d) => targetIdSet.has(d.id));
        if (matches.length === 0) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        const includesCurrent = matches.some((m) => m.id === cur.id);
        const expiresAt = Date.now() + 60_000;
        setNowMs(Date.now());
        if (onReplaceDocs && (!includesCurrent || matches.length > 1)) {
          const snapshotList = [...allDocsRef.current];
          const removedSet = new Set(matches.map((m) => m.id));
          onReplaceDocs((prev) => prev.filter((d) => !removedSet.has(d.id)));
          if (includesCurrent) {
            onClose();
          }
          onToast(
            matches.length > 1
              ? `${matches.length} documents supprimés (restauration possible 1 min).`
              : `« ${matches[0].title} » supprimé (restauration possible 1 min).`
          );
          return {
            id: makeActionId(),
            name,
            label:
              matches.length > 1
                ? `${matches.length} documents supprimés`
                : 'Document supprimé de la galerie',
            detail:
              matches.length > 1
                ? matches.map((m) => m.title).join(', ')
                : matches[0].title,
            status: 'done',
            undoDocsSnapshot: snapshotList,
            undoExpiresAt: expiresAt,
          };
        }
        onToast(`« ${cur.title} » supprimé (restauration possible 1 min).`);
        onDelete(cur.id);
        return {
          id: makeActionId(),
          name,
          label: 'Document supprimé',
          detail: cur.title,
          status: 'done',
        };
      }

      case 'go_to_page': {
        const pageNum = Math.round(Number(args.pageNumber));
        if (!Number.isFinite(pageNum) || pageNum < 1 || pageNum > cur.pages.length) {
          return {
            id: makeActionId(),
            name,
            label: 'Page hors limites',
            detail: `Ce document compte ${cur.pages.length} page(s).`,
            status: 'warning',
          };
        }
        setPageIdx(pageNum - 1);
        return {
          id: makeActionId(),
          name,
          label: `Page ${pageNum}/${cur.pages.length} affichée`,
          status: 'done',
        };
      }

      case 'retouch_page': {
        if (cur.pages.length === 0) {
          return { id: makeActionId(), name, label: 'Aucune page image', status: 'warning' };
        }
        const applyAll = Boolean(args.applyToAllPages);
        const reqNum = Number(args.pageNumber);
        const targetIndexes = applyAll
          ? cur.pages.map((_, idx) => idx)
          : [
              Number.isFinite(reqNum) && reqNum >= 1 && reqNum <= cur.pages.length
                ? Math.round(reqNum) - 1
                : pIdx,
            ];
        const nextLookOpt: ScanLook | undefined =
          args.look === 'bw' ? 'bw' : args.look === 'auto' ? 'auto' : undefined;
        const rotNum = Number(args.rotation);
        const rotDelta =
          rotNum === 180 ? 180 : rotNum === -90 ? 270 : rotNum === 90 ? 90 : 0;

        if (!nextLookOpt && rotDelta === 0) {
          return { id: makeActionId(), name, label: 'Aucune retouche précisée', status: 'warning' };
        }

        const snapshot = cur;
        setReprocessing(true);
        try {
          const nextPages = [...cur.pages];
          for (const idx of targetIndexes) {
            const pg = nextPages[idx];
            if (!pg) continue;
            const targetLook = nextLookOpt ?? pg.look;
            const targetRot = (pg.rotation + rotDelta) % 360;
            const rendered = await renderPerspectiveScan({
              sourceUrl: pg.rawDataUrl,
              quad: pg.quad,
              look: targetLook,
              rotation: targetRot,
              maxEdge: 2300,
            });
            await decodeAndPreloadImage(rendered.dataUrl);

            let preservedTranslatedUrl = pg.translatedDataUrl;
            let preservedTranslatedBlocks = pg.translatedBlocks;
            let preservedTranslatedLang = pg.translatedLang;
            if (
              rotDelta === 0 &&
              pg.translatedBlocks?.length &&
              pg.ocrBlocks?.length &&
              pg.translatedLang
            ) {
              try {
                const rerenderedTrans = await renderTranslatedPageImage({
                  baseDataUrl: rendered.dataUrl,
                  originalBlocks: pg.ocrBlocks,
                  translatedBlocks: pg.translatedBlocks,
                });
                await decodeAndPreloadImage(rerenderedTrans.dataUrl);
                preservedTranslatedUrl = rerenderedTrans.dataUrl;
                preservedTranslatedBlocks = rerenderedTrans.translatedBlocks;
              } catch {
                preservedTranslatedUrl = undefined;
                preservedTranslatedBlocks = undefined;
                preservedTranslatedLang = undefined;
              }
            } else if (rotDelta !== 0) {
              preservedTranslatedUrl = undefined;
              preservedTranslatedBlocks = undefined;
              preservedTranslatedLang = undefined;
            }

            nextPages[idx] = {
              ...pg,
              look: targetLook,
              rotation: targetRot,
              processedDataUrl: rendered.dataUrl,
              width: rendered.width,
              height: rendered.height,
              translatedDataUrl: preservedTranslatedUrl,
              translatedBlocks: preservedTranslatedBlocks,
              translatedLang: preservedTranslatedLang,
              ...(rotDelta !== 0 ? { ocrBlocks: [], ocrSource: undefined } : {}),
            };
          }
          applyDocUpdate({
            ...cur,
            pages: nextPages,
            sizeBytes: nextPages.reduce(
              (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
              0
            ),
            updatedAt: new Date().toISOString(),
          });
          if (rotDelta !== 0) {
            setShowTranslated(false);
          }
          onToast(
            applyAll
              ? 'Retouche appliquée à toutes les pages.'
              : `Page ${targetIndexes[0] + 1} retouchée.`
          );
          return {
            id: makeActionId(),
            name,
            label: applyAll
              ? 'Toutes les pages retouchées'
              : `Page ${targetIndexes[0] + 1} retouchée`,
            detail: [
              nextLookOpt === 'bw' ? 'Noir & Blanc' : nextLookOpt === 'auto' ? 'Original couleur' : '',
              rotDelta ? `Rotation ${rotNum}°` : '',
            ]
              .filter(Boolean)
              .join(' · '),
            status: 'done',
            undoSnapshot: snapshot,
          };
        } finally {
          setReprocessing(false);
        }
      }

      case 'translate_all_pages': {
        const rawLang = String(args.language || 'Anglais').trim();
        const matched = filterLanguages(rawLang)[0];
        const language = matched ? matched.name : rawLang || 'Anglais';
        if (cur.pages.length === 0) {
          return { id: makeActionId(), name, label: 'Aucune page image', status: 'warning' };
        }
        setDrawer('none');
        void (async () => {
          for (const pg of cur.pages) {
            await startPageTranslation({
              doc: docRef.current,
              pageId: pg.id,
              targetLanguage: language,
              existingCategories,
              galleryContext,
              onPromotedDocs,
              onPatchDocument,
              onToast,
              onRevealReady: (readyDocId, readyPageId) => {
                const active = docRef.current.pages[pageIdxRef.current];
                if (readyDocId === docRef.current.id && active?.id === readyPageId) {
                  setShowTranslated(true);
                }
              },
            });
          }
        })();
        return {
          id: makeActionId(),
          name,
          label: `Traduction complète (${cur.pages.length} page${cur.pages.length > 1 ? 's' : ''})`,
          detail: language,
          status: 'done',
        };
      }

      case 'propose_retake': {
        const reqDocId = typeof args.docId === 'string' ? args.docId.trim() : '';
        const targetDoc =
          (reqDocId ? allDocsRef.current.find((d) => d.id === reqDocId) : null) || cur;
        const total = targetDoc.pages.length;
        const reqPageNum = Number(args.pageNumber);
        const fallbackFlagged = assessDocumentQuality(targetDoc).flaggedPages[0];
        const pageNumber =
          Number.isFinite(reqPageNum) && reqPageNum >= 1 && reqPageNum <= Math.max(1, total)
            ? Math.round(reqPageNum)
            : targetDoc.id === cur.id && total > 1
            ? fallbackFlagged?.pageNumber ?? pIdx + 1
            : fallbackFlagged?.pageNumber ?? 1;
        const pageIndex = Math.max(0, pageNumber - 1);
        if (targetDoc.id === cur.id && pageIndex < total) {
          setPageIdx(pageIndex);
        }
        const reason = String(
          args.reason ||
            fallbackFlagged?.reason ||
            'Lisibilité incertaine — reprenez cette capture pour obtenir un résultat net.'
        );
        return {
          id: makeActionId(),
          name,
          label:
            total > 1
              ? `Reprise recommandée · Page ${pageNumber}/${total}`
              : `Reprise recommandée · ${targetDoc.title}`,
          detail: reason,
          status: 'warning',
          retakeRequest: {
            docId: targetDoc.id,
            docTitle: targetDoc.title,
            pageIndex,
            pageNumber,
            totalPages: total,
            reason,
            isSinglePage: total <= 1,
          },
        };
      }

      case 'audit_quality': {
        const scope = args.scope === 'gallery' ? 'gallery' : 'current';
        if (scope === 'gallery') {
          const allFlagged = assessGalleryQuality(allDocsRef.current);
          if (allFlagged.length === 0) {
            return {
              id: makeActionId(),
              name,
              label: 'Galerie saine et lisible',
              detail: `${allDocsRef.current.length} document${allDocsRef.current.length > 1 ? 's' : ''} vérifié${allDocsRef.current.length > 1 ? 's' : ''}`,
              status: 'done',
            };
          }
          const worst = allFlagged[0];
          return {
            id: makeActionId(),
            name,
            label: `${allFlagged.length} page${allFlagged.length > 1 ? 's' : ''} douteuse${allFlagged.length > 1 ? 's' : ''}`,
            detail: `${worst.docTitle} · page ${worst.pageNumber}`,
            status: 'warning',
            retakeRequest: {
              docId: worst.docId,
              docTitle: worst.docTitle,
              pageIndex: worst.pageIndex,
              pageNumber: worst.pageNumber,
              totalPages: worst.totalPages,
              reason: worst.reason,
              isSinglePage: worst.totalPages <= 1,
            },
          };
        }

        const report = assessDocumentQuality(cur);
        if (report.flaggedPages.length === 0) {
          return {
            id: makeActionId(),
            name,
            label: 'Document net et lisible',
            detail: `Score ${report.averageScore}/100`,
            status: 'done',
          };
        }
        const worst = report.flaggedPages[0];
        setPageIdx(worst.pageIndex);
        return {
          id: makeActionId(),
          name,
          label:
            cur.pages.length > 1
              ? `Page ${worst.pageNumber} peu lisible`
              : 'Lisibilité faible détectée',
          detail: worst.reason,
          status: 'warning',
          retakeRequest: {
            docId: cur.id,
            docTitle: cur.title,
            pageIndex: worst.pageIndex,
            pageNumber: worst.pageNumber,
            totalPages: cur.pages.length,
            reason: worst.reason,
            isSinglePage: cur.pages.length <= 1,
          },
        };
      }

      case 'sort_gallery': {
        if (!onReplaceDocs) {
          return { id: makeActionId(), name, label: 'Tri indisponible ici', status: 'warning' };
        }
        const ids = Array.isArray(args.orderedDocIds)
          ? args.orderedDocIds.map((x) => String(x))
          : [];
        const sortLabel = String(args.sortLabel || 'Tri intelligent').trim();
        if (ids.length === 0) {
          return { id: makeActionId(), name, label: 'Ordre non précisé', status: 'warning' };
        }
        const snapshotList = [...allDocsRef.current];
        const nextDocs = reorderGalleryByIds(allDocsRef.current, ids);
        onReplaceDocs(() => nextDocs);
        onToast(`Galerie triée : ${sortLabel}`);
        return {
          id: makeActionId(),
          name,
          label: 'Galerie réorganisée',
          detail: sortLabel,
          status: 'done',
          undoDocsSnapshot: snapshotList,
        };
      }

      case 'move_document_position': {
        if (!onReplaceDocs) {
          return { id: makeActionId(), name, label: 'Déplacement indisponible', status: 'warning' };
        }
        const targetId = String(args.docId || cur.id).trim();
        const pos = Number(args.targetPosition);
        const list = allDocsRef.current;
        const match = list.find((d) => d.id === targetId);
        if (!match || !Number.isFinite(pos)) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        const snapshotList = [...list];
        const idx = Math.max(0, Math.min(list.length - 1, Math.round(pos) - 1));
        onReplaceDocs(() => moveDocumentPosition(list, targetId, idx));
        onToast(`« ${match.title} » déplacé en position ${idx + 1}.`);
        return {
          id: makeActionId(),
          name,
          label: `Position ${idx + 1} dans la galerie`,
          detail: match.title,
          status: 'done',
          undoDocsSnapshot: snapshotList,
        };
      }

      case 'open_document': {
        const targetId = String(args.docId || '').trim();
        const match = allDocsRef.current.find((d) => d.id === targetId);
        if (!match) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        onOpenDocument?.(match.id);
        return {
          id: makeActionId(),
          name,
          label: 'Ouverture demandée',
          detail: match.title,
          status: 'done',
          openDocId: match.id,
        };
      }

      case 'batch_categorize': {
        if (!onReplaceDocs) {
          return { id: makeActionId(), name, label: 'Classement groupé indisponible', status: 'warning' };
        }
        const rawList = Array.isArray(args.assignments) ? args.assignments : [];
        const map = new Map<string, string>();
        for (const item of rawList) {
          if (item && typeof item === 'object') {
            const id = String((item as { docId?: unknown }).docId || '');
            const cat = normalizeCategoryTag((item as { category?: unknown }).category);
            if (id && cat) map.set(id, cat);
          }
        }
        if (map.size === 0) {
          return { id: makeActionId(), name, label: 'Aucun classement fourni', status: 'warning' };
        }
        const snapshotList = [...allDocsRef.current];
        onReplaceDocs((prev) =>
          prev.map((d) =>
            map.has(d.id)
              ? { ...d, category: map.get(d.id)!, updatedAt: new Date().toISOString() }
              : d
          )
        );
        onToast(`${map.size} document${map.size > 1 ? 's' : ''} classé${map.size > 1 ? 's' : ''}.`);
        return {
          id: makeActionId(),
          name,
          label: `${map.size} document${map.size > 1 ? 's' : ''} reclassé${map.size > 1 ? 's' : ''}`,
          status: 'done',
          undoDocsSnapshot: snapshotList,
        };
      }

      case 'merge_document_pages': {
        const sourceId = String(args.sourceDocId || '').trim();
        const source = allDocsRef.current.find((d) => d.id === sourceId && d.id !== cur.id);
        if (!source || source.pages.length === 0) {
          return { id: makeActionId(), name, label: 'Document source introuvable', status: 'warning' };
        }
        const snapshot = cur;
        const clonedPages = source.pages.map((p, i) => ({
          ...p,
          id: `${p.id}-merged-${Date.now()}-${i}`,
        }));
        const nextPages = [...cur.pages, ...clonedPages];
        applyDocUpdate({
          ...cur,
          pages: nextPages,
          ocrText: [cur.ocrText, source.ocrText].filter(Boolean).join('\n\n'),
          sizeBytes: nextPages.reduce((s, p) => s + Math.round(((p.processedDataUrl || '').length * 3) / 4), 0),
          updatedAt: new Date().toISOString(),
        });
        onToast(`${clonedPages.length} page${clonedPages.length > 1 ? 's' : ''} ajoutée${clonedPages.length > 1 ? 's' : ''} depuis « ${source.title} ».`);
        return {
          id: makeActionId(),
          name,
          label: `${clonedPages.length} page${clonedPages.length > 1 ? 's' : ''} fusionnée${clonedPages.length > 1 ? 's' : ''}`,
          detail: source.title,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'update_key_field': {
        const label = String(args.label || '').trim().slice(0, 60);
        const value = String(args.value || '').trim().slice(0, 160);
        if (!label || !value) {
          return { id: makeActionId(), name, label: 'Champ incomplet', status: 'warning' };
        }
        const snapshot = cur;
        const existsIdx = cur.keyFields.findIndex((f) => f.label.toLowerCase() === label.toLowerCase());
        const nextFields =
          existsIdx >= 0
            ? cur.keyFields.map((f, i) => (i === existsIdx ? { label: f.label, value } : f))
            : [...cur.keyFields, { label, value }];
        applyDocUpdate({
          ...cur,
          keyFields: nextFields,
          updatedAt: new Date().toISOString(),
        });
        onToast(`Champ « ${label} » enregistré.`);
        return {
          id: makeActionId(),
          name,
          label: `${label} mis à jour`,
          detail: value,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'remove_tag': {
        const tag = String(args.tag || '').trim().toLowerCase();
        if (!tag) return { id: makeActionId(), name, label: 'Tag vide', status: 'warning' };
        const nextTags = cur.tags.filter((t) => t.toLowerCase() !== tag);
        if (nextTags.length === cur.tags.length) {
          return { id: makeActionId(), name, label: 'Tag non présent', status: 'warning' };
        }
        const snapshot = cur;
        applyDocUpdate({ ...cur, tags: nextTags, updatedAt: new Date().toISOString() });
        onToast(`Tag retiré.`);
        return {
          id: makeActionId(),
          name,
          label: 'Tag retiré',
          detail: tag,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'toggle_star': {
        const starred = Boolean(args.starred);
        const targetId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : cur.id;
        if (targetId !== cur.id && onReplaceDocs) {
          const snapshotList = [...allDocsRef.current];
          const match = snapshotList.find((d) => d.id === targetId);
          if (!match) return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
          onReplaceDocs((prev) =>
            prev.map((d) =>
              d.id === targetId
                ? { ...d, starred, updatedAt: new Date().toISOString() }
                : d
            )
          );
          return {
            id: makeActionId(),
            name,
            label: starred ? 'Marqué prioritaire' : 'Retiré des favoris',
            detail: match.title,
            status: 'done',
            undoDocsSnapshot: snapshotList,
          };
        }
        const snapshot = cur;
        applyDocUpdate({ ...cur, starred, updatedAt: new Date().toISOString() });
        onToast(starred ? 'Ajouté aux favoris.' : 'Retiré des favoris.');
        return {
          id: makeActionId(),
          name,
          label: starred ? 'Document prioritaire' : 'Retiré des favoris',
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      case 'copy_structured_brief': {
        const includeFullText = Boolean(args.includeFullText);
        const lines = [
          `# ${cur.title}`,
          `Catégorie : ${cur.category}${cur.tags.length ? ` · Tags : ${cur.tags.map((t) => `#${t}`).join(' ')}` : ''}`,
          '',
          `## Résumé`,
          cur.summary || 'Aucun résumé.',
        ];
        if (cur.keyFields.length > 0) {
          lines.push('', '## Informations clés', ...cur.keyFields.map((f) => `- **${f.label}** : ${f.value}`));
        }
        if (cur.actionItems.length > 0) {
          lines.push('', '## Actions à faire', ...cur.actionItems.map((it) => `- [ ] ${it}`));
        }
        if (includeFullText && activeDisplayText.trim()) {
          lines.push('', '## Texte complet', activeDisplayText.trim());
        }
        const brief = lines.join('\n');
        const ok = await copyTextSafely(brief);
        if (ok) {
          onToast('Fiche structurée copiée.');
          return {
            id: makeActionId(),
            name,
            label: 'Fiche structurée copiée',
            detail: `${cur.keyFields.length} champs · ${cur.actionItems.length} tâches`,
            status: 'done',
          };
        }
        return { id: makeActionId(), name, label: 'Copie bloquée par le navigateur', status: 'warning' };
      }

      default:
        return null;
    }
  };

  const handleUndoChatAction = (action: ExecutedChatAction) => {
    if (undoneActionIds[action.id]) return;
    if (action.undoExpiresAt && Date.now() > action.undoExpiresAt) {
      onToast('Délai de restauration de 60 secondes expiré.', 'error');
      return;
    }
    if (action.undoDocsSnapshot && onReplaceDocs) {
      onReplaceDocs(() => action.undoDocsSnapshot!);
      setUndoneActionIds((prev) => ({ ...prev, [action.id]: true }));
      onToast(
        action.name === 'delete_document' || action.name === 'delete_pages'
          ? 'Document restauré.'
          : 'Action sur la galerie annulée.'
      );
      return;
    }
    if (!action.undoSnapshot) return;
    applyDocUpdate({
      ...action.undoSnapshot,
      updatedAt: new Date().toISOString(),
    });
    setTitle(action.undoSnapshot.title);
    setUndoneActionIds((prev) => ({ ...prev, [action.id]: true }));
    onToast('Action annulée.');
  };

  const handleTriggerInlineRetake = (flagged: FlaggedPageSummary) => {
    const actionId = makeActionId();
    const isSingle = docRef.current.pages.length <= 1;
    if (!isSingle) {
      setPageIdx(flagged.pageIndex);
    }
    appendAssistantActionMessage(
      doc.id,
      isSingle
        ? `Ce document semble peu lisible — ${flagged.reason}. Prenez une nouvelle photo bien droite et nette ci-dessous pour le réanalyser automatiquement :`
        : `La **page ${flagged.pageNumber}/${flagged.totalPages}** semble peu lisible — ${flagged.reason}. Vous pouvez la refaire directement ici :`,
      {
        id: actionId,
        name: 'propose_retake',
        label: isSingle ? 'Reprendre ce document' : `Reprendre la page ${flagged.pageNumber}`,
        detail: flagged.reason,
        status: 'warning',
        retakeRequest: {
          docId: doc.id,
          docTitle: doc.title,
          pageIndex: flagged.pageIndex,
          pageNumber: flagged.pageNumber,
          totalPages: doc.pages.length,
          reason: flagged.reason,
          isSinglePage: isSingle,
        },
      }
    );
  };

  const handleApplyChatRetakeReplacement = (
    targetDocId: string,
    targetPageIndex: number,
    payload: RetakeReplacementPayload,
    actionId: string
  ) => {
    if (targetDocId === docRef.current.id) {
      const updated = replacePageInDocument(docRef.current, targetPageIndex, payload);
      applyDocUpdate(updated);
      setPageIdx(Math.min(Math.max(0, targetPageIndex), Math.max(0, updated.pages.length - 1)));
      setShowTranslated(false);
    } else if (onReplaceDocs) {
      onReplaceDocs((prev) =>
        prev.map((d) =>
          d.id === targetDocId ? replacePageInDocument(d, targetPageIndex, payload) : d
        )
      );
    }
    markRetakeResolved(
      doc.id,
      actionId,
      `Score ${payload.quality.score}/100 · ${payload.quality.wordCount} mots`
    );
    onToast('Page remplacée et réanalysée avec succès.');
  };

  const dispatchChatPrompt = (promptText: string) => {
    const cur = docRef.current;
    const list = allDocsRef.current;
    void sendChatQuestion({
      doc: cur,
      question: promptText,
      extraContext: buildChatExtraContext(),
      galleryContext: buildRichGalleryContext(list, cur.id),
      qualityContext: buildQualityContext(list, cur),
      onAction: executeChatAction,
    });
  };

  const sendQuickPrompt = (promptText: string) => {
    if (chatLoading) return;
    dispatchChatPrompt(promptText);
  };

  const handleAskQuestion = (e: React.FormEvent) => {
    e.preventDefault();
    if (chatLoading) {
      stopChat(doc.id);
      return;
    }
    const q = chatInput.trim();
    if (!q) return;
    setChatInput('');
    dispatchChatPrompt(q);
  };

  const handleRetryQuestion = (failedIndex: number) => {
    // Find nearest preceding user question
    for (let i = failedIndex - 1; i >= 0; i--) {
      if (chatMessages[i]?.role === 'user' && chatMessages[i].content.trim()) {
        dispatchChatPrompt(chatMessages[i].content);
        return;
      }
    }
  };

  const handleExportPdf = async (useTranslatedOverride?: boolean) => {
    setExporting('pdf');
    try {
      const useTrans =
        typeof useTranslatedOverride === 'boolean'
          ? useTranslatedOverride
          : showTranslatedRef.current;
      const { blob, filename } = await generateDocumentPdf(docRef.current, useTrans);
      triggerBlobDownload(blob, filename);
      onToast(`PDF avec texte sélectionnable téléchargé (${filename}).`);
      setDrawer('none');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur export PDF.', 'error');
    } finally {
      setExporting(null);
    }
  };

  const supportedImageFormats = getSupportedExportFormats();

  const handleExportGallery = async (format: ExportImageFormat = 'jpg') => {
    if (!activeImageUrl) return;
    setExporting(`img-${format}`);
    try {
      const result = await exportImageInFormat(activeImageUrl, doc.title, format, format === 'jpg');
      onToast(
        result.mode === 'shared'
          ? `Image ${result.actualFormat.toUpperCase()} prête à enregistrer.`
          : `Exporté en ${result.actualFormat.toUpperCase()} (${result.filename}).`
      );
      setDrawer('none');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export image impossible.', 'error');
    } finally {
      setExporting(null);
    }
  };

  // Single-step auth helper: reuses active token or seamlessly reconnects and immediately continues
  const ensureGoogleToken = async (): Promise<string | null> => {
    if (accessTokenRef.current) return accessTokenRef.current;
    const result = await onSignIn();
    const freshToken = typeof result === 'string' && result.trim() ? result : accessTokenRef.current;
    if (freshToken) {
      accessTokenRef.current = freshToken;
      return freshToken;
    }
    return null;
  };

  const handleOpenDrivePickerClick = async () => {
    if (showDrivePicker) {
      setShowDrivePicker(false);
      return;
    }
    const token = await ensureGoogleToken();
    if (!token) return;
    setShowDrivePicker(true);
  };

  const handleSharePdfNative = async () => {
    setExporting('share-pdf');
    try {
      const currentDoc = docRef.current;
      const pdf = await generateDocumentPdf(currentDoc, showTranslatedRef.current, 1650);
      const safeName = pdf.filename || `${currentDoc.title || 'document'}.pdf`;
      const pdfFile = new File([pdf.blob], safeName, { type: 'application/pdf' });
      const bodyText = `${currentDoc.summary ? `${currentDoc.summary}\n\n` : ''}Document scanné « ${currentDoc.title} ».`;
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({
          files: [pdfFile],
          title: currentDoc.title || 'Document FolioScan',
          text: bodyText,
        });
        onToast('PDF prêt à partager dans votre application mail.');
      } else {
        triggerBlobDownload(pdf.blob, safeName);
        onToast(`PDF téléchargé (${safeName}).`);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      onToast(err instanceof Error ? err.message : 'Partage PDF impossible.', 'error');
    } finally {
      setExporting(null);
    }
  };

  const handleSaveToDriveFolder = async (folderId: string | null, folderName: string) => {
    const token = await ensureGoogleToken();
    if (!token) return;
    setExporting('drive');
    try {
      const { base64, filename } = await generateDocumentPdf(doc, isShowingTranslated);
      const res = await uploadFileToDrive({
        accessToken: token,
        filename,
        mimeType: 'application/pdf',
        base64,
        folderId,
      });
      if (res.status === 401) {
        onUnauthorized();
        onToast('Session Google expirée. Touchez de nouveau pour continuer.', 'error');
        return;
      }
      if (res.error || !res.data) {
        throw new Error(res.error || 'Échec upload Google Drive.');
      }
      onUpdate({
        ...doc,
        driveFileId: res.data.id,
        updatedAt: new Date().toISOString(),
      });
      setShowDrivePicker(false);
      if (res.data.webViewLink) {
        setDriveSavedLink({ url: res.data.webViewLink, folder: folderName });
      }
      onToast(`Enregistré dans « ${folderName} » (${res.data.name || filename}).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur Google Drive.', 'error');
    } finally {
      setExporting(null);
    }
  };

  // Direct 1-click Gmail draft creation & native launch (app scheme on mobile, compose tab on desktop)
  const handleOpenInGmailDirect = async (overrides?: {
    to?: string;
    subject?: string;
    body?: string;
  }): Promise<boolean> => {
    const token = await ensureGoogleToken();
    if (!token) return false;
    const currentDoc = docRef.current;
    setShowDrivePicker(false);
    setExporting('gmail-draft');
    setGmailDraftUrl(null);
    setGmailWebDraftUrl(null);
    try {
      // Generate crisp lightweight 1650px PDF so Gmail draft uploads fast & cleanly under attachment limits
      const pdf = await generateDocumentPdf(currentDoc, showTranslatedRef.current, 1650);
      const bodyText =
        overrides?.body?.trim() ||
        `${currentDoc.summary ? `${currentDoc.summary}\n\n` : ''}Veuillez trouver ci-joint le document scanné « ${currentDoc.title} ».`;
      const res = await createGmailDraftWithAttachment({
        accessToken: token,
        to: overrides?.to?.trim() || '',
        subject: overrides?.subject?.trim() || currentDoc.title,
        body: bodyText,
        userEmail: user?.email || '',
        attachments: [
          {
            base64: pdf.base64,
            filename: pdf.filename,
            mimeType: 'application/pdf',
          },
        ],
      });
      if (res.status === 401) {
        onUnauthorized();
        onToast('Session Google expirée. Touchez de nouveau pour continuer.', 'error');
        return false;
      }
      if (res.error) throw new Error(res.error);
      const composeId = res.messageId || '';
      const webDraftUrl =
        typeof res.openUrl === 'string' && res.openUrl.startsWith('https://mail.google.com/')
          ? res.openUrl
          : composeId
          ? `https://mail.google.com/mail/u/0/#inbox?compose=${encodeURIComponent(composeId)}`
          : 'https://mail.google.com/mail/u/0/#drafts';

      setGmailWebDraftUrl(webDraftUrl);

      if (isMobileDevice) {
        const nativeUrl = buildGmailMobileAppUrl(mobilePlatform, webDraftUrl);
        setGmailDraftUrl(nativeUrl);
        onToast('Brouillon prêt dans Gmail (Brouillons).');
        return true;
      }

      setGmailDraftUrl(webDraftUrl);

      // Launch desktop Gmail directly on the created draft via safe anchor click
      const link = document.createElement('a');
      link.href = webDraftUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      link.remove();

      onToast('Brouillon Gmail créé avec PDF et objet.');
      return true;
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur Gmail.', 'error');
      return false;
    } finally {
      setExporting(null);
    }
  };

  const runConfirmedAction = () => {
    if (!confirmAction) return;
    const action = confirmAction;
    setConfirmAction(null);
    if (action.kind === 'delete') {
      onDelete(doc.id);
    }
  };

  const navItems: Array<{
    id: 'retouch' | 'translate' | 'insights' | 'export';
    label: string;
    icon: React.ReactNode;
    active: boolean;
    busy?: boolean;
    onClick: () => void;
  }> = [
    ...(activePage
      ? [
          {
            id: 'retouch' as const,
            label: 'Retoucher',
            icon: <SlidersHorizontal className="w-5 h-5" />,
            active: drawer === 'retouch',
            busy: reprocessing,
            onClick: () => setDrawer((d) => (d === 'retouch' ? 'none' : 'retouch')),
          },
        ]
      : []),
    {
      id: 'translate',
      label: 'Traduire',
      icon: <Languages className="w-5 h-5" />,
      active: drawer === 'translate',
      busy: anyPageTranslating,
      onClick: () => setDrawer((d) => (d === 'translate' ? 'none' : 'translate')),
    },
    {
      id: 'insights',
      label: 'Analyser',
      icon: (
        <GeminiSparkle
          id="editor-nav-sparkle"
          className={`w-5 h-5 ${chatLoading ? 'animate-sparkle-breathe' : ''}`}
          solid={drawer !== 'insights' && !chatLoading}
        />
      ),
      active: drawer === 'insights',
      busy: chatLoading,
      onClick: () => setDrawer((d) => (d === 'insights' ? 'none' : 'insights')),
    },
    {
      id: 'export',
      label: 'Exporter',
      icon: <ExportDocIcon className="w-5 h-5" active={drawer === 'export'} />,
      active: drawer === 'export',
      busy: Boolean(exporting),
      onClick: () => setDrawer((d) => (d === 'export' ? 'none' : 'export')),
    },
  ];

  return (
    <motion.div
      initial={fromScanner ? { opacity: 1, scale: 1.015 } : { opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.985 }}
      transition={{ duration: fromScanner ? 0.46 : 0.3, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-40 flex flex-col bg-[#F5F4F0] dark:bg-[#101012]"
      role="dialog"
      aria-modal="true"
      aria-label={doc.title}
    >
      {/* Subtle Gemini ambient intelligence wash at the top of the editor studio */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 h-[240px] gemini-aurora-surface opacity-70 -z-0"
      />

      {/* Clean Frosted Glass Header — compact h-14 on mobile for clean vertical breathing room */}
      <header className="relative z-50 flex items-center gap-2 px-3 sm:px-6 h-14 sm:h-16 gemini-glass border-x-0 border-t-0 shrink-0">
        <button
          type="button"
          onClick={onClose}
          aria-label="Retour"
          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#242429] transition cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>

        <div className="flex-1 min-w-0 px-0.5">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
            aria-label="Titre du document"
            className="w-full bg-transparent text-sm sm:text-base font-semibold text-[#141413] dark:text-[#F5F4F0] truncate focus:outline-none focus:ring-2 focus:ring-[#D94126]/30 rounded-md px-1"
          />
          <p className="px-1 text-[11px] font-mono text-[#78716C] dark:text-[#A1A1AA] truncate">
            {doc.pages.length > 1 ? `Page ${pageIdx + 1}/${doc.pages.length} · ` : ''}
            {doc.category} · {formatShortDate(doc.updatedAt)}
            <span className="hidden sm:inline"> · {formatBytes(doc.sizeBytes)}</span>
          </p>
        </div>

        {/* Original / Translated pill toggle with smooth spring layoutId indicator */}
        {hasTranslation && !adjustingEdges && (
          <div className="inline-flex rounded-full bg-[#EFEDE8] dark:bg-[#25252B] p-0.5 shrink-0 relative">
            <button
              type="button"
              onClick={() => setShowTranslated(false)}
              className={`relative z-10 min-h-[36px] px-2.5 rounded-full text-[11px] font-medium transition-colors cursor-pointer ${
                !isShowingTranslated
                  ? 'text-[#141413] dark:text-white'
                  : 'text-[#78716C] dark:text-[#A1A1AA]'
              }`}
            >
              {!isShowingTranslated && (
                <motion.span
                  layoutId="editor-orig-trans-pill"
                  transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                  className="absolute inset-0 -z-10 rounded-full bg-white dark:bg-[#383841] shadow-xs"
                />
              )}
              Orig.
            </button>
            <button
              type="button"
              onClick={() => setShowTranslated(true)}
              className={`relative z-10 min-h-[36px] px-2.5 rounded-full text-[11px] font-medium transition-colors cursor-pointer ${
                isShowingTranslated
                  ? 'text-white'
                  : 'text-[#78716C] dark:text-[#A1A1AA]'
              }`}
            >
              {isShowingTranslated && (
                <motion.span
                  layoutId="editor-orig-trans-pill"
                  transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                  className="absolute inset-0 -z-10 rounded-full bg-[#D94126] shadow-xs"
                />
              )}
              {getLanguageShortCode(activePage?.translatedLang)}
            </button>
          </div>
        )}

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              const nextStarred = !doc.starred;
              applyDocUpdate({
                ...docRef.current,
                starred: nextStarred,
                updatedAt: new Date().toISOString(),
              });
              onToast(nextStarred ? 'Ajouté aux favoris.' : 'Retiré des favoris.');
            }}
            aria-label={doc.starred ? 'Retirer des favoris' : 'Ajouter aux favoris'}
            aria-pressed={Boolean(doc.starred)}
            title={doc.starred ? 'Retirer des favoris' : 'Ajouter aux favoris'}
            data-testid="editor-star-button"
            className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full transition cursor-pointer shrink-0 ${
              doc.starred
                ? 'text-[#D94126] bg-[#FEF2F0] dark:bg-[#2F1D19]'
                : 'text-[#78716C] dark:text-[#A1A1AA] hover:text-[#D94126] hover:bg-[#EFEDE8] dark:hover:bg-[#242429]'
            }`}
          >
            <Star className={`w-[18px] h-[18px] ${doc.starred ? 'fill-current' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => {
              setDrawer('none');
              setAddingPageScanner(true);
            }}
            aria-label="Ajouter une page au document"
            title="Ajouter une page"
            data-testid="add-page-button"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#242429] transition cursor-pointer shrink-0"
          >
            <Plus className="w-[19px] h-[19px]" />
          </button>

          <button
            type="button"
            onClick={() => setConfirmAction({ kind: 'delete' })}
            aria-label="Supprimer le document"
            title="Supprimer tout le document"
            data-testid="delete-doc-button"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-[#78716C] dark:text-[#A1A1AA] hover:text-[#B91C1C] hover:bg-[#FEF2F2] dark:hover:bg-[#2B1718] transition cursor-pointer shrink-0"
          >
            <Trash2 className="w-[18px] h-[18px]" />
          </button>
        </div>
      </header>

      {/* Main Document Canvas */}
      <main
        className={`relative flex-1 min-h-0 flex flex-col items-center justify-center p-3 sm:p-6 gap-2.5 ${
          activeImageUrl && !adjustingEdges ? 'overflow-hidden' : 'overflow-auto'
        }`}
      >
        {adjustingEdges && activePage ? (
          <div className="flex flex-col items-center gap-4 w-full h-full justify-center">
            <div
              ref={adjustContainerRef}
              className="relative inline-flex items-center justify-center max-w-full max-h-[calc(100dvh-14.5rem)] rounded-2xl overflow-hidden bg-[#161618] touch-none shadow-2xl"
            >
              <img
                src={activePage.rawDataUrl}
                alt="Ajuster les bords"
                className="block w-auto h-auto max-w-full max-h-[calc(100dvh-14.5rem)] object-contain pointer-events-none select-none"
              />
              <svg
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="absolute inset-0 w-full h-full pointer-events-none"
              >
                <defs>
                  <mask id="editor-cutout-mask">
                    <rect width="100" height="100" fill="white" />
                    <polygon points={quadToPointsAttr(adjustQuad)} fill="black" />
                  </mask>
                </defs>
                <rect
                  width="100"
                  height="100"
                  fill="rgba(0,0,0,0.45)"
                  mask="url(#editor-cutout-mask)"
                />
                <polygon
                  points={quadToPointsAttr(adjustQuad)}
                  fill="rgba(217,65,38,0.12)"
                  stroke="#E05A3E"
                  strokeWidth="0.8"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              {adjustQuad.map((p, idx) => {
                const isDragging = draggingCorner === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    aria-label={`Déplacer le coin ${idx + 1}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      (e.currentTarget as HTMLButtonElement).setPointerCapture(e.pointerId);
                      setDraggingCorner(idx);
                    }}
                    style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 w-12 h-12 rounded-full flex items-center justify-center cursor-grab active:cursor-grabbing"
                  >
                    <span
                      className={`rounded-full border-2 border-white shadow-lg transition-transform ${
                        isDragging
                          ? 'w-7 h-7 bg-[#E05A3E] ring-8 ring-[#E05A3E]/30 scale-110'
                          : 'w-5 h-5 bg-[#D94126] ring-4 ring-[#D94126]/25'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setAdjustingEdges(false)}
                className="h-11 px-5 rounded-full bg-[#E5E2DB] dark:bg-[#25252B] text-sm font-medium text-[#141413] dark:text-white cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={applyEdgeAdjust}
                className="h-11 px-6 rounded-full bg-[#D94126] hover:bg-[#BE351D] text-white text-sm font-semibold flex items-center gap-2 cursor-pointer"
              >
                <Check className="w-4 h-4" />
                <span>Valider les bords</span>
              </button>
            </div>
          </div>
        ) : activeImageUrl ? (
          <>
            <ZoomablePageStage
              resetKey={activePage?.id || doc.id}
              canSwipePages={doc.pages.length > 1 && !translating}
              canGoPrev={pageIdx > 0}
              canGoNext={pageIdx < doc.pages.length - 1}
              onSwipePage={(dir) =>
                setPageIdx((i) =>
                  dir === 'next' ? Math.min(doc.pages.length - 1, i + 1) : Math.max(0, i - 1)
                )
              }
              className="flex-1 min-h-0 w-full"
            >
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={activePage?.id || pageIdx}
                  initial={{ opacity: 0.72, scale: 0.985 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0.65, scale: 0.985 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="relative inline-flex max-h-full max-w-full rounded-2xl bg-white shadow-[0_18px_56px_rgba(20,20,19,0.16)] dark:shadow-[0_22px_68px_rgba(0,0,0,0.65)] border border-[#E5E2DB] dark:border-[#2C2C32] overflow-hidden"
                >
                  <img
                    ref={imgRef}
                    src={activeImageUrl}
                    alt={doc.title}
                    draggable={false}
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      const w = el.offsetWidth || el.getBoundingClientRect().width;
                      const h = el.offsetHeight || el.getBoundingClientRect().height;
                      if (w > 0 && h > 0) {
                        setImgSize({ w, h });
                      }
                    }}
                    className={`block w-auto max-w-full object-contain select-none ${
                      doc.pages.length > 1
                        ? 'max-h-[calc(100vh-17.5rem)] sm:max-h-[calc(100vh-16rem)]'
                        : 'max-h-[calc(100vh-12.5rem)]'
                    }`}
                  />

                  {/* Pixel-Calibrated Invisible Selectable Text Layer matching exact glyph height, width & rotation */}
                  {activeBlocks.length > 0 && imgSize.w > 0 && imgSize.h > 0 && (
                    <div
                      aria-label="Couche de texte sélectionnable"
                      data-ocr-layer="true"
                      className="absolute inset-0 pointer-events-auto overflow-hidden"
                    >
                      {activeBlocks.map((block, idx) => {
                        const text = block.text?.trim();
                        if (!text) return null;
                        const unitW = measureTextWidthAt100Px(text, Boolean(block.bold));
                        const m = computeCalibratedOcrMetrics(
                          block.box,
                          imgSize.w,
                          imgSize.h,
                          unitW,
                          block.angleDeg ?? 0
                        );
                        const originX =
                          block.align === 'center' ? 'center' : block.align === 'right' ? 'right' : 'left';
                        const typo = resolveBlockTypography(block);
                        const runs = parseInlineBoldRuns(
                          block.formattedText || block.text || '',
                          Boolean(block.bold)
                        );
                        return (
                          <div
                            key={idx}
                            style={{
                              left: `${m.leftPx}px`,
                              top: `${m.topPx}px`,
                              width: `${m.widthPx}px`,
                              height: `${m.heightPx}px`,
                              transform: m.rotateDeg !== 0 ? `rotate(${m.rotateDeg}deg)` : undefined,
                              transformOrigin: 'center center',
                            }}
                            className="absolute overflow-visible pointer-events-none"
                          >
                            <span
                              style={{
                                fontSize: `${m.fontSizePx}px`,
                                lineHeight: `${m.heightPx}px`,
                                fontWeight: typo.fontWeight,
                                fontStyle: typo.fontStyleCss,
                                textDecoration: typo.underline ? 'underline' : 'none',
                                fontFamily: typo.fontFamily,
                                transform: `scaleX(${m.scaleX})`,
                                transformOrigin: `${originX} center`,
                                left: block.align === 'right' ? 'auto' : 0,
                                right: block.align === 'right' ? 0 : 'auto',
                              }}
                              className="absolute top-0 whitespace-nowrap text-transparent selection:bg-[#D94126]/32 selection:text-transparent cursor-text pointer-events-auto"
                              title={text}
                            >
                              {runs.map((run, rIdx) => (
                                <span
                                  key={rIdx}
                                  style={{
                                    fontWeight: run.bold ? Math.max(700, typo.fontWeight) : typo.fontWeight,
                                  }}
                                >
                                  {run.text}
                                </span>
                              ))}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Creative multi-stage Translation Motion Design + optical reveal wipe */}
                  {translating && activePage && (
                    <TranslationRevealOverlay
                      phase={transState.phase}
                      targetLanguage={transState.targetLanguage}
                      blocks={activePage.ocrBlocks || []}
                      revealUrl={transState.revealUrl}
                      onRevealComplete={handleTranslationRevealComplete}
                      onCancel={() => stopPageTranslation(doc.id, activePage.id)}
                    />
                  )}

                  {/* Non-blocking hairline optical shimmer sweep while swapping Original <-> N&B */}
                  {reprocessing && !translating && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl"
                    >
                      <div className="absolute inset-y-0 w-2/5 -skew-x-12 bg-gradient-to-r from-transparent via-white/45 dark:via-white/20 to-transparent animate-paper-sweep" />
                    </div>
                  )}
                </motion.div>
              </AnimatePresence>
            </ZoomablePageStage>

            {/* Honest compact action strip when current page has no detected text */}
            {activePage &&
              !translating &&
              !adjustingEdges &&
              !isShowingTranslated &&
              activeBlocks.length === 0 &&
              !activeDisplayText.trim() && (
                <div
                  data-testid="empty-ocr-strip"
                  className="shrink-0 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-white/90 dark:bg-[#1D1D22]/90 border border-[#E5E2DB] dark:border-[#2C2C32] shadow-sm text-[11px]"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
                  <span className="text-[#57534E] dark:text-[#D4D4D8]">
                    Aucun texte détecté sur cette page
                  </span>
                  <button
                    type="button"
                    disabled={ocrRetrying}
                    onClick={() => void handleRunPageOcr()}
                    className="font-semibold text-[#D94126] hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    {ocrRetrying ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>Lecture…</span>
                      </>
                    ) : (
                      <span>Lire le texte</span>
                    )}
                  </button>
                </div>
              )}

            {/* Tactile multi-page strip for tap switching, long-press drag reorder, and drag-to-trash */}
            {doc.pages.length > 1 && (
              <div className="shrink-0 w-full flex justify-center">
                <PageStripBar
                  pages={doc.pages}
                  activeIdx={pageIdx}
                  onSelectPage={setPageIdx}
                  onReorderPages={handleReorderPages}
                  onDeletePage={handleDeleteSinglePage}
                />
              </div>
            )}
          </>
        ) : (
          <div className="max-w-xl w-full rounded-2xl bg-white dark:bg-[#19191D] border border-[#E5E2DB] dark:border-[#2C2C32] p-6 space-y-4">
            <h2 className="text-lg font-semibold text-[#141413] dark:text-[#F5F4F0]">{doc.title}</h2>
            <p className="text-sm leading-relaxed text-[#57534E] dark:text-[#A1A1AA] whitespace-pre-wrap">
              {doc.summary || doc.ocrText || 'Document importé.'}
            </p>
          </div>
        )}

        {/* Desktop Multi-page Arrows */}
        {doc.pages.length > 1 && !adjustingEdges && (
          <>
            <button
              type="button"
              disabled={pageIdx === 0}
              onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
              aria-label="Page précédente"
              className="hidden sm:flex absolute left-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/90 dark:bg-[#222228]/90 shadow-md items-center justify-center disabled:opacity-30 cursor-pointer"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <button
              type="button"
              disabled={pageIdx === doc.pages.length - 1}
              onClick={() => setPageIdx((i) => Math.min(doc.pages.length - 1, i + 1))}
              aria-label="Page suivante"
              className="hidden sm:flex absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/90 dark:bg-[#222228]/90 shadow-md items-center justify-center disabled:opacity-30 cursor-pointer"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </>
        )}

        {/* Integrated Slide-Up Contextual Sheets */}
        <AnimatePresence>
          {drawer !== 'none' && (
            <>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setDrawer('none')}
                className="fixed inset-x-0 top-14 sm:top-16 bottom-[64px] z-40 bg-black/32"
              />
              <motion.div
                initial={{ y: '100%' }}
                animate={{ y: 0 }}
                exit={{ y: '100%' }}
                transition={{ type: 'spring', stiffness: 360, damping: 34 }}
                className="fixed inset-x-0 bottom-[64px] z-40 mx-auto max-w-xl rounded-t-3xl bg-white/[0.98] dark:bg-[#17171B]/[0.98] border-t border-x border-[#E5E2DB] dark:border-white/10 shadow-[0_-18px_48px_rgba(0,0,0,0.24)] max-h-[74vh] flex flex-col overflow-hidden"
              >
                <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E5E2DB]/80 dark:border-white/10 shrink-0">
                  <h3 className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] flex items-center gap-2">
                    {drawer === 'retouch' && 'Retoucher le scan'}
                    {drawer === 'translate' && 'Traduire sur l’image'}
                    {drawer === 'insights' && (
                      <>
                        <GeminiSparkle id="drawer-title-sp" className="w-4 h-4 animate-sparkle-breathe" />
                        <span>Analyse &amp; questions</span>
                      </>
                    )}
                    {drawer === 'export' && 'Exporter le document'}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setDrawer('none')}
                    aria-label="Fermer le panneau"
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-full text-[#78716C] hover:bg-[#EFEDE8] dark:hover:bg-[#25252B] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div
                  className={
                    drawer === 'insights'
                      ? 'flex-1 min-h-0 flex flex-col px-5 pt-4 pb-4 overflow-hidden'
                      : 'p-5 overflow-y-auto space-y-4'
                  }
                >
                  {/* RETOUCH — exact same options as ScannerView for total consistency */}
                  {drawer === 'retouch' && activePage && (
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-[#78716C] dark:text-[#A1A1AA]">
                          Rendu du papier
                        </p>
                        <div className="flex rounded-full bg-[#EFEDE8] dark:bg-[#25252B] p-1 relative">
                          {LOOK_OPTIONS.map((opt) => {
                            const active = activePage.look === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                disabled={reprocessing}
                                onClick={() => rerenderPage({ look: opt.id })}
                                className={`relative z-10 flex-1 h-10 rounded-full text-xs font-semibold transition cursor-pointer ${
                                  active
                                    ? 'text-[#141413] dark:text-white'
                                    : 'text-[#78716C] dark:text-[#A1A1AA]'
                                }`}
                              >
                                {active && (
                                  <motion.span
                                    layoutId="editor-look-pill"
                                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                                    className="absolute inset-0 -z-10 rounded-full bg-white dark:bg-[#3A3A44] shadow-xs"
                                  />
                                )}
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2.5">
                        <button
                          type="button"
                          disabled={reprocessing}
                          onClick={openEdgeAdjust}
                          className="h-12 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126] flex items-center justify-center gap-2 text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] transition cursor-pointer"
                        >
                          <Crop className="w-4 h-4 text-[#D94126]" />
                          Bords
                        </button>
                        <button
                          type="button"
                          disabled={reprocessing}
                          onClick={() =>
                            rerenderPage({ rotation: (activePage.rotation + 90) % 360 })
                          }
                          className="h-12 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126] flex items-center justify-center gap-2 text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] transition cursor-pointer"
                        >
                          <RotateCw className="w-4 h-4" />
                          Pivoter
                        </button>
                      </div>

                      {doc.pages.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            const targetIdx = pageIdx;
                            setDrawer('none');
                            handleDeleteSinglePage(targetIdx);
                          }}
                          className="w-full h-11 rounded-2xl border border-[#FECACA] dark:border-[#5C2324] bg-[#FEF2F2] dark:bg-[#2B1718] hover:bg-[#FEE2E2] text-xs font-semibold text-[#B91C1C] dark:text-[#F87171] flex items-center justify-center gap-2 transition cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                          <span>Supprimer la page {pageIdx + 1} sur {doc.pages.length}</span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* TRANSLATE IN PLACE — Ergonomic Smart Search & Flags */}
                  {drawer === 'translate' && (() => {
                    const filteredLangs = filterLanguages(langSearch, doc.language);
                    const suggestedLang = getSuggestedTargetLanguage(doc.language);
                    const hasQuery = langSearch.trim().length > 0;
                    const visibleLangs =
                      hasQuery || showAllLanguages ? filteredLangs : filteredLangs.slice(0, 10);

                    return (
                      <div className="space-y-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs text-[#78716C] dark:text-[#A1A1AA]">
                            Remplacement visuel sur la page avec mise en page et gras conservés.
                          </p>
                          {doc.language && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#F5F4F0] dark:bg-[#232329] px-2.5 py-1 text-[11px] font-medium text-[#57534E] dark:text-[#D4D4D8]">
                              Source : {doc.language}
                            </span>
                          )}
                        </div>

                        {(!activePage?.ocrBlocks || activePage.ocrBlocks.length === 0) && !translateError && (
                          <div className="text-xs text-[#92400E] dark:text-[#FCD34D] bg-[#FFFBEB] dark:bg-[#2A2010] border border-[#FDE68A]/80 dark:border-[#5C4418] rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3">
                            <span className="min-w-0 leading-snug">
                              Aucun texte détecté sur cette page pour le moment.
                            </span>
                            <button
                              type="button"
                              disabled={ocrRetrying || !activePage}
                              onClick={() => void handleRunPageOcr()}
                              className="inline-flex items-center gap-1 font-semibold text-[#D94126] hover:underline shrink-0 cursor-pointer disabled:opacity-50"
                            >
                              {ocrRetrying ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <RotateCw className="w-3 h-3" />
                              )}
                              <span>{ocrRetrying ? 'Lecture…' : 'Lire le texte'}</span>
                            </button>
                          </div>
                        )}

                        {translateError && (
                          <div className="text-xs text-[#B91C1C] bg-[#FEF2F2] dark:bg-[#2B1718] rounded-xl px-3.5 py-2.5 space-y-2">
                            <p>{translateError}</p>
                            {(!activePage?.ocrBlocks || activePage.ocrBlocks.length === 0) && (
                              <button
                                type="button"
                                disabled={ocrRetrying}
                                onClick={() => void handleRunPageOcr()}
                                className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-2 hover:opacity-80 cursor-pointer disabled:opacity-50"
                              >
                                {ocrRetrying ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <RotateCw className="w-3 h-3" />
                                )}
                                <span>{ocrRetrying ? 'Analyse en cours…' : 'Réanalyser le texte (OCR)'}</span>
                              </button>
                            )}
                          </div>
                        )}

                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (filteredLangs[0] && !translating) {
                              handleTranslatePage(filteredLangs[0].name);
                            }
                          }}
                          className="relative"
                        >
                          <Search className="w-4 h-4 text-[#78716C] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="search"
                            value={langSearch}
                            onChange={(e) => setLangSearch(e.target.value)}
                            placeholder="Rechercher une langue (ex : Japonais, Español, pt…)"
                            aria-label="Rechercher une langue cible"
                            className="w-full h-11 pl-10 pr-10 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-[#F5F4F0]/70 dark:bg-[#232329]/80 text-sm text-[#141413] dark:text-[#F5F4F0] placeholder:text-[#A8A29E] focus:outline-none focus:ring-2 focus:ring-[#D94126]/30 focus:border-[#D94126]"
                          />
                          {langSearch && (
                            <button
                              type="button"
                              onClick={() => setLangSearch('')}
                              aria-label="Effacer la recherche de langue"
                              className="w-8 h-8 flex items-center justify-center rounded-full text-[#78716C] hover:bg-[#E5E2DB]/70 dark:hover:bg-[#32323A] absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </form>

                        {visibleLangs.length === 0 ? (
                          <div className="py-6 text-center rounded-2xl border border-dashed border-[#E5E2DB] dark:border-[#2C2C32] space-y-2">
                            <p className="text-xs text-[#78716C] dark:text-[#A1A1AA]">
                              Aucune langue trouvée pour « {langSearch} ».
                            </p>
                            <button
                              type="button"
                              onClick={() => setLangSearch('')}
                              className="text-xs font-semibold text-[#D94126] hover:underline cursor-pointer"
                            >
                              Afficher les langues populaires
                            </button>
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {visibleLangs.map((lang) => {
                              const isCurrent = activePage?.translatedLang === lang.name;
                              const isSuggested = !hasQuery && lang.name === suggestedLang && !isCurrent;
                              return (
                                <button
                                  key={lang.code}
                                  type="button"
                                  disabled={translating}
                                  onClick={() => handleTranslatePage(lang.name)}
                                  className={`min-h-[52px] px-3 py-2 rounded-2xl border flex items-center justify-between gap-2.5 text-left transition cursor-pointer disabled:opacity-50 ${
                                    isCurrent
                                      ? 'border-[#D94126] bg-[#FDF1EE] dark:bg-[#2A1916]'
                                      : 'border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126]/65 hover:bg-[#F5F4F0]/75 dark:hover:bg-[#222228]'
                                  }`}
                                >
                                  <div className="flex items-center gap-3 min-w-0">
                                    <LanguageFlag
                                      countryCode={lang.countryCode}
                                      className="w-7 h-7 shrink-0"
                                    />
                                    <div className="min-w-0">
                                      <p className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                                        {lang.name}
                                      </p>
                                      <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                                        {lang.nativeName}
                                      </p>
                                    </div>
                                  </div>
                                  {isCurrent ? (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-[#D94126] text-white px-2 py-0.5 text-[10px] font-semibold shrink-0">
                                      <Check className="w-3 h-3" />
                                      Actif
                                    </span>
                                  ) : isSuggested ? (
                                    <span className="rounded-full bg-[#EFEDE8] dark:bg-[#2E2E36] px-2 py-0.5 text-[10px] font-medium text-[#57534E] dark:text-[#D4D4D8] shrink-0">
                                      Suggéré
                                    </span>
                                  ) : (
                                    <span className="text-[11px] font-mono text-[#A8A29E] shrink-0">
                                      {lang.code.toUpperCase()}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {!hasQuery && TRANSLATION_LANGUAGES.length > 10 && (
                          <button
                            type="button"
                            onClick={() => setShowAllLanguages((v) => !v)}
                            className="w-full h-10 rounded-xl bg-[#F5F4F0] dark:bg-[#232329] hover:bg-[#EFEDE8] dark:hover:bg-[#2C2C34] text-xs font-semibold text-[#57534E] dark:text-[#D4D4D8] transition cursor-pointer"
                          >
                            {showAllLanguages
                              ? 'Réduire la liste'
                              : `Voir toutes les langues (${TRANSLATION_LANGUAGES.length})`}
                          </button>
                        )}
                      </div>
                    );
                  })()}

                  {/* UNIFIED ANALYSER: Proactive quality banner + Summary + live conversation */}
                  {drawer === 'insights' && (
                    <div className="flex-1 min-h-0 flex flex-col gap-3">
                      <div className="flex-1 min-h-0 space-y-3 overflow-y-auto pr-1">
                        {/* Proactive Readability Warning when any page looks blurry, empty, or doubtful */}
                        {docQualityReport.flaggedPages.length > 0 && (
                          <div
                            data-testid="proactive-quality-alert"
                            className="rounded-2xl bg-[#FFFBEB] dark:bg-[#2A2010] border border-[#FDE68A] dark:border-[#5C4418] p-3.5 space-y-2.5"
                          >
                            <div className="flex items-start gap-2.5">
                              <AlertTriangle className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <p className="text-xs font-semibold text-[#92400E] dark:text-[#FCD34D]">
                                  {doc.pages.length > 1
                                    ? `Page ${docQualityReport.flaggedPages[0].pageNumber}/${doc.pages.length} peu lisible ou douteuse`
                                    : 'Lisibilité fragile détectée sur ce document'}
                                </p>
                                <p className="text-[11px] text-[#B45309] dark:text-[#FDE68A]/85 leading-snug">
                                  {docQualityReport.flaggedPages[0].reason}
                                </p>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleTriggerInlineRetake(docQualityReport.flaggedPages[0])}
                              className="w-full h-9 px-3 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white text-xs font-semibold inline-flex items-center justify-center gap-2 transition cursor-pointer"
                            >
                              <Camera className="w-3.5 h-3.5" />
                              <span>
                                {doc.pages.length > 1
                                  ? `Refaire la page ${docQualityReport.flaggedPages[0].pageNumber} avec la caméra`
                                  : 'Refaire ce document avec la caméra'}
                              </span>
                            </button>
                          </div>
                        )}

                        {/* Opening assistant card with summary, key fields & actions */}
                        <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#232329] p-4 space-y-3 border border-[#E5E2DB]/70 dark:border-[#2F2F38]">
                          <div className="flex items-start justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide">
                              <GeminiSparkle id="summary-card-sp" className="w-3.5 h-3.5 shrink-0" solid />
                              <span className="gemini-text-gradient">Résumé</span>
                            </span>
                            {activeDisplayText?.trim() ? (
                              <button
                                type="button"
                                onClick={handleCopyText}
                                aria-label="Copier le texte détecté"
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#78716C] dark:text-[#A1A1AA] hover:text-[#141413] dark:hover:text-white transition cursor-pointer"
                              >
                                {copied ? (
                                  <>
                                    <Check className="w-3 h-3 text-[#10B981]" />
                                    <span className="text-[#10B981]">Copié</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" />
                                    <span>Copier le texte</span>
                                  </>
                                )}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={ocrRetrying || !activePage}
                                onClick={() => void handleRunPageOcr()}
                                data-testid="retry-ocr-button"
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#D94126] hover:opacity-80 transition cursor-pointer disabled:opacity-50"
                              >
                                {ocrRetrying ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <RotateCw className="w-3 h-3" />
                                )}
                                <span>{ocrRetrying ? 'Lecture…' : 'Lire le texte'}</span>
                              </button>
                            )}
                          </div>
                          {ocrRetryError && !activeDisplayText?.trim() && (
                            <p className="text-[11px] text-[#B91C1C] dark:text-[#FCA5A5] bg-[#FEF2F2] dark:bg-[#2B1718] rounded-xl px-3 py-2">
                              {ocrRetryError}
                            </p>
                          )}
                          <p className="text-sm leading-relaxed text-[#141413] dark:text-[#F5F4F0]">
                            {doc.summary ||
                              (!activeDisplayText?.trim()
                                ? 'Aucun texte lisible n’a encore été extrait. Touchez « Lire le texte » pour relancer la détection.'
                                : 'Aucun résumé disponible pour ce document.')}
                          </p>
                          {doc.keyFields.length > 0 && (
                            <div className="grid grid-cols-2 gap-2 pt-0.5">
                              {doc.keyFields.map((f, i) => (
                                <div
                                  key={i}
                                  className="rounded-xl bg-white/85 dark:bg-[#19191D] px-3 py-2 border border-[#E5E2DB]/60 dark:border-[#2C2C32]"
                                >
                                  <p className="text-[10px] font-medium uppercase tracking-wide text-[#78716C] dark:text-[#A1A1AA]">
                                    {f.label}
                                  </p>
                                  <p className="text-xs sm:text-sm font-medium text-[#141413] dark:text-[#F5F4F0] truncate">
                                    {f.value}
                                  </p>
                                </div>
                              ))}
                            </div>
                          )}
                          {doc.actionItems.length > 0 && (
                            <div className="space-y-1.5 pt-1 border-t border-[#E5E2DB]/70 dark:border-[#2F2F38]">
                              <p className="text-[11px] font-medium text-[#78716C] dark:text-[#A1A1AA]">
                                À faire
                              </p>
                              <ul className="space-y-1">
                                {doc.actionItems.map((item, i) => (
                                  <li
                                    key={i}
                                    className="text-xs sm:text-sm text-[#141413] dark:text-[#F5F4F0] flex gap-2"
                                  >
                                    <span className="text-[#D94126]">•</span>
                                    <span>{item}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>

                        {/* Quick-action chips when conversation hasn't started yet */}
                        {chatMessages.length === 0 && (
                          <motion.div
                            initial={{ opacity: 0, y: 6 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.25, delay: 0.06 }}
                            className="flex flex-wrap gap-1.5 pt-0.5"
                          >
                            {[
                              { label: 'Vérifier la lisibilité', prompt: 'Vérifie si ce document ou une de ses pages est illisible ou floue' },
                              { label: 'Traduire en anglais', prompt: 'Traduis ce document en anglais' },
                              { label: 'Renommer proprement', prompt: 'Renomme ce document avec un titre court et clair en français' },
                              ...(allDocs && allDocs.length > 1
                                ? [{ label: 'Trier ma galerie', prompt: 'Analyse tous mes documents et trie ma galerie du plus urgent ou important au moins urgent' }]
                                : []),
                              ...(activePage
                                ? [{ label: 'Passer en N&B', prompt: 'Passe ce document en noir et blanc' }]
                                : []),
                              { label: 'Exporter en PDF', prompt: 'Exporte ce document en PDF' },
                              { label: 'Ouvrir dans Gmail', prompt: 'Prépare ce document dans Gmail' },
                            ].map((chip) => (
                              <motion.button
                                key={chip.label}
                                type="button"
                                whileHover={{ scale: 1.02 }}
                                whileTap={{ scale: 0.96 }}
                                onClick={() => sendQuickPrompt(chip.prompt)}
                                disabled={chatLoading}
                                className="h-8 px-3 rounded-full border border-[#E5E2DB] dark:border-[#2F2F38] bg-white dark:bg-[#1E1E24] hover:border-[#D94126] hover:text-[#D94126] text-[11px] font-medium text-[#57534E] dark:text-[#D4D4D8] transition cursor-pointer disabled:opacity-45"
                              >
                                {chip.label}
                              </motion.button>
                            ))}
                          </motion.div>
                        )}

                        {/* Follow-up conversation thread with live streaming, action cards, retake camera & undo */}
                        {chatMessages.map((m, idx) => {
                          const actionOpenDocIds = (m.actions || [])
                            .map((a) => a.openDocId)
                            .filter((id): id is string => Boolean(id));
                          const { displayContent, mentionedDocs } =
                            m.role === 'assistant' && m.content
                              ? extractMentionedDocuments(m.content, allDocsRef.current, {
                                  excludeDocIds: [doc.id, ...actionOpenDocIds],
                                })
                              : { displayContent: m.content, mentionedDocs: [] };

                          return (
                            <motion.div
                              key={m.id}
                              initial={{ opacity: 0, y: 8, scale: 0.985 }}
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                              className={`rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed space-y-2 ${
                                m.role === 'user'
                                  ? 'bg-[#141413] text-white dark:bg-[#F5F4F0] dark:text-[#141413] ml-8'
                                  : m.error
                                  ? 'bg-[#FEF2F2] dark:bg-[#2B1718] text-[#B91C1C] dark:text-[#FCA5A5] mr-4'
                                  : m.stopped && !m.content.trim() && !m.actions?.length
                                  ? 'bg-[#F5F4F0] dark:bg-[#232329] text-[#78716C] dark:text-[#A1A1AA] mr-4 italic text-xs'
                                  : 'bg-[#F5F4F0] dark:bg-[#232329] text-[#141413] dark:text-[#F5F4F0] mr-4'
                              }`}
                            >
                              {m.error ? (
                                <>
                                  <p>{m.error}</p>
                                  {!chatLoading && (
                                    <button
                                      type="button"
                                      onClick={() => handleRetryQuestion(idx)}
                                      className="text-xs font-semibold underline underline-offset-2 hover:opacity-80 cursor-pointer"
                                    >
                                      Réessayer
                                    </button>
                                  )}
                                </>
                              ) : m.streaming && !m.content && !m.actions?.length ? (
                                <span className="inline-flex items-center gap-2 text-xs text-[#78716C] dark:text-[#A1A1AA]">
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#D94126]" />
                                  <span>Analyse en cours…</span>
                                </span>
                              ) : displayContent ? (
                                <>
                                  <p className="whitespace-pre-wrap">
                                    {m.role === 'assistant'
                                      ? displayContent.split(/(\*\*[^*\n]+\*\*)/g).map((part, pIdx) =>
                                          part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
                                            <strong key={pIdx} className="font-semibold">
                                              {part.slice(2, -2)}
                                            </strong>
                                          ) : (
                                            <React.Fragment key={pIdx}>{part}</React.Fragment>
                                          )
                                        )
                                      : displayContent}
                                    {m.streaming && (
                                      <span
                                        aria-hidden="true"
                                        className="inline-block w-1.5 h-3.5 ml-0.5 align-middle bg-[#D94126] animate-pulse rounded-[1px]"
                                      />
                                    )}
                                  </p>
                                  {m.stopped && m.content !== 'Requête interrompue.' && (
                                    <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] italic">
                                      Réponse interrompue
                                    </p>
                                  )}
                                </>
                              ) : null}

                              {mentionedDocs.length > 0 && onOpenDocument && (
                                <div className="space-y-1.5">
                                  {mentionedDocs.map((docItem) => (
                                    <ChatDocumentCard
                                      key={docItem.id}
                                      doc={docItem}
                                      onOpen={(id) => onOpenDocument(id)}
                                    />
                                  ))}
                                </div>
                              )}

                              {m.actions && m.actions.length > 0 && (
                                <div className="space-y-1.5">
                                  {m.actions.map((act) => {
                                    if (act.retakeRequest) {
                                      return (
                                        <ChatCameraRetakeCard
                                          key={act.id}
                                          request={act.retakeRequest}
                                          existingCategories={existingCategories}
                                          galleryContext={galleryContext}
                                          onApplyReplacement={(targetDocId, targetPageIdx, payload) =>
                                            handleApplyChatRetakeReplacement(
                                              targetDocId,
                                              targetPageIdx,
                                              payload,
                                              act.id
                                            )
                                          }
                                        />
                                      );
                                    }

                                    const isUndone = Boolean(undoneActionIds[act.id]);
                                    const undoRemainingSecs = act.undoExpiresAt
                                      ? Math.max(0, Math.ceil((act.undoExpiresAt - nowMs) / 1000))
                                      : null;
                                    const isUndoExpired =
                                      undoRemainingSecs !== null && undoRemainingSecs <= 0;
                                    const ActionIcon =
                                      act.status === 'error' || act.status === 'warning'
                                        ? AlertTriangle
                                        : act.name === 'translate_document' ||
                                          act.name === 'translate_all_pages' ||
                                          act.name === 'toggle_translation_view'
                                        ? Languages
                                        : act.name === 'export_pdf'
                                        ? FileDown
                                        : act.name === 'export_image'
                                        ? ImageIcon
                                        : act.name === 'open_gmail_draft'
                                        ? Mail
                                        : act.name === 'save_to_drive'
                                        ? FolderUp
                                        : act.name === 'add_tag' ||
                                          act.name === 'remove_tag' ||
                                          act.name === 'change_category' ||
                                          act.name === 'batch_categorize'
                                        ? Tag
                                        : act.name === 'sort_gallery' ||
                                          act.name === 'move_document_position' ||
                                          act.name === 'reorder_pages'
                                        ? ArrowUpDown
                                        : act.name === 'delete_pages' || act.name === 'delete_document'
                                        ? Trash2
                                        : act.name === 'toggle_star'
                                        ? Star
                                        : act.name === 'apply_filter' ||
                                          act.name === 'rotate_page' ||
                                          act.name === 'retouch_page'
                                        ? Wand2
                                        : CheckCircle2;
                                    return (
                                      <motion.div
                                        key={act.id}
                                        initial={{ opacity: 0, y: 6, scale: 0.96 }}
                                        animate={{ opacity: 1, y: 0, scale: 1 }}
                                        transition={{ type: 'spring', stiffness: 420, damping: 28 }}
                                        className={`flex items-center justify-between gap-2.5 rounded-xl px-3 py-2 border text-xs ${
                                          act.status === 'error'
                                            ? 'bg-[#FEF2F2] dark:bg-[#2B1718] border-[#FECACA] dark:border-[#5C2020] text-[#991B1B] dark:text-[#FCA5A5]'
                                            : act.status === 'warning'
                                            ? 'bg-[#FFFBEB] dark:bg-[#2A2112] border-[#FDE68A] dark:border-[#5C4418] text-[#92400E] dark:text-[#FCD34D]'
                                            : isUndone
                                            ? 'bg-white/60 dark:bg-[#1A1A20] border-[#E5E2DB] dark:border-[#2F2F38] text-[#78716C] line-through'
                                            : 'bg-white dark:bg-[#19191E] border-[#10B981]/35 text-[#141413] dark:text-[#F5F4F0]'
                                        }`}
                                      >
                                        <div className="flex items-center gap-2 min-w-0">
                                          <ActionIcon
                                            className={`w-3.5 h-3.5 shrink-0 ${
                                              act.status === 'error'
                                                ? 'text-[#DC2626]'
                                                : act.status === 'warning'
                                                ? 'text-[#D97706]'
                                                : isUndone
                                                ? 'text-[#78716C]'
                                                : 'text-[#10B981]'
                                            }`}
                                          />
                                          <div className="min-w-0">
                                            <p className="font-semibold truncate">{act.label}</p>
                                            {act.detail && (
                                              <p className="text-[11px] opacity-75 truncate">{act.detail}</p>
                                            )}
                                          </div>
                                        </div>
                                        {act.openDocId && onOpenDocument && (
                                          <button
                                            type="button"
                                            onClick={() => onOpenDocument(act.openDocId!)}
                                            className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] font-medium text-[#78716C] hover:text-[#141413] dark:hover:text-white hover:bg-[#EFEDE8] dark:hover:bg-[#2A2A32] shrink-0 transition cursor-pointer"
                                          >
                                            <span>Ouvrir</span>
                                            <ExternalLink className="w-3 h-3" />
                                          </button>
                                        )}
                                        {(act.undoSnapshot || (act.undoDocsSnapshot && onReplaceDocs)) &&
                                          !isUndone &&
                                          !isUndoExpired && (
                                            <button
                                              type="button"
                                              onClick={() => handleUndoChatAction(act)}
                                              className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] font-medium text-[#78716C] hover:text-[#141413] dark:hover:text-white hover:bg-[#EFEDE8] dark:hover:bg-[#2A2A32] shrink-0 transition cursor-pointer"
                                            >
                                              <Undo2 className="w-3 h-3" />
                                              <span>
                                                {undoRemainingSecs !== null
                                                  ? `Restaurer (${undoRemainingSecs}s)`
                                                  : 'Annuler'}
                                              </span>
                                            </button>
                                          )}
                                        {isUndone && (
                                          <span className="text-[10px] font-medium shrink-0 no-underline">
                                            {act.name === 'delete_document' || act.name === 'delete_pages'
                                              ? 'Restauré'
                                              : 'Annulé'}
                                          </span>
                                        )}
                                        {!isUndone && isUndoExpired && (
                                          <span className="text-[10px] font-medium text-[#A8A29E] shrink-0">
                                            Expiré
                                          </span>
                                        )}
                                      </motion.div>
                                    );
                                  })}
                                </div>
                              )}
                            </motion.div>
                          );
                        })}
                        <div ref={chatEndRef} />
                      </div>

                      <form onSubmit={handleAskQuestion} className="flex items-center gap-2 pt-1">
                        <input
                          type="text"
                          value={chatInput}
                          onChange={(e) => setChatInput(e.target.value)}
                          placeholder="Demander une action ou poser une question…"
                          className="flex-1 h-11 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-transparent px-4 text-sm text-[#141413] dark:text-white focus:outline-none focus:border-[#D94126]"
                        />
                        {chatLoading ? (
                          <button
                            type="button"
                            onClick={() => stopChat(doc.id)}
                            aria-label="Arrêter la requête"
                            title="Arrêter la requête"
                            className="h-11 w-11 rounded-2xl bg-[#141413] dark:bg-[#F5F4F0] hover:bg-[#D94126] dark:hover:bg-[#D94126] text-white dark:text-[#141413] dark:hover:text-white flex items-center justify-center shrink-0 cursor-pointer transition"
                          >
                            <Square className="w-3.5 h-3.5 fill-current" />
                          </button>
                        ) : (
                          <button
                            type="submit"
                            disabled={!chatInput.trim()}
                            aria-label="Envoyer la question"
                            className="h-11 w-11 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 transition"
                          >
                            <Send className="w-4 h-4" />
                          </button>
                        )}
                      </form>
                    </div>
                  )}

                  {/* EXPORT OPTIONS — clear hierarchy, zero duplicate rival buttons */}
                  {drawer === 'export' && (
                    <div className="space-y-5">
                      {/* Section 1: Local file export */}
                      <div className="space-y-3">
                        <motion.button
                          type="button"
                          whileTap={{ scale: 0.985 }}
                          disabled={Boolean(exporting)}
                          onClick={() => handleExportPdf()}
                          data-testid="export-pdf-button"
                          className="group relative w-full overflow-hidden rounded-2xl p-[1.5px] bg-gradient-to-r from-[#D94126] via-[#F59E0B] to-[#9B72CB] shadow-[0_12px_28px_rgba(217,65,38,0.18)] hover:shadow-[0_16px_34px_rgba(217,65,38,0.26)] transition-shadow cursor-pointer disabled:opacity-55"
                        >
                          <span className="relative flex items-center justify-between gap-3 rounded-[14.5px] bg-[#141413] dark:bg-[#F5F4F0] px-4 py-3.5 text-white dark:text-[#141413]">
                            <span className="flex items-center gap-3.5 min-w-0">
                              <span className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#D94126] to-[#F59E0B] text-white flex items-center justify-center shrink-0 shadow-md">
                                <FileText className="w-5 h-5" />
                              </span>
                              <span className="text-left min-w-0">
                                <span className="block text-sm font-semibold truncate">
                                  Télécharger en PDF
                                </span>
                                <span className="block text-[11px] opacity-75 truncate">
                                  {isShowingTranslated ? 'Traduite' : 'Originale'} ·{' '}
                                  {activeDisplayText?.trim()
                                    ? 'texte sélectionnable'
                                    : 'image HD, sans texte'}
                                </span>
                              </span>
                            </span>
                            <span className="w-9 h-9 rounded-full bg-white/14 dark:bg-black/10 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                              {exporting === 'pdf' ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                              ) : (
                                <Download className="w-4 h-4" />
                              )}
                            </span>
                          </span>
                        </motion.button>

                        <div className="flex items-center justify-between gap-3 pt-1">
                          <span className="text-xs font-medium text-[#57534E] dark:text-[#A1A1AA] shrink-0">
                            Image seule
                          </span>
                          <div className="flex items-center gap-1.5">
                            {supportedImageFormats.map((fmt) => (
                              <button
                                key={fmt.id}
                                type="button"
                                disabled={Boolean(exporting) || !activeImageUrl}
                                onClick={() => handleExportGallery(fmt.id)}
                                className="h-9 px-3 rounded-xl border border-[#E5E2DB] dark:border-[#2C2C32] text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] hover:border-[#D94126] hover:text-[#D94126] hover:bg-[#FDF1EE] dark:hover:bg-[#2A1916] transition cursor-pointer disabled:opacity-45 flex items-center justify-center min-w-[54px]"
                              >
                                {exporting === `img-${fmt.id}` ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  fmt.label
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* Section 2: Send & save to cloud — single clear slot per destination */}
                      <div className="pt-4 border-t border-[#E5E2DB] dark:border-[#2C2C32] space-y-2.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-[#78716C] dark:text-[#A1A1AA] px-0.5">
                          Envoyer &amp; sauvegarder
                        </p>

                        {authError && (
                          <AuthDiagnosticCard error={authError} isDomainError={authIsDomainError} />
                        )}

                        {/* Mobile-only 1-tap OS share sheet -> opens Gmail/Mail compose immediately with PDF attached */}
                        {isMobileDevice && canNativeSharePdf && (
                          <button
                            type="button"
                            disabled={Boolean(exporting)}
                            onClick={() => void handleSharePdfNative()}
                            data-testid="share-pdf-native-button"
                            className="w-full min-h-[54px] px-4 py-2.5 rounded-2xl border border-[#D94126]/35 bg-[#FDF1EE]/75 dark:bg-[#2A1916]/65 hover:border-[#D94126] flex items-center justify-between gap-3 transition cursor-pointer disabled:opacity-55"
                          >
                            <span className="flex items-center gap-3 min-w-0 text-left">
                              <span className="w-9 h-9 rounded-xl bg-[#D94126]/12 text-[#D94126] flex items-center justify-center shrink-0">
                                <Share2 className="w-4 h-4" />
                              </span>
                              <span className="min-w-0">
                                <span className="block text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                                  Envoyer via Gmail / Mail
                                </span>
                                <span className="block text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                                  Ouvre directement l’app avec le PDF joint
                                </span>
                              </span>
                            </span>
                            {exporting === 'share-pdf' ? (
                              <Loader2 className="w-4 h-4 animate-spin text-[#D94126] shrink-0" />
                            ) : (
                              <ExternalLink className="w-4 h-4 text-[#D94126] shrink-0" />
                            )}
                          </button>
                        )}

                        {/* Single Gmail draft slot: opens native app (fixed Android intent) or exact web draft */}
                        {gmailDraftUrl ? (
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-2">
                              <a
                                href={gmailDraftUrl}
                                target={isMobileDevice ? undefined : '_blank'}
                                rel={isMobileDevice ? undefined : 'noopener noreferrer'}
                                data-testid="open-gmail-draft-link"
                                className="flex-1 min-h-[54px] px-4 py-2.5 rounded-2xl bg-[#FDF1EE] dark:bg-[#2A1916] border border-[#D94126]/30 hover:border-[#D94126] text-[#B9321A] dark:text-[#FF8A65] flex items-center justify-between gap-3 transition"
                              >
                                <span className="flex items-center gap-3 min-w-0 text-left">
                                  <GmailIcon className="w-5 h-5 shrink-0" />
                                  <span className="min-w-0">
                                    <span className="block text-sm font-semibold truncate">
                                      {isMobileDevice
                                        ? 'Ouvrir l’app Gmail (Brouillons)'
                                        : 'Ouvrir le brouillon Gmail'}
                                    </span>
                                    <span className="block text-[11px] opacity-80 truncate">
                                      PDF et objet prêts dans votre compte
                                    </span>
                                  </span>
                                </span>
                                <ExternalLink className="w-4 h-4 shrink-0" />
                              </a>
                              <button
                                type="button"
                                disabled={Boolean(exporting) || isSigningIn}
                                onClick={() => void handleOpenInGmailDirect()}
                                aria-label="Recréer le brouillon Gmail"
                                title="Recréer le brouillon"
                                className="min-h-[54px] w-[48px] rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126] text-[#78716C] hover:text-[#D94126] flex items-center justify-center shrink-0 transition cursor-pointer disabled:opacity-50"
                              >
                                {exporting === 'gmail-draft' ? (
                                  <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                  <RotateCw className="w-4 h-4" />
                                )}
                              </button>
                            </div>
                            {isMobileDevice && gmailWebDraftUrl && (
                              <a
                                href={gmailWebDraftUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-[#78716C] hover:text-[#D94126] transition"
                              >
                                <span>Ouvrir le brouillon exact sur Gmail web</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(exporting) || isSigningIn}
                            onClick={() => void handleOpenInGmailDirect()}
                            data-testid="export-gmail-button"
                            className="w-full min-h-[54px] px-4 py-2.5 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126] flex items-center justify-between gap-3 transition cursor-pointer disabled:opacity-55"
                          >
                            <span className="flex items-center gap-3 min-w-0 text-left">
                              <GmailIcon className="w-5 h-5 shrink-0" />
                              <span className="min-w-0">
                                <span className="block text-sm font-medium text-[#141413] dark:text-[#F5F4F0] truncate">
                                  {isMobileDevice
                                    ? 'Créer un brouillon Gmail'
                                    : 'Ouvrir dans Gmail'}
                                </span>
                                <span className="block text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                                  {isMobileDevice
                                    ? 'Enregistre le PDF joint dans Brouillons'
                                    : 'Crée un brouillon avec le PDF joint'}
                                </span>
                              </span>
                            </span>
                            {exporting === 'gmail-draft' || isSigningIn ? (
                              <Loader2 className="w-4 h-4 animate-spin text-[#D94126] shrink-0" />
                            ) : (
                              <ExternalLink className="w-4 h-4 text-[#78716C] shrink-0" />
                            )}
                          </button>
                        )}

                        {/* Single Google Drive slot: switches cleanly to confirmation link after upload */}
                        {driveSavedLink && !showDrivePicker ? (
                          <div className="flex items-center gap-2">
                            <a
                              href={driveSavedLink.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid="open-drive-saved-link"
                              className="flex-1 min-h-[54px] px-4 py-2.5 rounded-2xl bg-[#EEF6FF] dark:bg-[#1A2636] border border-[#1A73E8]/25 hover:border-[#1A73E8] text-[#1A73E8] dark:text-[#8AB4F8] flex items-center justify-between gap-3 transition"
                            >
                              <span className="flex items-center gap-3 min-w-0 text-left">
                                <GoogleDriveIcon className="w-5 h-5 shrink-0" />
                                <span className="min-w-0">
                                  <span className="block text-sm font-semibold truncate">
                                    Ouvrir dans Google Drive
                                  </span>
                                  <span className="block text-[11px] opacity-80 truncate">
                                    Enregistré dans « {driveSavedLink.folder} »
                                  </span>
                                </span>
                              </span>
                              <ExternalLink className="w-4 h-4 shrink-0" />
                            </a>
                            <button
                              type="button"
                              disabled={Boolean(exporting) || isSigningIn}
                              onClick={() => void handleOpenDrivePickerClick()}
                              aria-label="Enregistrer dans un autre dossier Drive"
                              title="Enregistrer dans un autre dossier"
                              className="min-h-[54px] w-[48px] rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#1A73E8] text-[#78716C] hover:text-[#1A73E8] flex items-center justify-center shrink-0 transition cursor-pointer disabled:opacity-50"
                            >
                              <FolderUp className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(exporting) || isSigningIn}
                            onClick={() => void handleOpenDrivePickerClick()}
                            data-testid="export-drive-button"
                            className={`w-full min-h-[54px] px-4 py-2.5 rounded-2xl border flex items-center justify-between gap-3 transition cursor-pointer disabled:opacity-55 ${
                              showDrivePicker
                                ? 'border-[#1A73E8] bg-[#EEF6FF]/60 dark:bg-[#1A2636]/55'
                                : 'border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#1A73E8]/60'
                            }`}
                          >
                            <span className="flex items-center gap-3 min-w-0 text-left">
                              <GoogleDriveIcon className="w-5 h-5 shrink-0" />
                              <span className="min-w-0">
                                <span className="block text-sm font-medium text-[#141413] dark:text-[#F5F4F0] truncate">
                                  Enregistrer dans Google Drive
                                </span>
                                <span className="block text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                                  Choisir le dossier de destination
                                </span>
                              </span>
                            </span>
                            {exporting === 'drive' || isSigningIn ? (
                              <Loader2 className="w-4 h-4 animate-spin text-[#1A73E8] shrink-0" />
                            ) : (
                              <ChevronRight className="w-4 h-4 text-[#78716C] shrink-0" />
                            )}
                          </button>
                        )}

                        {showDrivePicker && accessToken && (
                          <div className="rounded-2xl bg-[#F5F4F0]/80 dark:bg-[#232329] p-3 border border-[#E5E2DB] dark:border-[#2C2C32]">
                            <DriveFolderPicker
                              accessToken={accessToken}
                              onUnauthorized={onUnauthorized}
                              onCancel={() => setShowDrivePicker(false)}
                              onConfirmSave={handleSaveToDriveFolder}
                              saving={exporting === 'drive'}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>
      </main>

      {/* Symmetric Animated Bottom Action Bar — compact height, >= 48px touch ergonomics */}
      <nav
        aria-label="Actions du document"
        className="relative z-50 min-h-[64px] pb-[env(safe-area-inset-bottom)] gemini-glass border-x-0 border-b-0 flex items-center justify-around px-2 shrink-0"
      >
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className={`relative min-h-[48px] py-1.5 flex-1 max-w-[96px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition cursor-pointer ${
              item.active
                ? 'text-[#141413] dark:text-white'
                : 'text-[#57534E] dark:text-[#A1A1AA] hover:text-[#141413] dark:hover:text-white'
            }`}
          >
            {item.active && (
              <motion.span
                layoutId="editor-nav-indicator"
                transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                className="absolute top-0 inset-x-3 h-[2.5px] rounded-full gemini-progress-fill"
              />
            )}
            <span className="relative">
              {item.icon}
              {item.busy && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-[#9B72CB] animate-pulse ring-2 ring-white dark:ring-[#17171B]"
                />
              )}
            </span>
            <span className="truncate max-w-full">{item.label}</span>
          </button>
        ))}
      </nav>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title="Supprimer ce document ?"
        description={`« ${doc.title} » sera retiré définitivement de votre appareil.`}
        confirmLabel="Supprimer"
        danger
        onConfirm={runConfirmedAction}
        onCancel={() => setConfirmAction(null)}
      />

      <AnimatePresence>
        {addingPageScanner && (
          <ScannerView
            appendMode
            appendTargetDocId={doc.id}
            isOnline={typeof navigator !== 'undefined' ? navigator.onLine : true}
            existingCategories={existingCategories}
            galleryContext={galleryContext}
            onPromotedDocs={onPromotedDocs}
            onPatchDocument={onPatchDocument}
            onClose={() => setAddingPageScanner(false)}
            onAppendPages={handleAppendPages}
          />
        )}
      </AnimatePresence>
    </motion.div>
  );
};

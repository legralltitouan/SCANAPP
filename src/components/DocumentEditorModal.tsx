import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  ExternalLink,
  FileText,
  Languages,
  Loader2,
  RotateCw,
  Send,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  InlineChatMessage,
  OcrBlock,
  Point2D,
  Quad,
  ScannedDocument,
  ScanLook,
  ScanPage,
} from '../types';
import {
  exportImageInFormat,
  generateDocumentPdf,
  getSupportedExportFormats,
  renderPerspectiveScan,
  renderTranslatedPageImage,
  toJpegDataUrl,
  triggerBlobDownload,
} from '../utils/imageProcessor';
import type { ExportImageFormat } from '../utils/fileFormats';
import {
  clamp,
  computeCalibratedOcrMetrics,
  formatBytes,
  formatShortDate,
  normalizeCategoryTag,
  orderQuadPoints,
} from '../utils/scannerMath';
import { DEFAULT_QUAD } from '../utils/autoDetect';
import { ConfirmDialog } from './ConfirmDialog';
import { GoogleSignInButton } from './WorkspaceGate';
import { GmailIcon, GoogleDriveIcon } from './BrandIcons';
import { DriveFolderPicker } from './DriveFolderPicker';

type DrawerTab = 'none' | 'retouch' | 'translate' | 'insights' | 'export';

const LANG_CODES: Record<string, string> = {
  Anglais: 'EN',
  Français: 'FR',
  Espagnol: 'ES',
  Allemand: 'DE',
  Italien: 'IT',
  Portugais: 'PT',
  Arabe: 'AR',
  Japonais: 'JA',
};

const LANGUAGES = Object.keys(LANG_CODES);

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

function measureImageAspect(src: string): Promise<number> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve(img.naturalWidth / img.naturalHeight);
      } else {
        resolve(3 / 4);
      }
    };
    img.onerror = () => resolve(3 / 4);
    img.src = src;
  });
}

interface DocumentEditorModalProps {
  doc: ScannedDocument;
  existingCategories?: string[];
  onClose: () => void;
  onUpdate: (doc: ScannedDocument) => void;
  onDelete: (id: string) => void;
  user: User | null;
  accessToken: string | null;
  isSigningIn: boolean;
  onSignIn: () => void;
  onUnauthorized: () => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
}

export const DocumentEditorModal: React.FC<DocumentEditorModalProps> = ({
  doc,
  existingCategories = [],
  onClose,
  onUpdate,
  onDelete,
  user,
  accessToken,
  isSigningIn,
  onSignIn,
  onUnauthorized,
  onToast,
}) => {
  const [pageIdx, setPageIdx] = useState(0);
  const [title, setTitle] = useState(doc.title);
  const [drawer, setDrawer] = useState<DrawerTab>('none');
  const [showTranslated, setShowTranslated] = useState(false);
  const [copied, setCopied] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Retouch / Adjust state (unified with ScannerView!)
  const [reprocessing, setReprocessing] = useState(false);
  const [adjustingEdges, setAdjustingEdges] = useState(false);
  const [adjustQuad, setAdjustQuad] = useState<Quad>(DEFAULT_QUAD);
  const [adjustAspect, setAdjustAspect] = useState(3 / 4);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const adjustContainerRef = useRef<HTMLDivElement>(null);

  // Translation state
  const [translating, setTranslating] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);

  // Inline Q&A state
  const [chatMessages, setChatMessages] = useState<InlineChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  // Export & Workspace state
  const [exporting, setExporting] = useState<string | null>(null);
  const [emailTo, setEmailTo] = useState('');
  const [emailSubject, setEmailSubject] = useState(doc.title);
  const [attachOriginalPdf, setAttachOriginalPdf] = useState(true);
  const [attachTranslatedPdf, setAttachTranslatedPdf] = useState(true);
  const [showGmailForm, setShowGmailForm] = useState(false);
  const [gmailDraftUrl, setGmailDraftUrl] = useState<string | null>(null);
  const [showDrivePicker, setShowDrivePicker] = useState(false);
  const [driveSavedLink, setDriveSavedLink] = useState<{ url: string; folder: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    null | { kind: 'delete' } | { kind: 'gmail-send' }
  >(null);

  const activePage = doc.pages[pageIdx] ?? null;
  const hasTranslation = Boolean(activePage?.translatedDataUrl);
  const isShowingTranslated = Boolean(showTranslated && hasTranslation);

  const activeBlocks: OcrBlock[] = activePage
    ? isShowingTranslated && activePage.translatedBlocks?.length
      ? activePage.translatedBlocks
      : activePage.ocrBlocks || []
    : [];

  const activeImageUrl = activePage
    ? isShowingTranslated
      ? activePage.translatedDataUrl!
      : activePage.processedDataUrl || activePage.rawDataUrl
    : null;

  const activeDisplayText = isShowingTranslated && activePage?.translatedBlocks?.length
    ? activePage.translatedBlocks.map((b) => b.text).join('\n')
    : doc.ocrText || activeBlocks.map((b) => b.text).join('\n');

  useEffect(() => {
    setTitle(doc.title);
    setEmailSubject(doc.title);
    setGmailDraftUrl(null);
    setDriveSavedLink(null);
    setShowDrivePicker(false);
    setShowGmailForm(false);
  }, [doc.id, doc.title]);

  useEffect(() => {
    setShowTranslated(Boolean(activePage?.translatedDataUrl));
    setAdjustingEdges(false);
  }, [pageIdx, doc.id]);

  useEffect(() => {
    if (drawer === 'insights' && chatMessages.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [chatMessages.length, chatLoading, drawer]);

  // Track exact rendered image dimensions so invisible OCR overlay matches every printed word pixel-for-pixel
  useEffect(() => {
    const el = imgRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setImgSize({ w: rect.width, h: rect.height });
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
  ) => {
    if (!activePage || reprocessing) return;
    setReprocessing(true);
    try {
      const nextLook = patch.look ?? activePage.look;
      const nextRot = patch.rotation ?? activePage.rotation;
      const nextQuad = patch.quad ?? activePage.quad;
      const rendered = await renderPerspectiveScan({
        sourceUrl: activePage.rawDataUrl,
        quad: nextQuad,
        look: nextLook,
        rotation: nextRot,
        maxEdge: 2200,
      });

      const geometryChanged = patch.rotation !== undefined || patch.quad !== undefined;
      const updatedPages = doc.pages.map((p, i) =>
        i === pageIdx
          ? {
              ...p,
              look: nextLook,
              hd: true,
              rotation: nextRot,
              quad: nextQuad,
              processedDataUrl: rendered.dataUrl,
              width: rendered.width,
              height: rendered.height,
              translatedDataUrl: undefined,
              translatedBlocks: undefined,
              translatedLang: undefined,
              ...(geometryChanged ? { ocrBlocks: [], ocrSource: undefined } : {}),
            }
          : p
      );

      onUpdate({
        ...doc,
        pages: updatedPages,
        sizeBytes: updatedPages.reduce(
          (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
          0
        ),
        updatedAt: new Date().toISOString(),
      });
      setShowTranslated(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur de retouche.', 'error');
    } finally {
      setReprocessing(false);
    }
  };

  const openEdgeAdjust = async () => {
    if (!activePage) return;
    const aspect = await measureImageAspect(activePage.rawDataUrl);
    setAdjustAspect(aspect);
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

  const handleCopyText = async () => {
    const text = activeDisplayText || '';
    if (!text.trim()) {
      onToast('Aucun texte détecté sur cette page.', 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      onToast(isShowingTranslated ? 'Texte traduit copié.' : 'Texte copié.');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      onToast('Impossible de copier automatiquement.', 'error');
    }
  };

  // Hybrid visual translation: ALWAYS runs real pixel-accurate Vision OCR with rotation angleDeg
  // when page doesn't have fresh AI boxes, then renders feathered rotated text + invisible selectable overlay.
  const handleTranslatePage = async (targetLanguage: string) => {
    if (!activePage) return;
    setTranslating(true);
    setTranslateError(null);

    try {
      const baseImage = activePage.processedDataUrl || activePage.rawDataUrl;
      let sourceBlocks = activePage.ocrBlocks || [];
      let baseMetaUpdate: Partial<ScannedDocument> = {};

      if (activePage.ocrSource !== 'ai' || sourceBlocks.length === 0) {
        const { base64 } = await toJpegDataUrl(baseImage, 1280);
        const ocrRes = await fetch('/api/ai/ocr-layout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageBase64: base64,
            mimeType: 'image/jpeg',
            existingCategories,
          }),
        });
        const ocrData = await ocrRes.json();
        if (!ocrRes.ok) throw new Error(ocrData.error || 'Analyse OCR impossible.');
        sourceBlocks = Array.isArray(ocrData?.result?.blocks) ? ocrData.result.blocks : [];
        if (sourceBlocks.length === 0) {
          throw new Error('Aucun texte détecté à traduire sur cette image.');
        }
        baseMetaUpdate = {
          ocrText: ocrData.result.ocrText || doc.ocrText || '',
          summary: doc.summary || ocrData.result.summary || '',
          language: ocrData.result.language || doc.language,
          ...(doc.category === 'Autre' || doc.category === 'Documents'
            ? { category: normalizeCategoryTag(ocrData.result.category) }
            : {}),
        };
      }

      const res = await fetch('/api/ai/translate-blocks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blocks: sourceBlocks,
          targetLanguage,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Traduction impossible.');

      const translatedBlocks: OcrBlock[] = data.translatedBlocks || [];
      const translatedDataUrl = await renderTranslatedPageImage({
        baseDataUrl: baseImage,
        originalBlocks: sourceBlocks,
        translatedBlocks,
      });

      const updatedPages = doc.pages.map((p, i) =>
        i === pageIdx
          ? {
              ...p,
              ocrBlocks: sourceBlocks,
              ocrSource: 'ai' as const,
              translatedBlocks,
              translatedDataUrl,
              translatedLang: targetLanguage,
            }
          : p
      );

      onUpdate({
        ...doc,
        ...baseMetaUpdate,
        pages: updatedPages,
        updatedAt: new Date().toISOString(),
      });
      setShowTranslated(true);
      setDrawer('none');
      onToast(`Traduit en ${targetLanguage} (texte sélectionnable inclus).`);
    } catch (err) {
      setTranslateError(err instanceof Error ? err.message : 'Erreur pendant la traduction.');
    } finally {
      setTranslating(false);
    }
  };

  const handleAskQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = chatInput.trim();
    if (!q || chatLoading) return;
    setChatInput('');
    const userMsg: InlineChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: q,
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    setChatLoading(true);

    try {
      const context = [
        `Titre: ${doc.title}`,
        doc.summary ? `Résumé: ${doc.summary}` : '',
        doc.ocrText ? `Texte:\n${doc.ocrText}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          documentContext: context,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Réponse indisponible.');
      setChatMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: data.reply || 'Aucune réponse.',
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          content: '',
          error: err instanceof Error ? err.message : 'Erreur réseau.',
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const handleExportPdf = async () => {
    setExporting('pdf');
    try {
      const { blob, filename } = await generateDocumentPdf(doc, isShowingTranslated);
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

  const buildSelectedGmailAttachments = async () => {
    const useBoth = hasTranslation && attachOriginalPdf && attachTranslatedPdf;
    const attachments: Array<{ base64: string; filename: string; mimeType: string }> = [];
    if (useBoth) {
      const [origPdf, transPdf] = await Promise.all([
        generateDocumentPdf(doc, false),
        generateDocumentPdf(doc, true),
      ]);
      attachments.push(
        { base64: origPdf.base64, filename: origPdf.filename, mimeType: 'application/pdf' },
        { base64: transPdf.base64, filename: transPdf.filename, mimeType: 'application/pdf' }
      );
    } else {
      const wantTranslated = hasTranslation && attachTranslatedPdf && !attachOriginalPdf;
      const pdf = await generateDocumentPdf(doc, wantTranslated ? true : isShowingTranslated && !hasTranslation ? false : Boolean(hasTranslation && attachTranslatedPdf));
      attachments.push({
        base64: pdf.base64,
        filename: pdf.filename,
        mimeType: 'application/pdf',
      });
    }
    return attachments;
  };

  const handleSaveToDriveFolder = async (folderId: string | null, folderName: string) => {
    if (!accessToken) {
      onToast('Connectez-vous à Google pour continuer.', 'error');
      return;
    }
    setExporting('drive');
    try {
      const { base64, filename } = await generateDocumentPdf(doc, isShowingTranslated);
      const res = await fetch('/api/workspace/drive/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          filename,
          mimeType: 'application/pdf',
          base64,
          ...(folderId ? { folderId } : {}),
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        onToast('Session Google expirée. Reconnectez-vous.', 'error');
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || data.error || 'Échec upload Google Drive.');
      onUpdate({
        ...doc,
        driveFileId: data.id,
        updatedAt: new Date().toISOString(),
      });
      setShowDrivePicker(false);
      if (data.webViewLink) {
        setDriveSavedLink({ url: data.webViewLink, folder: folderName });
      }
      onToast(`Enregistré dans « ${folderName} » (${data.name || filename}).`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur Google Drive.', 'error');
    } finally {
      setExporting(null);
    }
  };

  const handleCreateGmailDraft = async () => {
    if (!accessToken) {
      onToast('Connectez-vous à Google pour continuer.', 'error');
      return;
    }
    if (hasTranslation && !attachOriginalPdf && !attachTranslatedPdf) {
      onToast('Sélectionnez au moins un PDF à joindre.', 'error');
      return;
    }
    setExporting('gmail-draft');
    setGmailDraftUrl(null);
    try {
      const attachments = await buildSelectedGmailAttachments();
      const bodyText = `${doc.summary ? `${doc.summary}\n\n` : ''}Veuillez trouver ci-joint le document scanné « ${doc.title} ».`;
      const res = await fetch('/api/workspace/gmail/draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          to: emailTo.trim(),
          subject: emailSubject.trim() || doc.title,
          body: bodyText,
          attachments,
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        onToast('Session Google expirée. Reconnectez-vous.', 'error');
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || data.error || 'Erreur Gmail.');
      const composeId = data?.message?.id || data?.id || '';
      const draftUrl = composeId
        ? `https://mail.google.com/mail/u/0/#drafts?compose=${encodeURIComponent(composeId)}`
        : 'https://mail.google.com/mail/u/0/#drafts';
      setGmailDraftUrl(draftUrl);
      onToast(
        attachments.length > 1
          ? `Brouillon prêt avec ${attachments.length} PDF joints.`
          : 'Brouillon créé dans Gmail avec le PDF joint.'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Erreur Gmail.', 'error');
    } finally {
      setExporting(null);
    }
  };

  const runConfirmedAction = async () => {
    if (!confirmAction) return;
    const action = confirmAction;
    setConfirmAction(null);

    if (action.kind === 'delete') {
      onDelete(doc.id);
      return;
    }

    if (!accessToken) {
      onToast('Connectez-vous à Google pour continuer.', 'error');
      return;
    }

    if (action.kind === 'gmail-send') {
      setExporting('gmail-send');
      try {
        const attachments = await buildSelectedGmailAttachments();
        const bodyText = `${doc.summary ? `${doc.summary}\n\n` : ''}Veuillez trouver ci-joint le document scanné « ${doc.title} ».`;
        const res = await fetch('/api/workspace/gmail/send', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            to: emailTo.trim(),
            subject: emailSubject.trim() || doc.title,
            body: bodyText,
            attachments,
          }),
        });
        if (res.status === 401) {
          onUnauthorized();
          onToast('Session Google expirée. Reconnectez-vous.', 'error');
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error?.message || data.error || 'Erreur Gmail.');
        onToast(`E-mail envoyé à ${emailTo.trim()}.`);
        setShowGmailForm(false);
        setGmailDraftUrl(null);
        setDrawer('none');
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Erreur Gmail.', 'error');
      } finally {
        setExporting(null);
      }
    }
  };

  const navItems: Array<{
    id: 'retouch' | 'translate' | 'insights' | 'export';
    label: string;
    icon: React.ReactNode;
    active: boolean;
    onClick: () => void;
  }> = [
    ...(activePage
      ? [
          {
            id: 'retouch' as const,
            label: 'Retoucher',
            icon: <SlidersHorizontal className="w-5 h-5" />,
            active: drawer === 'retouch',
            onClick: () => setDrawer((d) => (d === 'retouch' ? 'none' : 'retouch')),
          },
        ]
      : []),
    {
      id: 'translate',
      label: 'Traduire',
      icon: <Languages className="w-5 h-5" />,
      active: drawer === 'translate',
      onClick: () => setDrawer((d) => (d === 'translate' ? 'none' : 'translate')),
    },
    {
      id: 'insights',
      label: 'Analyser',
      icon: <Sparkles className="w-5 h-5" />,
      active: drawer === 'insights',
      onClick: () => setDrawer((d) => (d === 'insights' ? 'none' : 'insights')),
    },
    {
      id: 'export',
      label: 'Exporter',
      icon: <Download className="w-5 h-5" />,
      active: drawer === 'export',
      onClick: () => setDrawer((d) => (d === 'export' ? 'none' : 'export')),
    },
  ];

  return (
    <motion.div
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 18 }}
      transition={{ duration: 0.22 }}
      className="fixed inset-0 z-40 flex flex-col bg-[#F5F4F0] dark:bg-[#101012]"
      role="dialog"
      aria-modal="true"
      aria-label={doc.title}
    >
      {/* Clean Header with Generous Padding — always sharp & interactive above drawer backdrop */}
      <header className="relative z-50 flex items-center gap-2.5 px-4 sm:px-6 h-16 border-b border-[#E5E2DB] dark:border-[#26262A] bg-white dark:bg-[#17171A] shrink-0">
        <button
          type="button"
          onClick={onClose}
          aria-label="Retour"
          className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-full text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#242429] transition cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>

        <div className="flex-1 min-w-0 px-1">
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
            {doc.category} · {formatShortDate(doc.updatedAt)} · {formatBytes(doc.sizeBytes)}
          </p>
        </div>

        {/* Original / Translated pill toggle */}
        {hasTranslation && !adjustingEdges && (
          <div className="inline-flex rounded-full bg-[#EFEDE8] dark:bg-[#25252B] p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowTranslated(false)}
              className={`h-8 px-2.5 rounded-full text-[11px] font-medium transition cursor-pointer ${
                !isShowingTranslated
                  ? 'bg-white dark:bg-[#383841] text-[#141413] dark:text-white shadow-xs'
                  : 'text-[#78716C] dark:text-[#A1A1AA]'
              }`}
            >
              Orig.
            </button>
            <button
              type="button"
              onClick={() => setShowTranslated(true)}
              className={`h-8 px-2.5 rounded-full text-[11px] font-medium transition cursor-pointer ${
                isShowingTranslated
                  ? 'bg-[#D94126] text-white shadow-xs'
                  : 'text-[#78716C] dark:text-[#A1A1AA]'
              }`}
            >
              {LANG_CODES[activePage?.translatedLang || ''] ||
                activePage?.translatedLang?.slice(0, 2).toUpperCase() ||
                'TR'}
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => setConfirmAction({ kind: 'delete' })}
          aria-label="Supprimer le document"
          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full text-[#78716C] dark:text-[#A1A1AA] hover:text-[#B91C1C] hover:bg-[#FEF2F2] dark:hover:bg-[#2B1718] transition cursor-pointer shrink-0"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </header>

      {/* Main Document Canvas */}
      <main className="relative flex-1 min-h-0 flex flex-col items-center justify-center overflow-auto p-4 sm:p-7 gap-3">
        {adjustingEdges && activePage ? (
          <div className="flex flex-col items-center gap-4 w-full h-full justify-center">
            <div
              ref={adjustContainerRef}
              style={{ aspectRatio: String(adjustAspect) }}
              className="relative h-full max-h-[calc(100vh-14.5rem)] max-w-full rounded-2xl overflow-hidden bg-[#161618] touch-none shadow-2xl"
            >
              <img
                src={activePage.rawDataUrl}
                alt="Ajuster les bords"
                className="w-full h-full object-fill pointer-events-none"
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
              {adjustQuad.map((p, idx) => (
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
                  className="absolute -translate-x-1/2 -translate-y-1/2 w-11 h-11 rounded-full flex items-center justify-center cursor-grab active:cursor-grabbing"
                >
                  <span className="w-5 h-5 rounded-full bg-[#D94126] border-2 border-white shadow-lg ring-4 ring-[#D94126]/25" />
                </button>
              ))}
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
          <div className="relative inline-flex max-h-full max-w-full rounded-2xl bg-white shadow-[0_18px_56px_rgba(20,20,19,0.16)] dark:shadow-[0_22px_68px_rgba(0,0,0,0.65)] border border-[#E5E2DB] dark:border-[#2C2C32] overflow-hidden">
            <img
              ref={imgRef}
              src={activeImageUrl}
              alt={doc.title}
              draggable={false}
              onLoad={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                  setImgSize({ w: rect.width, h: rect.height });
                }
              }}
              className="block max-h-[calc(100vh-12.5rem)] w-auto max-w-full object-contain select-none"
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
                          fontWeight: block.bold ? 700 : 400,
                          fontFamily: '"DM Sans", "Helvetica Neue", Arial, sans-serif',
                          transform: `scaleX(${m.scaleX})`,
                          transformOrigin: `${originX} center`,
                          left: block.align === 'right' ? 'auto' : 0,
                          right: block.align === 'right' ? 0 : 'auto',
                        }}
                        className="absolute top-0 whitespace-nowrap text-transparent selection:bg-[#D94126]/32 selection:text-transparent cursor-text pointer-events-auto"
                        title={text}
                      >
                        {text}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Smooth luminous overlay while translating or retouching */}
            {(translating || reprocessing) && (
              <div className="absolute inset-0 bg-white/80 dark:bg-[#141416]/80 backdrop-blur-xs flex flex-col items-center justify-center gap-3 text-[#141413] dark:text-white">
                <div className="w-11 h-11 rounded-full gemini-ring-glow flex items-center justify-center">
                  <Loader2 className="w-5 h-5 animate-spin text-white" />
                </div>
                <p className="text-sm font-medium">
                  {translating ? 'Traduction & placement intelligent…' : 'Mise à jour du scan…'}
                </p>
              </div>
            )}
          </div>
        ) : (
          <div className="max-w-xl w-full rounded-2xl bg-white dark:bg-[#19191D] border border-[#E5E2DB] dark:border-[#2C2C32] p-6 space-y-4">
            <h2 className="text-lg font-semibold text-[#141413] dark:text-[#F5F4F0]">{doc.title}</h2>
            <p className="text-sm leading-relaxed text-[#57534E] dark:text-[#A1A1AA] whitespace-pre-wrap">
              {doc.summary || doc.ocrText || 'Document importé.'}
            </p>
          </div>
        )}

        {/* Multi-page Arrows */}
        {doc.pages.length > 1 && !adjustingEdges && (
          <>
            <button
              type="button"
              disabled={pageIdx === 0}
              onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
              aria-label="Page précédente"
              className="absolute left-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/90 dark:bg-[#222228]/90 shadow-md flex items-center justify-center disabled:opacity-30 cursor-pointer"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <button
              type="button"
              disabled={pageIdx === doc.pages.length - 1}
              onClick={() => setPageIdx((i) => Math.min(doc.pages.length - 1, i + 1))}
              aria-label="Page suivante"
              className="absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/90 dark:bg-[#222228]/90 shadow-md flex items-center justify-center disabled:opacity-30 cursor-pointer"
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
                className="fixed inset-x-0 top-16 bottom-[70px] z-40 bg-black/28 backdrop-blur-[2px]"
              />
              <motion.div
                initial={{ y: '100%' }}
                animate={{ y: 0 }}
                exit={{ y: '100%' }}
                transition={{ type: 'spring', stiffness: 360, damping: 34 }}
                className="fixed inset-x-0 bottom-[70px] z-40 mx-auto max-w-xl rounded-t-3xl bg-white dark:bg-[#19191D] border-t border-x border-[#E5E2DB] dark:border-[#2C2C32] shadow-[0_-12px_40px_rgba(0,0,0,0.22)] max-h-[72vh] flex flex-col overflow-hidden"
              >
                <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E5E2DB] dark:border-[#2C2C32] shrink-0">
                  <h3 className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] flex items-center gap-2">
                    {drawer === 'retouch' && 'Retoucher le scan'}
                    {drawer === 'translate' && 'Traduire sur l’image'}
                    {drawer === 'insights' && (
                      <>
                        <Sparkles className="w-4 h-4 text-[#D94126]" />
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
                    </div>
                  )}

                  {/* TRANSLATE IN PLACE */}
                  {drawer === 'translate' && (
                    <div className="space-y-3">
                      <p className="text-xs text-[#78716C] dark:text-[#A1A1AA]">
                        Détecte l’angle exact de chaque ligne, remplace le texte proprement sur l’image et superpose le texte traduit sélectionnable.
                      </p>
                      {translateError && (
                        <p className="text-xs text-[#B91C1C] bg-[#FEF2F2] dark:bg-[#2B1718] rounded-xl px-3.5 py-2.5">
                          {translateError}
                        </p>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {LANGUAGES.map((lang) => (
                          <button
                            key={lang}
                            type="button"
                            disabled={translating}
                            onClick={() => handleTranslatePage(lang)}
                            className="h-11 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:border-[#D94126] hover:text-[#D94126] hover:bg-[#FDF1EE] dark:hover:bg-[#2A1916] transition cursor-pointer disabled:opacity-50"
                          >
                            {lang}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* UNIFIED ANALYSER: Summary opening message + live conversation */}
                  {drawer === 'insights' && (
                    <div className="flex-1 min-h-0 flex flex-col gap-3">
                      <div className="flex-1 min-h-0 space-y-3 overflow-y-auto pr-1">
                        {/* Opening assistant card with summary, key fields & actions */}
                        <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#232329] p-4 space-y-3 border border-[#E5E2DB]/70 dark:border-[#2F2F38]">
                          <div className="flex items-start justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#D94126]">
                              <Sparkles className="w-3.5 h-3.5" />
                              Résumé
                            </span>
                            {activeDisplayText?.trim() && (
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
                            )}
                          </div>
                          <p className="text-sm leading-relaxed text-[#141413] dark:text-[#F5F4F0]">
                            {doc.summary || 'Aucun résumé disponible pour ce document.'}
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

                        {/* Follow-up conversation thread */}
                        {chatMessages.map((m) => (
                          <div
                            key={m.id}
                            className={`rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                              m.role === 'user'
                                ? 'bg-[#141413] text-white dark:bg-[#F5F4F0] dark:text-[#141413] ml-8'
                                : m.error
                                ? 'bg-[#FEF2F2] text-[#B91C1C] mr-4'
                                : 'bg-[#F5F4F0] dark:bg-[#232329] text-[#141413] dark:text-[#F5F4F0] mr-4'
                            }`}
                          >
                            {m.error || m.content}
                          </div>
                        ))}
                        {chatLoading && (
                          <div className="inline-flex items-center gap-2 text-xs text-[#78716C] pl-1">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Analyse en cours…</span>
                          </div>
                        )}
                        <div ref={chatEndRef} />
                      </div>

                      <form onSubmit={handleAskQuestion} className="flex items-center gap-2 pt-1">
                        <input
                          type="text"
                          value={chatInput}
                          onChange={(e) => setChatInput(e.target.value)}
                          placeholder="Poser une question sur ce document…"
                          className="flex-1 h-11 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-transparent px-4 text-sm text-[#141413] dark:text-white focus:outline-none focus:border-[#D94126]"
                        />
                        <button
                          type="submit"
                          disabled={!chatInput.trim() || chatLoading}
                          aria-label="Envoyer la question"
                          className="h-11 w-11 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                        >
                          <Send className="w-4 h-4" />
                        </button>
                      </form>
                    </div>
                  )}

                  {/* EXPORT OPTIONS */}
                  {drawer === 'export' && (
                    <div className="space-y-3">
                      <button
                        type="button"
                        disabled={Boolean(exporting)}
                        onClick={handleExportPdf}
                        className="w-full h-14 px-4 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126] flex items-center justify-between transition cursor-pointer"
                      >
                        <div className="flex items-center gap-3">
                          <FileText className="w-5 h-5 text-[#D94126]" />
                          <div className="text-left">
                            <p className="text-sm font-medium text-[#141413] dark:text-[#F5F4F0]">
                              PDF avec texte sélectionnable
                            </p>
                            <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA]">
                              {isShowingTranslated ? 'Version traduite' : 'Version originale'} · qualité HD
                            </p>
                          </div>
                        </div>
                        {exporting === 'pdf' ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Download className="w-4 h-4 text-[#78716C]" />
                        )}
                      </button>

                      <div className="rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] p-3.5 space-y-2.5">
                        <div className="flex items-center gap-2.5">
                          <Share2 className="w-4 h-4 text-[#57534E] dark:text-[#A1A1AA]" />
                          <div>
                            <p className="text-sm font-medium text-[#141413] dark:text-[#F5F4F0]">
                              Exporter en image
                            </p>
                            <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA]">
                              Choisissez le format (enregistrer ou partager)
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {supportedImageFormats.map((fmt) => (
                            <button
                              key={fmt.id}
                              type="button"
                              disabled={Boolean(exporting) || !activeImageUrl}
                              onClick={() => handleExportGallery(fmt.id)}
                              className="flex-1 h-10 rounded-xl border border-[#E5E2DB] dark:border-[#2C2C32] text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] hover:border-[#D94126] hover:text-[#D94126] hover:bg-[#FDF1EE] dark:hover:bg-[#2A1916] transition cursor-pointer disabled:opacity-45 flex items-center justify-center gap-1.5"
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

                      <div className="pt-2 border-t border-[#E5E2DB] dark:border-[#2C2C32] space-y-2.5">
                        {!user || !accessToken ? (
                          <div className="flex flex-col items-center gap-2.5 py-2 text-center">
                            <p className="text-xs text-[#78716C] dark:text-[#A1A1AA]">
                              Connectez votre compte Google pour choisir un dossier Drive ou ouvrir un brouillon Gmail.
                            </p>
                            <GoogleSignInButton onClick={onSignIn} loading={isSigningIn} />
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={Boolean(exporting)}
                              onClick={() => {
                                setShowDrivePicker((v) => !v);
                                setShowGmailForm(false);
                              }}
                              className={`w-full h-12 px-4 rounded-2xl border flex items-center justify-between transition cursor-pointer ${
                                showDrivePicker
                                  ? 'border-[#D94126] bg-[#FDF1EE]/60 dark:bg-[#2A1916]/60'
                                  : 'border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126]'
                              }`}
                            >
                              <span className="flex items-center gap-3 text-sm font-medium text-[#141413] dark:text-[#F5F4F0]">
                                <GoogleDriveIcon className="w-5 h-5 shrink-0" />
                                Enregistrer dans Google Drive
                              </span>
                              {exporting === 'drive' && <Loader2 className="w-4 h-4 animate-spin" />}
                            </button>

                            {showDrivePicker && (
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

                            {driveSavedLink && !showDrivePicker && (
                              <a
                                href={driveSavedLink.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="w-full h-10 px-3.5 rounded-xl bg-[#EEF6FF] dark:bg-[#1A2636] text-[#1A73E8] dark:text-[#8AB4F8] text-xs font-semibold flex items-center justify-between"
                              >
                                <span className="truncate">
                                  Enregistré dans « {driveSavedLink.folder} »
                                </span>
                                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                              </a>
                            )}

                            <button
                              type="button"
                              onClick={() => {
                                setShowGmailForm((v) => !v);
                                setShowDrivePicker(false);
                              }}
                              className={`w-full h-12 px-4 rounded-2xl border flex items-center justify-between transition cursor-pointer ${
                                showGmailForm
                                  ? 'border-[#D94126] bg-[#FDF1EE]/60 dark:bg-[#2A1916]/60'
                                  : 'border-[#E5E2DB] dark:border-[#2C2C32] hover:border-[#D94126]'
                              }`}
                            >
                              <span className="flex items-center gap-3 text-sm font-medium text-[#141413] dark:text-[#F5F4F0]">
                                <GmailIcon className="w-5 h-5 shrink-0" />
                                Ouvrir dans Gmail (PDF joint)
                              </span>
                            </button>

                            {showGmailForm && (
                              <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#232329] p-3.5 space-y-2.5 border border-[#E5E2DB] dark:border-[#2C2C32]">
                                <input
                                  type="text"
                                  value={emailSubject}
                                  onChange={(e) => setEmailSubject(e.target.value)}
                                  placeholder="Objet"
                                  aria-label="Objet de l’e-mail"
                                  className="w-full h-10 rounded-xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-white dark:bg-[#19191D] px-3 text-sm text-[#141413] dark:text-white"
                                />
                                <input
                                  type="email"
                                  value={emailTo}
                                  onChange={(e) => setEmailTo(e.target.value)}
                                  placeholder="Destinataire (optionnel pour brouillon)"
                                  aria-label="Destinataire de l’e-mail"
                                  className="w-full h-10 rounded-xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-white dark:bg-[#19191D] px-3 text-sm text-[#141413] dark:text-white"
                                />

                                {hasTranslation && (
                                  <div className="flex flex-wrap gap-3 pt-0.5 text-xs text-[#141413] dark:text-[#F5F4F0]">
                                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                                      <input
                                        type="checkbox"
                                        checked={attachOriginalPdf}
                                        onChange={(e) => setAttachOriginalPdf(e.target.checked)}
                                        className="accent-[#D94126] rounded"
                                      />
                                      PDF original
                                    </label>
                                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                                      <input
                                        type="checkbox"
                                        checked={attachTranslatedPdf}
                                        onChange={(e) => setAttachTranslatedPdf(e.target.checked)}
                                        className="accent-[#D94126] rounded"
                                      />
                                      PDF traduit ({activePage?.translatedLang || 'TR'})
                                    </label>
                                  </div>
                                )}

                                {gmailDraftUrl ? (
                                  <div className="space-y-2 pt-1">
                                    <a
                                      href={gmailDraftUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="w-full h-11 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white text-sm font-semibold flex items-center justify-center gap-2 transition"
                                    >
                                      <GmailIcon className="w-4 h-4 shrink-0" />
                                      <span>Ouvrir le brouillon dans Gmail</span>
                                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                                    </a>
                                    <button
                                      type="button"
                                      onClick={() => setGmailDraftUrl(null)}
                                      className="w-full text-[11px] font-medium text-[#78716C] hover:text-[#141413] dark:hover:text-white cursor-pointer"
                                    >
                                      Modifier les pièces jointes ou l’objet
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex gap-2 pt-0.5">
                                    <button
                                      type="button"
                                      disabled={Boolean(exporting)}
                                      onClick={handleCreateGmailDraft}
                                      className="flex-1 h-10 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
                                    >
                                      {exporting === 'gmail-draft' ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <ExternalLink className="w-3.5 h-3.5" />
                                      )}
                                      <span>Préparer dans Gmail</span>
                                    </button>
                                    {/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTo.trim()) && (
                                      <button
                                        type="button"
                                        disabled={Boolean(exporting)}
                                        onClick={() => setConfirmAction({ kind: 'gmail-send' })}
                                        className="px-4 h-10 rounded-xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-white dark:bg-[#19191D] text-xs font-semibold text-[#141413] dark:text-white cursor-pointer"
                                      >
                                        Envoyer
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </>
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

      {/* Symmetric Animated Bottom Action Bar — always sharp & interactive above drawer backdrop */}
      <nav
        aria-label="Actions du document"
        className="relative z-50 h-[70px] pb-[env(safe-area-inset-bottom)] border-t border-[#E5E2DB] dark:border-[#26262A] bg-white dark:bg-[#17171A] flex items-center justify-around px-2 shrink-0"
      >
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className={`relative min-h-[48px] flex-1 max-w-[96px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition cursor-pointer ${
              item.active
                ? 'text-[#D94126]'
                : 'text-[#57534E] dark:text-[#A1A1AA] hover:text-[#141413] dark:hover:text-white'
            }`}
          >
            {item.active && (
              <motion.span
                layoutId="editor-nav-indicator"
                transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                className="absolute top-0 inset-x-4 h-0.5 rounded-full bg-[#D94126]"
              />
            )}
            {item.icon}
            <span className="truncate max-w-full">{item.label}</span>
          </button>
        ))}
      </nav>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={confirmAction?.kind === 'delete' ? 'Supprimer ce document ?' : 'Envoyer par Gmail ?'}
        description={
          confirmAction?.kind === 'delete'
            ? `« ${doc.title} » sera retiré définitivement de votre appareil.`
            : `Un e-mail avec le(s) PDF joint(s) sera envoyé à ${emailTo.trim()}.`
        }
        confirmLabel={confirmAction?.kind === 'delete' ? 'Supprimer' : 'Envoyer'}
        danger={confirmAction?.kind === 'delete'}
        onConfirm={runConfirmedAction}
        onCancel={() => setConfirmAction(null)}
      />
    </motion.div>
  );
};

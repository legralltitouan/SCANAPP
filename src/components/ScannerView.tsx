import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  Check,
  Crop,
  ImagePlus,
  Loader2,
  Plus,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DocCategory,
  ExtractedField,
  OcrBlock,
  Point2D,
  Quad,
  ScannedDocument,
  ScanLook,
  ScanPage,
} from '../types';
import { DEFAULT_QUAD, FULL_FRAME_QUAD, detectDocumentQuad, lerpQuad } from '../utils/autoDetect';
import {
  decodeImageFileToDataUrl,
  detectQuadFromImage,
  renderPerspectiveScan,
  toJpegDataUrl,
} from '../utils/imageProcessor';
import { IMAGE_ACCEPT_ATTR } from '../utils/fileFormats';
import { clamp, normalizeCategoryTag, orderQuadPoints } from '../utils/scannerMath';
import { SAMPLE_SCAN_SOURCES } from '../utils/storage';
import { ScanRevealSequence } from './ScanRevealSequence';

interface ScannerViewProps {
  onClose: () => void;
  onSaveDocument: (doc: ScannedDocument) => void;
  onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  isOnline: boolean;
  existingCategories?: string[];
  initialImportFile?: File | null;
}

type Stage = 'capture' | 'processing' | 'adjust' | 'review';

interface PendingScanResult {
  title: string;
  category: DocCategory;
  language: string;
  summary: string;
  ocrText: string;
  keyFields: ExtractedField[];
  actionItems: string[];
  tags: string[];
}

const LOOK_OPTIONS: Array<{ id: ScanLook; label: string }> = [
  { id: 'auto', label: 'Original' },
  { id: 'bw', label: 'N&B' },
];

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

export const ScannerView: React.FC<ScannerViewProps> = ({
  onClose,
  onSaveDocument,
  onPatchDocument,
  isOnline,
  existingCategories = [],
  initialImportFile = null,
}) => {
  const [stage, setStage] = useState<Stage>(initialImportFile ? 'processing' : 'capture');
  const [cameraState, setCameraState] = useState<'loading' | 'live' | 'unavailable'>('loading');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [sampleIdx, setSampleIdx] = useState(0);
  const [mediaAspect, setMediaAspect] = useState<number>(3 / 4);

  // Live auto-detection quad state
  const [liveQuad, setLiveQuad] = useState<Quad>(DEFAULT_QUAD);
  const [confidence, setConfidence] = useState(0);
  const liveQuadRef = useRef<Quad>(DEFAULT_QUAD);

  // Captured / imported pages state
  const [pages, setPages] = useState<ScanPage[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [ocrMeta, setOcrMeta] = useState<PendingScanResult | null>(null);
  const [ocrStatus, setOcrStatus] = useState<'idle' | 'running' | 'done'>('idle');
  const [processingPreview, setProcessingPreview] = useState<string | null>(null);
  const [processedRevealUrl, setProcessedRevealUrl] = useState<string | null>(null);
  const [revealQuad, setRevealQuad] = useState<Quad>(DEFAULT_QUAD);
  const revealAnimDoneRef = useRef(false);
  const pendingPageReadyRef = useRef<ScanPage | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [reprocessing, setReprocessing] = useState(false);
  const [saving, setSaving] = useState(false);

  // Hold doc ID if user finishes before background OCR returns
  const savedDocIdRef = useRef<string | null>(null);
  const initialImportHandledRef = useRef(false);
  const sourceTypeRef = useRef<'scan' | 'upload'>(initialImportFile ? 'upload' : 'scan');
  const originalFileNameRef = useRef<string | undefined>(initialImportFile?.name);

  // Manual corner adjustment state
  const [adjustQuad, setAdjustQuad] = useState<Quad>(DEFAULT_QUAD);
  const [adjustAspect, setAdjustAspect] = useState<number>(3 / 4);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const adjustContainerRef = useRef<HTMLDivElement>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const detectCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeSample = SAMPLE_SCAN_SOURCES[sampleIdx];
  const activePage = pages[activeIdx] ?? null;

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  // Fast background OCR layout extraction (with rotation angleDeg) — never blocks UI
  const runBackgroundOcr = useCallback(
    async (pageId: string, processedDataUrl: string) => {
      if (!isOnline) return;
      setOcrStatus('running');
      try {
        const { base64 } = await toJpegDataUrl(processedDataUrl, 1280);
        const res = await fetch('/api/ai/ocr-layout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageBase64: base64,
            mimeType: 'image/jpeg',
            existingCategories,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.result) {
          setOcrStatus('idle');
          return;
        }
        const r = data.result;
        const blocks: OcrBlock[] = Array.isArray(r.blocks) ? r.blocks : [];
        const detectedCat = normalizeCategoryTag(r.category);

        if (savedDocIdRef.current) {
          const targetId = savedDocIdRef.current;
          onPatchDocument(targetId, (prev) => ({
            ...prev,
            title:
              (prev.title.startsWith('Scan du ') || prev.sourceType === 'upload') && r.title
                ? String(r.title)
                : prev.title,
            category:
              prev.category === 'Autre' || prev.category === 'Documents'
                ? detectedCat
                : prev.category,
            language: r.language || prev.language,
            summary: prev.summary || r.summary || '',
            ocrText: [prev.ocrText, r.ocrText].filter(Boolean).join('\n\n'),
            keyFields: prev.keyFields.length ? prev.keyFields : r.keyFields || [],
            actionItems: prev.actionItems.length ? prev.actionItems : r.actionItems || [],
            tags: prev.tags.length ? prev.tags : r.tags || [],
            pages: prev.pages.map((p) =>
              p.id === pageId ? { ...p, ocrBlocks: blocks, ocrSource: 'ai' as const } : p
            ),
            updatedAt: new Date().toISOString(),
          }));
          return;
        }

        setPages((prev) =>
          prev.map((p) =>
            p.id === pageId ? { ...p, ocrBlocks: blocks, ocrSource: 'ai' as const } : p
          )
        );
        setOcrMeta((prev) => ({
          title: prev?.title || r.title || 'Document scanné',
          category: prev?.category && prev.category !== 'Autre' ? prev.category : detectedCat,
          language: prev?.language || r.language || 'Français',
          summary: prev?.summary || r.summary || '',
          ocrText: [prev?.ocrText, r.ocrText].filter(Boolean).join('\n\n'),
          keyFields: prev?.keyFields?.length ? prev.keyFields : r.keyFields || [],
          actionItems: prev?.actionItems?.length ? prev.actionItems : r.actionItems || [],
          tags: prev?.tags?.length ? prev.tags : r.tags || [],
        }));
        setOcrStatus('done');
      } catch {
        setOcrStatus('idle');
      }
    },
    [existingCategories, isOnline, onPatchDocument]
  );

  const finalizeRevealIntoReview = useCallback(() => {
    const readyPage = pendingPageReadyRef.current;
    if (!readyPage) return;
    pendingPageReadyRef.current = null;
    setPages((prev) => {
      const next = [...prev, readyPage];
      setActiveIdx(next.length - 1);
      return next;
    });
    setStage('review');
  }, []);

  const handleRevealAnimComplete = useCallback(() => {
    revealAnimDoneRef.current = true;
    if (pendingPageReadyRef.current) {
      finalizeRevealIntoReview();
    }
  }, [finalizeRevealIntoReview]);

  // Unified one-tap HD pipeline running IN PARALLEL with the choreographed motion sequence
  const runAutoPipeline = useCallback(
    async (sourceUrl: string, initialQuad: Quad, initialLook: ScanLook = 'auto') => {
      setStatusError(null);
      setProcessingPreview(sourceUrl);
      setProcessedRevealUrl(null);
      setRevealQuad(initialQuad);
      revealAnimDoneRef.current = false;
      pendingPageReadyRef.current = null;
      setStage('processing');

      try {
        const [rendered, aspect] = await Promise.all([
          renderPerspectiveScan({
            sourceUrl,
            quad: initialQuad,
            look: initialLook,
            rotation: 0,
            maxEdge: 2200,
          }),
          measureImageAspect(sourceUrl),
        ]);

        setAdjustAspect(aspect);
        setProcessedRevealUrl(rendered.dataUrl);
        const pageId = `pg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const newPage: ScanPage = {
          id: pageId,
          rawDataUrl: sourceUrl,
          processedDataUrl: rendered.dataUrl,
          ocrBlocks: [],
          ocrSource: 'ai',
          quad: initialQuad,
          look: initialLook,
          hd: true,
          rotation: 0,
          width: rendered.width,
          height: rendered.height,
        };

        // Start layout OCR right away in parallel while animation finishes
        void runBackgroundOcr(pageId, rendered.dataUrl);

        pendingPageReadyRef.current = newPage;
        if (revealAnimDoneRef.current) {
          finalizeRevealIntoReview();
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Erreur pendant le traitement.');
        setStage('capture');
      }
    },
    [finalizeRevealIntoReview, runBackgroundOcr]
  );

  // Unified image file importer
  const processImageFile = useCallback(
    async (file: File) => {
      setStatusError(null);
      setStage('processing');
      sourceTypeRef.current = 'upload';
      originalFileNameRef.current = file.name;
      try {
        const dataUrl = await decodeImageFileToDataUrl(file);
        setProcessingPreview(dataUrl);
        let quad: Quad = FULL_FRAME_QUAD;
        try {
          const det = await detectQuadFromImage(dataUrl);
          // Only auto-crop aggressively when the paper edge contrast is clearly detected
          quad = det.confidence >= 0.42 ? det.quad : FULL_FRAME_QUAD;
        } catch {
          quad = FULL_FRAME_QUAD;
        }
        await runAutoPipeline(dataUrl, quad, 'auto');
      } catch (err) {
        setStatusError(
          err instanceof Error
            ? err.message
            : 'Format d’image non pris en charge par ce navigateur.'
        );
        setStage('capture');
      }
    },
    [runAutoPipeline]
  );

  // Auto-process initialImportFile if user clicked "Importer" from the Home screen
  useEffect(() => {
    if (initialImportFile && !initialImportHandledRef.current) {
      initialImportHandledRef.current = true;
      void processImageFile(initialImportFile);
    }
  }, [initialImportFile, processImageFile]);

  // Open camera whenever entering capture stage
  useEffect(() => {
    if (stage !== 'capture') {
      stopCamera();
      return;
    }

    let cancelled = false;
    setCameraState('loading');
    setCameraError(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraState('unavailable');
      return;
    }

    navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1440 },
        },
        audio: false,
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
        setCameraState('live');
      })
      .catch(() => {
        if (!cancelled) {
          setCameraState('unavailable');
          setCameraError('Aperçu démo — cliquez OK ou importez une photo');
        }
      });

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [stage, stopCamera]);

  // Run live auto-crop quadrilateral detection on video stream
  useEffect(() => {
    if (stage !== 'capture' || cameraState !== 'live') return;
    const canvas = detectCanvasRef.current || document.createElement('canvas');
    detectCanvasRef.current = canvas;
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const id = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth) return;
      const ratio = video.videoWidth / video.videoHeight;
      if (Math.abs(ratio - mediaAspect) > 0.05) {
        setMediaAspect(ratio);
      }
      ctx.drawImage(video, 0, 0, 160, 120);
      const data = ctx.getImageData(0, 0, 160, 120).data;
      const result = detectDocumentQuad(data, 160, 120);
      const smoothed =
        result.confidence >= 0.34
          ? lerpQuad(liveQuadRef.current, result.quad, 0.28)
          : lerpQuad(liveQuadRef.current, DEFAULT_QUAD, 0.14);
      liveQuadRef.current = smoothed;
      setLiveQuad(smoothed);
      setConfidence(result.confidence);
    }, 140);

    return () => window.clearInterval(id);
  }, [stage, cameraState, mediaAspect]);

  useEffect(() => {
    if (stage !== 'capture' || cameraState !== 'unavailable') return;
    setLiveQuad(activeSample.quad);
    liveQuadRef.current = activeSample.quad;
    setConfidence(0.92);
  }, [stage, cameraState, activeSample]);

  const handleCapture = async () => {
    sourceTypeRef.current = 'scan';
    if (cameraState === 'live' && videoRef.current && videoRef.current.videoWidth > 0) {
      const video = videoRef.current;
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const quad = confidence >= 0.34 ? liveQuadRef.current : FULL_FRAME_QUAD;
      await runAutoPipeline(dataUrl, quad, 'auto');
    } else {
      await runAutoPipeline(activeSample.imageUrl, activeSample.quad, 'auto');
    }
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await processImageFile(file);
  };

  const rerenderActivePage = async (patch: Partial<Pick<ScanPage, 'look' | 'hd' | 'rotation' | 'quad'>>) => {
    if (!activePage || reprocessing) return;
    setReprocessing(true);
    try {
      const nextLook = patch.look ?? activePage.look;
      const nextHd = patch.hd ?? Boolean(activePage.hd);
      const nextRot = patch.rotation ?? activePage.rotation;
      const nextQuad = patch.quad ?? activePage.quad;
      const rendered = await renderPerspectiveScan({
        sourceUrl: activePage.rawDataUrl,
        quad: nextQuad,
        look: nextLook,
        rotation: nextRot,
        maxEdge: 2200,
      });
      setPages((prev) =>
        prev.map((p, i) =>
          i === activeIdx
            ? {
                ...p,
                look: nextLook,
                hd: nextHd,
                rotation: nextRot,
                quad: nextQuad,
                processedDataUrl: rendered.dataUrl,
                width: rendered.width,
                height: rendered.height,
                translatedDataUrl: undefined,
                translatedBlocks: undefined,
                // Invalidate OCR geometry if crop or rotation changed
                ...(patch.rotation !== undefined || patch.quad !== undefined ? { ocrBlocks: [] } : {}),
              }
            : p
        )
      );
      if (patch.rotation !== undefined || patch.quad !== undefined) {
        void runBackgroundOcr(activePage.id, rendered.dataUrl);
      }
    } finally {
      setReprocessing(false);
    }
  };

  const openAdjust = async () => {
    if (!activePage) return;
    const aspect = await measureImageAspect(activePage.rawDataUrl);
    setAdjustAspect(aspect);
    setAdjustQuad(activePage.quad);
    setStage('adjust');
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

  const applyAdjustQuad = async () => {
    if (!activePage) return;
    const ordered = orderQuadPoints(adjustQuad);
    setStage('review');
    await rerenderActivePage({ quad: ordered });
  };

  const handleDeletePage = (idx: number) => {
    setPages((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      if (next.length === 0) {
        setStage('capture');
        setOcrMeta(null);
        setOcrStatus('idle');
        setActiveIdx(0);
      } else {
        setActiveIdx(Math.min(activeIdx, next.length - 1));
      }
      return next;
    });
  };

  const handleFinish = () => {
    if (pages.length === 0 || saving) return;
    setSaving(true);
    const docId = `doc-${Date.now()}`;
    savedDocIdRef.current = docId;

    const totalSize = pages.reduce(
      (sum, p) => sum + Math.round((p.processedDataUrl.length * 3) / 4),
      0
    );
    const fallbackText = pages
      .flatMap((p) => p.ocrBlocks.map((b) => b.text))
      .join('\n')
      .trim();
    const fallbackTitle =
      originalFileNameRef.current?.replace(/\.[^.]+$/, '') ||
      `Scan du ${new Date().toLocaleDateString('fr-FR')}`;

    const doc: ScannedDocument = {
      id: docId,
      title: ocrMeta?.title || fallbackTitle,
      category: normalizeCategoryTag(ocrMeta?.category),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sourceType: sourceTypeRef.current,
      mimeType: 'image/jpeg',
      originalFileName: originalFileNameRef.current,
      sizeBytes: totalSize,
      pages,
      ocrText: ocrMeta?.ocrText || fallbackText,
      summary: ocrMeta?.summary || '',
      language: ocrMeta?.language || 'Français',
      keyFields: ocrMeta?.keyFields || [],
      actionItems: ocrMeta?.actionItems || [],
      tags: ocrMeta?.tags || [],
    };
    onSaveDocument(doc);
  };

  const isLocked = confidence >= 0.52;
  const strokeColor = isLocked ? '#10B981' : '#E05A3E';

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex flex-col bg-[#0C0C0E] text-white select-none"
      role="dialog"
      aria-modal="true"
      aria-label="Scanner un document"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT_ATTR}
        className="hidden"
        onChange={handleFilePick}
      />

      {/* Minimal Top Bar (smoothly hidden during choreographed processing sequence, glides in on review) */}
      <motion.div
        animate={{ opacity: stage === 'processing' ? 0 : 1, y: stage === 'processing' ? -12 : 0 }}
        transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
        className={`flex items-center justify-between px-4 py-3 shrink-0 ${
          stage === 'processing' ? 'pointer-events-none' : ''
        }`}
      >
        <button
          type="button"
          onClick={() => {
            stopCamera();
            onClose();
          }}
          aria-label="Fermer le scanner"
          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="text-sm font-medium tracking-tight text-white/95">
          {stage === 'capture' && (isLocked ? 'Document détecté' : 'Cadrez la page')}
          {stage === 'adjust' && 'Ajuster les bords'}
          {stage === 'review' &&
            (pages.length > 1 ? `Page ${activeIdx + 1} / ${pages.length}` : 'Vérifier & ajuster')}
        </div>

        <div className="min-w-[92px] flex justify-end">
          {stage === 'review' && pages.length > 0 && (
            <motion.button
              type="button"
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.25 }}
              whileTap={{ scale: 0.94 }}
              onClick={handleFinish}
              disabled={saving}
              className="h-10 px-4 rounded-full bg-[#D94126] hover:bg-[#BE351D] text-sm font-semibold text-white transition shadow-[0_6px_20px_rgba(217,65,38,0.4)] cursor-pointer disabled:opacity-60"
            >
              Terminer
            </motion.button>
          )}
        </div>
      </motion.div>

      {/* Main Focused Stage */}
      <div className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden px-4 pb-2">
        <AnimatePresence mode="wait">
          {stage === 'capture' && (
            <motion.div
              key="capture"
              initial={{ opacity: 0, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.22 }}
              className="relative max-h-full max-w-full flex items-center justify-center"
            >
              <div
                style={{ aspectRatio: String(mediaAspect) }}
                className="relative h-full max-h-[calc(100vh-14.5rem)] max-w-full rounded-3xl overflow-hidden bg-[#161618] border border-white/12 shadow-2xl"
              >
                {cameraState === 'live' ? (
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    autoPlay
                    className="w-full h-full object-fill"
                  />
                ) : (
                  <img
                    src={activeSample.imageUrl}
                    alt={activeSample.title}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      if (img.naturalWidth && img.naturalHeight) {
                        setMediaAspect(img.naturalWidth / img.naturalHeight);
                      }
                    }}
                    className="w-full h-full object-fill"
                  />
                )}

                <svg
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  className="absolute inset-0 w-full h-full pointer-events-none"
                  aria-hidden="true"
                >
                  <defs>
                    <mask id="scan-cutout-mask">
                      <rect width="100" height="100" fill="white" />
                      <polygon points={quadToPointsAttr(liveQuad)} fill="black" />
                    </mask>
                  </defs>
                  <rect
                    width="100"
                    height="100"
                    fill="rgba(0,0,0,0.42)"
                    mask="url(#scan-cutout-mask)"
                  />
                  <polygon
                    points={quadToPointsAttr(liveQuad)}
                    fill={isLocked ? 'rgba(16,185,129,0.08)' : 'rgba(224,90,62,0.10)'}
                    stroke={strokeColor}
                    strokeWidth="0.65"
                    vectorEffect="non-scaling-stroke"
                    style={{ transition: 'stroke 220ms ease, fill 220ms ease' }}
                  />
                  {liveQuad.map((p, idx) => (
                    <circle
                      key={idx}
                      cx={p.x * 100}
                      cy={p.y * 100}
                      r="1.7"
                      fill={strokeColor}
                      stroke="#FFFFFF"
                      strokeWidth="0.5"
                    />
                  ))}
                </svg>

                {cameraState === 'unavailable' && (
                  <div className="absolute top-3 left-1/2 -translate-x-1/2 max-w-[92%] rounded-full bg-black/65 backdrop-blur-md px-3.5 py-1 text-[11px] text-white/90 text-center whitespace-nowrap">
                    {cameraError || 'Aperçu de détection automatique'}
                  </div>
                )}

                {statusError && (
                  <div className="absolute bottom-3 left-3 right-3 rounded-xl bg-[#991B1B]/95 px-4 py-2.5 text-xs text-white text-center">
                    {statusError}
                  </div>
                )}
              </div>
            </motion.div>
          )}

          {stage === 'processing' && processingPreview && (
            <ScanRevealSequence
              rawPreviewUrl={processingPreview}
              processedPreviewUrl={processedRevealUrl}
              quad={revealQuad}
              onAnimationComplete={handleRevealAnimComplete}
            />
          )}

          {stage === 'adjust' && activePage && (
            <motion.div
              key="adjust"
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              ref={adjustContainerRef}
              style={{ aspectRatio: String(adjustAspect) }}
              className="relative h-full max-h-[calc(100vh-12rem)] max-w-full rounded-2xl overflow-hidden bg-[#161618] touch-none shadow-2xl"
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
                  <mask id="adjust-cutout-mask">
                    <rect width="100" height="100" fill="white" />
                    <polygon points={quadToPointsAttr(adjustQuad)} fill="black" />
                  </mask>
                </defs>
                <rect
                  width="100"
                  height="100"
                  fill="rgba(0,0,0,0.45)"
                  mask="url(#adjust-cutout-mask)"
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
            </motion.div>
          )}

          {stage === 'review' && activePage && (
            <motion.div
              key="review"
              initial={{ opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 320, damping: 28 }}
              className="relative w-full h-full max-w-lg flex flex-col items-center justify-center gap-3"
            >
              <div className="relative flex-1 min-h-0 w-full flex items-center justify-center">
                <img
                  src={activePage.processedDataUrl}
                  alt="Aperçu du scan"
                  className="max-h-full max-w-full rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.58)] bg-white object-contain"
                />

                {reprocessing && (
                  <div className="absolute inset-0 rounded-2xl bg-black/35 backdrop-blur-[2px] flex items-center justify-center">
                    <Loader2 className="w-7 h-7 text-white animate-spin" />
                  </div>
                )}

                {ocrStatus === 'running' && (
                  <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#141416]/88 backdrop-blur-md px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg">
                    <Loader2 className="w-3 h-3 animate-spin text-[#FF8A65]" />
                    <span>Analyse du texte…</span>
                  </div>
                )}
                {ocrStatus === 'done' && (
                  <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#10B981]/95 px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg">
                    <Check className="w-3 h-3" />
                    <span>Texte prêt</span>
                  </div>
                )}
              </div>

              {pages.length > 1 && (
                <div className="flex items-center gap-2 overflow-x-auto max-w-full py-1">
                  {pages.map((p, idx) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setActiveIdx(idx)}
                      className={`relative w-10 h-12 rounded-lg overflow-hidden border-2 shrink-0 cursor-pointer transition ${
                        idx === activeIdx
                          ? 'border-[#D94126] scale-105'
                          : 'border-white/25 opacity-70 hover:opacity-100'
                      }`}
                    >
                      <img
                        src={p.processedDataUrl}
                        alt={`Page ${idx + 1}`}
                        className="w-full h-full object-cover bg-white"
                      />
                    </button>
                  ))}
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Unified Bottom Action Bar */}
      <div className="px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] shrink-0">
        {stage === 'capture' && (
          <div className="max-w-md mx-auto flex flex-col items-center gap-3.5">
            {cameraState === 'unavailable' && (
              <div className="flex items-center gap-2 overflow-x-auto max-w-full pb-0.5">
                {SAMPLE_SCAN_SOURCES.map((s, idx) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSampleIdx(idx)}
                    className={`relative h-11 w-11 rounded-xl overflow-hidden border-2 transition shrink-0 cursor-pointer ${
                      idx === sampleIdx
                        ? 'border-[#D94126] scale-105'
                        : 'border-white/20 opacity-65 hover:opacity-100'
                    }`}
                    aria-label={`Tester avec ${s.title}`}
                  >
                    <img src={s.imageUrl} alt={s.title} className="w-full h-full object-cover" />
                  </button>
                ))}
              </div>
            )}

            <div className="w-full flex items-center justify-around">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Importer une photo"
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
              >
                <ImagePlus className="w-5 h-5" />
              </button>

              <motion.button
                type="button"
                whileTap={{ scale: 0.91 }}
                whileHover={{ scale: 1.04 }}
                onClick={handleCapture}
                aria-label="Capturer et recadrer automatiquement"
                className="w-[74px] h-[74px] rounded-full border-4 border-white flex items-center justify-center bg-[#D94126] hover:bg-[#E04D33] shadow-[0_0_36px_rgba(217,65,38,0.5)] cursor-pointer transition"
              >
                {cameraState === 'live' ? (
                  <Camera className="w-7 h-7 text-white" />
                ) : (
                  <span className="text-base font-semibold tracking-tight text-white">OK</span>
                )}
              </motion.button>

              <div className="min-w-[48px] text-right">
                {pages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setStage('review')}
                    aria-label="Retour aux pages scannées"
                    className="h-10 px-3 rounded-full bg-white/10 hover:bg-white/20 text-xs font-medium cursor-pointer"
                  >
                    {pages.length} p.
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {stage === 'adjust' && (
          <div className="max-w-md mx-auto flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setStage('review')}
              className="h-12 px-6 rounded-full bg-white/12 hover:bg-white/20 text-sm font-medium cursor-pointer transition"
            >
              Annuler
            </button>
            <motion.button
              type="button"
              whileTap={{ scale: 0.95 }}
              onClick={applyAdjustQuad}
              className="h-12 px-7 rounded-full bg-[#D94126] hover:bg-[#BE351D] text-sm font-semibold flex items-center gap-2 cursor-pointer transition"
            >
              <Check className="w-4 h-4" />
              <span>Valider</span>
            </motion.button>
          </div>
        )}

        {stage === 'review' && activePage && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="max-w-lg mx-auto flex flex-col sm:flex-row items-center justify-between gap-2.5"
          >
            {/* Animated look selector: Original / N&B (HD always active implicitly) */}
            <div className="inline-flex rounded-full bg-white/10 p-1 relative">
              {LOOK_OPTIONS.map((opt) => {
                const active = activePage.look === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => rerenderActivePage({ look: opt.id })}
                    className={`relative z-10 h-9 px-4 rounded-full text-xs font-medium transition cursor-pointer ${
                      active ? 'text-[#141413]' : 'text-white/75 hover:text-white'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="scanner-look-pill"
                        transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                        className="absolute inset-0 -z-10 rounded-full bg-white shadow-sm"
                      />
                    )}
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={openAdjust}
                aria-label="Ajuster les bords"
                className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
              >
                <Crop className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => rerenderActivePage({ rotation: (activePage.rotation + 90) % 360 })}
                aria-label="Pivoter"
                className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
              >
                <RotateCw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setStage('capture')}
                aria-label="Ajouter une page"
                className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
              >
                <Plus className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() => handleDeletePage(activeIdx)}
                aria-label="Supprimer cette page"
                className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-full bg-white/10 hover:bg-[#B91C1C]/80 transition cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        )}
      </div>
    </motion.div>
  );
};

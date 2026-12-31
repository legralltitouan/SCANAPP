import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Crop,
  Flashlight,
  ImagePlus,
  Loader2,
  Plus,
  RefreshCw,
  RotateCw,
  SwitchCamera,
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
import {
  DEFAULT_QUAD,
  FULL_FRAME_QUAD,
  detectDocumentQuad,
  lerpQuad,
  resolvePostCaptureQuad,
} from '../utils/autoDetect';
import {
  decodeAndPreloadImage,
  decodeImageFileToDataUrl,
  detectQuadFromImage,
  renderPerspectiveScan,
  renderTranslatedPageImage,
  toJpegDataUrl,
} from '../utils/imageProcessor';
import { runRobustPageOcr } from '../utils/robustOcr';
import { postAiJson } from '../utils/aiClient';
import { IMAGE_ACCEPT_ATTR } from '../utils/fileFormats';
import { clamp, normalizeCategoryTag, orderQuadPoints } from '../utils/scannerMath';
import { SAMPLE_SCAN_SOURCES } from '../utils/storage';
import { removePageAtIndex } from '../utils/touchGestures';
import type { GalleryDocSummary } from '../context/DocumentTasksContext';
import { PageStripBar } from './PageStripBar';
import { ScanRevealSequence } from './ScanRevealSequence';
import { ZoomablePageStage } from './ZoomablePageStage';

export interface AppendPagesOcrMeta {
  ocrText: string;
  summary: string;
  keyFields: ExtractedField[];
  actionItems: string[];
}

interface ScannerViewProps {
  onClose: () => void;
  onSaveDocument?: (doc: ScannedDocument) => void;
  onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  isOnline: boolean;
  existingCategories?: string[];
  galleryContext?: GalleryDocSummary[];
  onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
  initialImportFile?: File | null;
  initialImportFiles?: File[];
  appendMode?: boolean;
  appendTargetDocId?: string;
  onAppendPages?: (newPages: ScanPage[], ocrMeta: AppendPagesOcrMeta) => void;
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

export const ScannerView: React.FC<ScannerViewProps> = ({
  onClose,
  onSaveDocument,
  onPatchDocument,
  isOnline,
  existingCategories = [],
  galleryContext = [],
  onPromotedDocs,
  initialImportFile = null,
  initialImportFiles = [],
  appendMode = false,
  appendTargetDocId,
  onAppendPages,
}) => {
  const initialFiles = React.useMemo(
    () =>
      initialImportFiles.length > 0
        ? initialImportFiles
        : initialImportFile
        ? [initialImportFile]
        : [],
    [initialImportFile, initialImportFiles]
  );

  const [stage, setStage] = useState<Stage>(initialFiles.length > 0 ? 'processing' : 'capture');
  const [cameraState, setCameraState] = useState<'loading' | 'live' | 'unavailable'>('loading');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraAttempt, setCameraAttempt] = useState(0);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);
  const [sampleIdx, setSampleIdx] = useState(0);

  // Live auto-detection quad state
  const [liveQuad, setLiveQuad] = useState<Quad>(DEFAULT_QUAD);
  const [confidence, setConfidence] = useState(0);
  const [videoSize, setVideoSize] = useState<{ w: number; h: number } | null>(null);
  const liveQuadRef = useRef<Quad>(DEFAULT_QUAD);

  // Captured / imported pages state
  const [pages, setPages] = useState<ScanPage[]>([]);
  const pagesCountRef = useRef(0);
  pagesCountRef.current = pages.length;
  const [activeIdx, setActiveIdx] = useState(0);
  const activeIdxRef = useRef(0);
  activeIdxRef.current = activeIdx;
  const [ocrMeta, setOcrMeta] = useState<PendingScanResult | null>(null);
  const [ocrStatus, setOcrStatus] = useState<'idle' | 'running' | 'done' | 'empty' | 'error'>('idle');
  const [ocrErrorMsg, setOcrErrorMsg] = useState<string | null>(null);
  const [revealOcrBlocks, setRevealOcrBlocks] = useState<OcrBlock[]>([]);
  const [processingPreview, setProcessingPreview] = useState<string | null>(null);
  const [processedRevealUrl, setProcessedRevealUrl] = useState<string | null>(null);
  const [revealQuad, setRevealQuad] = useState<Quad>(DEFAULT_QUAD);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(null);
  const revealAnimDoneRef = useRef(false);
  const pendingPageReadyRef = useRef<ScanPage | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [reprocessing, setReprocessing] = useState(false);
  const [saving, setSaving] = useState(false);

  // Hold doc ID if user finishes before background OCR returns
  const savedDocIdRef = useRef<string | null>(null);
  const initialImportHandledRef = useRef(false);
  const sourceTypeRef = useRef<'scan' | 'upload'>(initialFiles.length > 0 ? 'upload' : 'scan');
  const originalFileNameRef = useRef<string | undefined>(initialFiles[0]?.name);

  // Manual corner adjustment state
  const [adjustQuad, setAdjustQuad] = useState<Quad>(DEFAULT_QUAD);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const adjustContainerRef = useRef<HTMLDivElement>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const detectCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveMissedFramesRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement>(null);

  const activeSample = SAMPLE_SCAN_SOURCES[sampleIdx];
  const activePage = pages[activeIdx] ?? null;

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setTorchOn(false);
    setTorchSupported(false);
  }, []);

  // Fast background OCR layout extraction (with raw-image fallback if whiteout hid faint ink)
  const runBackgroundOcr = useCallback(
    async (pageId: string, processedDataUrl: string, rawFallbackUrl?: string) => {
      if (!isOnline) {
        setOcrStatus('idle');
        setOcrErrorMsg(null);
        return;
      }
      setOcrStatus('running');
      setOcrErrorMsg(null);
      try {
        const robust = await runRobustPageOcr({
          imageUrl: processedDataUrl,
          rawFallbackUrl,
          existingCategories,
          galleryContext,
        });
        const r = robust.result ?? {};
        const blocks: OcrBlock[] = robust.blocks;
        const hasExtractedText = robust.hasExtractedText;

        if (!robust.result && !hasExtractedText) {
          setOcrStatus('error');
          setOcrErrorMsg('Texte non récupéré. Touchez pour réessayer.');
          return;
        }

        const detectedCat = normalizeCategoryTag(r.category);
        const promotedIds: string[] = Array.isArray(r.promotedDocIds) ? r.promotedDocIds : [];
        if (promotedIds.length > 0 && detectedCat !== 'Autre') {
          onPromotedDocs?.(detectedCat, promotedIds);
        }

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
            ocrText: hasExtractedText
              ? [prev.ocrText, robust.ocrText].filter(Boolean).join('\n\n')
              : prev.ocrText,
            keyFields: prev.keyFields.length ? prev.keyFields : r.keyFields || [],
            actionItems: prev.actionItems.length ? prev.actionItems : r.actionItems || [],
            tags: prev.tags.length ? prev.tags : r.tags || [],
            pages: prev.pages.map((p) =>
              p.id === pageId
                ? {
                    ...p,
                    ocrBlocks: blocks,
                    ...(hasExtractedText ? { ocrSource: 'ai' as const } : { ocrSource: undefined }),
                  }
                : p
            ),
            updatedAt: new Date().toISOString(),
          }));
          setOcrStatus(hasExtractedText ? 'done' : 'empty');
          return;
        }

        setPages((prev) =>
          prev.map((p) =>
            p.id === pageId
              ? {
                  ...p,
                  ocrBlocks: blocks,
                  ...(hasExtractedText ? { ocrSource: 'ai' as const } : { ocrSource: undefined }),
                }
              : p
          )
        );
        setOcrMeta((prev) => ({
          title: prev?.title || r.title || 'Document scanné',
          category: prev?.category && prev.category !== 'Autre' ? prev.category : detectedCat,
          language: prev?.language || r.language || 'Français',
          summary: prev?.summary || r.summary || '',
          ocrText: hasExtractedText
            ? [prev?.ocrText, robust.ocrText].filter(Boolean).join('\n\n')
            : prev?.ocrText || '',
          keyFields: prev?.keyFields?.length ? prev.keyFields : r.keyFields || [],
          actionItems: prev?.actionItems?.length ? prev.actionItems : r.actionItems || [],
          tags: prev?.tags?.length ? prev.tags : r.tags || [],
        }));
        setRevealOcrBlocks(blocks);
        setOcrStatus(hasExtractedText ? 'done' : 'empty');
      } catch (err) {
        setOcrStatus('error');
        setOcrErrorMsg(
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Lecture du texte impossible. Touchez pour réessayer.'
        );
      }
    },
    [existingCategories, galleryContext, isOnline, onPatchDocument, onPromotedDocs]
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

  // Fast batch flatbed pipeline (skips intro cinema when scanning multiple images or consecutive pages)
  const runFastBatchPipeline = useCallback(
    async (
      items: Array<{ sourceUrl: string; quad: Quad; look: ScanLook }>
    ) => {
      if (items.length === 0) return;
      setStatusError(null);
      setProcessedRevealUrl(null);
      setBatchProgress({ current: 1, total: items.length });
      setProcessingPreview(items[0].sourceUrl);
      setStage('processing');

      const builtPages: ScanPage[] = [];

      try {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          setBatchProgress({ current: i + 1, total: items.length });
          setProcessingPreview(item.sourceUrl);

          const rendered = await renderPerspectiveScan({
            sourceUrl: item.sourceUrl,
            quad: item.quad,
            look: item.look,
            rotation: 0,
            maxEdge: 2300,
          });
          await decodeAndPreloadImage(rendered.dataUrl);

          builtPages.push({
            id: `pg-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
            rawDataUrl: item.sourceUrl,
            processedDataUrl: rendered.dataUrl,
            ocrBlocks: [],
            ocrSource: undefined,
            quad: item.quad,
            look: item.look,
            hd: true,
            rotation: 0,
            width: rendered.width,
            height: rendered.height,
          });
        }

        setBatchProgress(null);

        const hadPagesBefore = pagesCountRef.current > 0;
        setPages((prev) => {
          const next = [...prev, ...builtPages];
          setActiveIdx(hadPagesBefore ? next.length - 1 : 0);
          return next;
        });

        // Kick off OCR sequentially across all newly added pages in background
        void (async () => {
          const orderedTargets = hadPagesBefore
            ? [builtPages[builtPages.length - 1], ...builtPages.slice(0, -1)]
            : builtPages;
          for (const target of orderedTargets) {
            if (target) {
              await runBackgroundOcr(target.id, target.processedDataUrl, target.rawDataUrl);
            }
          }
        })();
        setStage('review');
      } catch (err) {
        setBatchProgress(null);
        setStatusError(err instanceof Error ? err.message : 'Erreur pendant le traitement.');
        setStage(pagesCountRef.current > 0 ? 'review' : 'capture');
      }
    },
    [runBackgroundOcr]
  );

  // Unified one-tap HD pipeline running IN PARALLEL with the choreographed motion sequence
  // Skips the 10-beat cinema automatically when adding a consecutive page to an existing scan!
  const runAutoPipeline = useCallback(
    async (sourceUrl: string, initialQuad: Quad, initialLook: ScanLook = 'auto') => {
      if (pagesCountRef.current > 0 || appendMode) {
        await runFastBatchPipeline([{ sourceUrl, quad: initialQuad, look: initialLook }]);
        return;
      }
      setStatusError(null);
      setBatchProgress(null);
      setProcessingPreview(sourceUrl);
      setProcessedRevealUrl(null);
      setRevealOcrBlocks([]);
      setOcrStatus('idle');
      setRevealQuad(initialQuad);
      revealAnimDoneRef.current = false;
      pendingPageReadyRef.current = null;
      setStage('processing');

      try {
        // Yield briefly so the browser paints the entrance animation BEFORE heavy 2300px pixel processing
        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => window.setTimeout(resolve, 90))
        );
        const rendered = await renderPerspectiveScan({
          sourceUrl,
          quad: initialQuad,
          look: initialLook,
          rotation: 0,
          maxEdge: 2300,
        });

        await decodeAndPreloadImage(rendered.dataUrl);
        setProcessedRevealUrl(rendered.dataUrl);
        const pageId = `pg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const newPage: ScanPage = {
          id: pageId,
          rawDataUrl: sourceUrl,
          processedDataUrl: rendered.dataUrl,
          ocrBlocks: [],
          ocrSource: undefined,
          quad: initialQuad,
          look: initialLook,
          hd: true,
          rotation: 0,
          width: rendered.width,
          height: rendered.height,
        };

        // Start layout OCR right away in parallel while animation finishes (with raw-image fallback)
        void runBackgroundOcr(pageId, rendered.dataUrl, sourceUrl);

        pendingPageReadyRef.current = newPage;
        if (revealAnimDoneRef.current) {
          finalizeRevealIntoReview();
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Erreur pendant le traitement.');
        setStage('capture');
      }
    },
    [appendMode, finalizeRevealIntoReview, runBackgroundOcr, runFastBatchPipeline]
  );

  // Unified single or multi-image file importer
  const processImageFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setStatusError(null);
      sourceTypeRef.current = 'upload';
      if (!originalFileNameRef.current) {
        originalFileNameRef.current = files[0].name;
      }

      // Single image on empty new scan plays the choreographed reveal film; 2+ images, appendMode, or follow-up pages use fast batch!
      if (files.length === 1 && pagesCountRef.current === 0 && !appendMode) {
        setStage('processing');
        setBatchProgress(null);
        try {
          const dataUrl = await decodeImageFileToDataUrl(files[0]);
          setProcessingPreview(dataUrl);
          let quad: Quad = FULL_FRAME_QUAD;
          try {
            const det = await detectQuadFromImage(dataUrl);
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
        return;
      }

      setStage('processing');
      setBatchProgress({ current: 0, total: files.length });
      try {
        const prepared: Array<{ sourceUrl: string; quad: Quad; look: ScanLook }> = [];
        for (let i = 0; i < files.length; i++) {
          setBatchProgress({ current: i + 1, total: files.length });
          const dataUrl = await decodeImageFileToDataUrl(files[i]);
          if (i === 0) setProcessingPreview(dataUrl);
          let quad: Quad = FULL_FRAME_QUAD;
          try {
            const det = await detectQuadFromImage(dataUrl);
            quad = det.confidence >= 0.42 ? det.quad : FULL_FRAME_QUAD;
          } catch {
            quad = FULL_FRAME_QUAD;
          }
          prepared.push({ sourceUrl: dataUrl, quad, look: 'auto' });
        }
        await runFastBatchPipeline(prepared);
      } catch (err) {
        setBatchProgress(null);
        setStatusError(
          err instanceof Error
            ? err.message
            : 'Format d’image non pris en charge par ce navigateur.'
        );
        setStage(pagesCountRef.current > 0 ? 'review' : 'capture');
      }
    },
    [appendMode, runAutoPipeline, runFastBatchPipeline]
  );

  // Auto-process initialImportFiles if user clicked "Importer" from the Home screen
  useEffect(() => {
    if (initialFiles.length > 0 && !initialImportHandledRef.current) {
      initialImportHandledRef.current = true;
      void processImageFiles(initialFiles);
    }
  }, [initialFiles, processImageFiles]);

  // Open camera whenever entering capture stage — always keep <video> mounted until permanently unavailable
  useEffect(() => {
    if (stage !== 'capture') {
      stopCamera();
      return;
    }

    let cancelled = false;
    setCameraState('loading');
    setCameraError(null);
    setTorchOn(false);
    setTorchSupported(false);

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraState('unavailable');
      setCameraError('Caméra directe non supportée par ce navigateur. Utilisez Photo ou Importer.');
      return;
    }

    const acquireStream = async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 2560 },
            height: { ideal: 1920 },
          },
          audio: false,
        });
      } catch {
        // Fallback with looser video constraints for older Android/iOS WebViews
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode } },
          audio: false,
        });
      }

      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = stream;

      // Inspect track capabilities for torch toggle & continuous autofocus
      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities() as MediaTrackCapabilities & {
            torch?: boolean;
            focusMode?: string[];
          };
          setTorchSupported(Boolean(caps.torch));
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
            void track
              .applyConstraints({
                advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
              })
              .catch(() => {});
          }
        } catch {
          // Ignore unsupported constraints
        }
      }

      const attachToVideo = async (): Promise<void> => {
        const video = videoRef.current;
        if (!video) return;
        if (video.srcObject !== stream) {
          video.srcObject = stream;
        }
        await new Promise<void>((resolve) => {
          if (video.readyState >= 1 && video.videoWidth > 0) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            video.removeEventListener('loadedmetadata', finish);
            video.removeEventListener('canplay', finish);
            resolve();
          };
          video.addEventListener('loadedmetadata', finish);
          video.addEventListener('canplay', finish);
          window.setTimeout(finish, 2600);
        });
        await video.play().catch(() => {});
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          setVideoSize({ w: video.videoWidth, h: video.videoHeight });
        }
      };

      await attachToVideo();
      if (!cancelled) {
        setCameraState('live');
      }
    };

    acquireStream().catch(() => {
      if (!cancelled) {
        stopCamera();
        setCameraState('unavailable');
        setCameraError('Caméra bloquée ou indisponible — utilisez Photo, Importer ou un exemple.');
      }
    });

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [stage, facingMode, cameraAttempt, stopCamera]);

  // Safety re-sync in case React re-mounted the <video> node after stream acquisition
  useEffect(() => {
    if (stage !== 'capture' || cameraState === 'unavailable') return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (video && stream && video.srcObject !== stream) {
      video.srcObject = stream;
      video.play().catch(() => {});
    }
  }, [stage, cameraState]);

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setStatusError('Le flash n’est pas contrôlable sur cet appareil.');
    }
  };

  // Run proportional live auto-crop quadrilateral detection on active video stream
  useEffect(() => {
    if (stage !== 'capture' || cameraState !== 'live') return;
    const canvas = detectCanvasRef.current || document.createElement('canvas');
    detectCanvasRef.current = canvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const id = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      setVideoSize((prev) =>
        prev && prev.w === video.videoWidth && prev.h === video.videoHeight
          ? prev
          : { w: video.videoWidth, h: video.videoHeight }
      );
      const detectW = 320;
      const detectH = Math.max(120, Math.round((video.videoHeight / video.videoWidth) * detectW));
      if (canvas.width !== detectW || canvas.height !== detectH) {
        canvas.width = detectW;
        canvas.height = detectH;
      }
      ctx.drawImage(video, 0, 0, detectW, detectH);
      const data = ctx.getImageData(0, 0, detectW, detectH).data;
      const result = detectDocumentQuad(data, detectW, detectH);
      let smoothed = liveQuadRef.current;
      if (result.confidence >= 0.44) {
        liveMissedFramesRef.current = 0;
        smoothed = lerpQuad(liveQuadRef.current, result.quad, 0.34);
      } else {
        liveMissedFramesRef.current += 1;
        // Hold last confident frame briefly to stay rock-steady instead of jumping onto white background
        if (liveMissedFramesRef.current >= 4) {
          smoothed = lerpQuad(liveQuadRef.current, DEFAULT_QUAD, 0.16);
        }
      }
      liveQuadRef.current = smoothed;
      setLiveQuad(smoothed);
      setConfidence(result.confidence);
    }, 160);

    return () => window.clearInterval(id);
  }, [stage, cameraState]);

  useEffect(() => {
    if (stage !== 'capture' || cameraState !== 'unavailable') return;
    setLiveQuad(activeSample.quad);
    liveQuadRef.current = activeSample.quad;
    setConfidence(0.92);
  }, [stage, cameraState, activeSample]);

  const captureFromVideoElement = async (): Promise<string | null> => {
    const stream = streamRef.current;
    const track = stream?.getVideoTracks()[0];

    // Prefer full-sensor hardware ImageCapture when available (Android Chrome / modern browsers)
    const ImageCaptureCtor = (
      window as unknown as {
        ImageCapture?: new (track: MediaStreamTrack) => { takePhoto: () => Promise<Blob> };
      }
    ).ImageCapture;

    if (track && ImageCaptureCtor) {
      try {
        const ic = new ImageCaptureCtor(track);
        const photoBlob = await ic.takePhoto();
        if (photoBlob && photoBlob.size > 1024) {
          const dataUrl = await decodeImageFileToDataUrl(
            new File([photoBlob], 'capture.jpg', { type: photoBlob.type || 'image/jpeg' }),
            3200
          );
          return dataUrl;
        }
      } catch {
        // Fall through smoothly to high-res canvas video capture
      }
    }

    const video = videoRef.current;
    if (!video || video.videoWidth < 64 || video.videoHeight < 64) {
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.96);
  };

  const handleCapture = async () => {
    if (capturingShot) return;
    sourceTypeRef.current = 'scan';

    // NEVER substitute demo sample image when camera is initializing or active
    if (cameraState === 'loading') {
      setStatusError('Patientez 1 seconde pendant l’activation de la caméra ou utilisez « Photo ».');
      return;
    }

    if (cameraState === 'live') {
      setCapturingShot(true);
      setStatusError(null);
      try {
        const dataUrl = await captureFromVideoElement();
        if (!dataUrl) {
          setStatusError('Flux vidéo non prêt — essayez de réactiver la caméra ou utilisez « Photo ».');
          return;
        }
        let quad: Quad = FULL_FRAME_QUAD;
        try {
          const [capturedImg, detected] = await Promise.all([
            decodeAndPreloadImage(dataUrl),
            detectQuadFromImage(dataUrl),
          ]);
          const previewAspect = videoSize && videoSize.h > 0 ? videoSize.w / videoSize.h : 0;
          const captureAspect =
            capturedImg.naturalHeight > 0 ? capturedImg.naturalWidth / capturedImg.naturalHeight : 0;
          quad = resolvePostCaptureQuad({
            detected,
            previewQuad: liveQuadRef.current,
            previewConfidence: confidence,
            previewAspect,
            captureAspect,
          });
        } catch {
          quad = confidence >= 0.46 ? liveQuadRef.current : FULL_FRAME_QUAD;
        }
        await runAutoPipeline(dataUrl, quad, 'auto');
      } finally {
        setCapturingShot(false);
      }
      return;
    }

    // Explicit demo fallback ONLY when hardware camera is genuinely unavailable
    await runAutoPipeline(activeSample.imageUrl, activeSample.quad, 'auto');
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;
    await processImageFiles(files);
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
        maxEdge: 2300,
      });
      await decodeAndPreloadImage(rendered.dataUrl);
      const geometryChanged = patch.rotation !== undefined || patch.quad !== undefined;
      let preservedTranslatedUrl = activePage.translatedDataUrl;
      let preservedTranslatedBlocks = activePage.translatedBlocks;
      if (
        !geometryChanged &&
        activePage.translatedBlocks?.length &&
        activePage.ocrBlocks?.length
      ) {
        try {
          const rerenderedTrans = await renderTranslatedPageImage({
            baseDataUrl: rendered.dataUrl,
            originalBlocks: activePage.ocrBlocks,
            translatedBlocks: activePage.translatedBlocks,
          });
          await decodeAndPreloadImage(rerenderedTrans.dataUrl);
          preservedTranslatedUrl = rerenderedTrans.dataUrl;
          preservedTranslatedBlocks = rerenderedTrans.translatedBlocks;
        } catch {
          preservedTranslatedUrl = undefined;
          preservedTranslatedBlocks = undefined;
        }
      } else if (geometryChanged) {
        preservedTranslatedUrl = undefined;
        preservedTranslatedBlocks = undefined;
      }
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
                translatedDataUrl: preservedTranslatedUrl,
                translatedBlocks: preservedTranslatedBlocks,
                // Invalidate OCR geometry if crop or rotation changed
                ...(geometryChanged
                  ? { ocrBlocks: [], ocrSource: undefined }
                  : {}),
              }
            : p
        )
      );
      if (patch.rotation !== undefined || patch.quad !== undefined) {
        void runBackgroundOcr(activePage.id, rendered.dataUrl, activePage.rawDataUrl);
      }
    } finally {
      setReprocessing(false);
    }
  };

  const openAdjust = () => {
    if (!activePage) return;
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (stage === 'adjust') {
        setStage('review');
      } else if (stage !== 'processing' && !saving) {
        stopCamera();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stage, saving, stopCamera, onClose]);

  const applyAdjustQuad = async () => {
    if (!activePage) return;
    const ordered = orderQuadPoints(adjustQuad);
    setStage('review');
    await rerenderActivePage({ quad: ordered });
  };

  const handleDeletePage = useCallback((idx: number) => {
    setPages((prev) => {
      const { items: next, activeIdx: nextActive } = removePageAtIndex(
        prev,
        idx,
        activeIdxRef.current
      );
      if (next.length === 0) {
        setStage('capture');
        setOcrMeta(null);
        setOcrStatus('idle');
        setActiveIdx(0);
      } else {
        setActiveIdx(nextActive);
      }
      return next;
    });
  }, []);

  const handleFinish = () => {
    if (pages.length === 0 || saving) return;
    setSaving(true);
    const fallbackText = pages
      .flatMap((p) => p.ocrBlocks.map((b) => b.text))
      .join('\n')
      .trim();

    if (appendMode && onAppendPages) {
      if (appendTargetDocId) {
        savedDocIdRef.current = appendTargetDocId;
      }
      onAppendPages(pages, {
        ocrText: ocrMeta?.ocrText || fallbackText,
        summary: ocrMeta?.summary || '',
        keyFields: ocrMeta?.keyFields || [],
        actionItems: ocrMeta?.actionItems || [],
      });
      return;
    }

    const docId = `doc-${Date.now()}`;
    savedDocIdRef.current = docId;

    const totalSize = pages.reduce(
      (sum, p) => sum + Math.round((p.processedDataUrl.length * 3) / 4),
      0
    );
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
    onSaveDocument?.(doc);
  };

  const isLocked = confidence >= 0.52;
  const strokeColor = isLocked ? '#10B981' : '#E05A3E';

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, scale: 1.02 }}
      transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-50 flex flex-col bg-[#0C0C0E] text-white select-none"
      role="dialog"
      aria-modal="true"
      aria-label="Scanner un document"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={IMAGE_ACCEPT_ATTR}
        className="hidden"
        onChange={handleFilePick}
      />
      <input
        ref={nativeCameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleFilePick}
      />

      {/* Minimal Top Bar (smoothly hidden during choreographed processing sequence, glides in on review) */}
      <motion.div
        animate={{ opacity: stage === 'processing' ? 0 : 1, y: stage === 'processing' ? -10 : 0 }}
        transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1], delay: stage === 'review' ? 0.06 : 0 }}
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
          {stage === 'capture' &&
            (cameraState === 'loading'
              ? 'Activation de la caméra…'
              : appendMode
              ? `Ajouter une page${pages.length > 0 ? ` (${pages.length} prête${pages.length > 1 ? 's' : ''})` : ''}`
              : pages.length > 0
              ? `Ajout rapide · Page ${pages.length + 1}`
              : isLocked
              ? 'Document détecté'
              : 'Cadrez la page')}
          {stage === 'adjust' && 'Ajuster les bords'}
          {stage === 'review' &&
            (appendMode
              ? pages.length > 1
                ? `Nouvelles pages · ${activeIdx + 1}/${pages.length}`
                : 'Nouvelle page'
              : pages.length > 1
              ? `Page ${activeIdx + 1} / ${pages.length}`
              : 'Vérifier & ajuster')}
        </div>

        <div className="min-w-[44px] flex items-center justify-end gap-1.5">
          {stage === 'capture' && cameraState === 'live' && torchSupported && (
            <button
              type="button"
              onClick={() => void handleToggleTorch()}
              aria-label={torchOn ? 'Éteindre le flash' : 'Allumer le flash'}
              className={`min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full transition cursor-pointer ${
                torchOn ? 'bg-[#F59E0B] text-black' : 'bg-white/10 hover:bg-white/20 text-white'
              }`}
            >
              <Flashlight className="w-4 h-4" />
            </button>
          )}
          {stage === 'capture' && cameraState === 'live' && (
            <button
              type="button"
              onClick={() => setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))}
              aria-label="Changer de caméra"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
            >
              <SwitchCamera className="w-4 h-4" />
            </button>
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
              className="relative w-full h-full flex items-center justify-center"
            >
              <div
                style={
                  cameraState === 'live' && videoSize
                    ? { aspectRatio: `${videoSize.w} / ${videoSize.h}` }
                    : undefined
                }
                className="relative inline-flex items-center justify-center max-w-full max-h-[calc(100dvh-14.5rem)] rounded-3xl overflow-hidden bg-[#161618] border border-white/12 shadow-2xl"
              >
                {cameraState !== 'unavailable' ? (
                  <>
                    <video
                      ref={videoRef}
                      playsInline
                      muted
                      autoPlay
                      data-testid="scanner-live-video"
                      className={`block w-full h-full max-w-full max-h-[calc(100dvh-14.5rem)] object-contain transition-opacity duration-200 ${
                        cameraState === 'live' ? 'opacity-100' : 'opacity-0'
                      }`}
                    />
                    {cameraState === 'loading' && (
                      <div className="absolute inset-0 min-w-[260px] min-h-[340px] flex flex-col items-center justify-center gap-3 px-6 text-center bg-[#161618]">
                        <Loader2 className="w-7 h-7 animate-spin text-[#D94126]" />
                        <p className="text-xs font-medium text-white/85">
                          Ouverture de l’appareil photo…
                        </p>
                        <button
                          type="button"
                          onClick={() => nativeCameraInputRef.current?.click()}
                          className="mt-1 h-9 px-3.5 rounded-full bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Camera className="w-3.5 h-3.5" />
                          <span>Utiliser l’appareil photo natif</span>
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <img
                    src={activeSample.imageUrl}
                    alt={activeSample.title}
                    className="block w-auto h-auto max-w-full max-h-[calc(100dvh-14.5rem)] object-contain"
                  />
                )}

                {cameraState !== 'loading' && (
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
                )}

                {cameraState === 'unavailable' && (
                  <div className="absolute top-3 inset-x-3 flex flex-wrap items-center justify-center gap-1.5">
                    <div className="max-w-full rounded-full bg-black/70 backdrop-blur-md px-3 py-1 text-[11px] text-white/90 text-center truncate">
                      {cameraError || 'Aperçu exemple'}
                    </div>
                    <button
                      type="button"
                      onClick={() => setCameraAttempt((n) => n + 1)}
                      className="rounded-full bg-white/15 hover:bg-white/25 backdrop-blur-md px-2.5 py-1 text-[11px] font-medium text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Réessayer</span>
                    </button>
                  </div>
                )}

                {statusError && (
                  <div className="absolute bottom-3 left-3 right-3 rounded-xl bg-[#991B1B]/95 px-4 py-2.5 text-xs text-white text-center shadow-lg">
                    {statusError}
                  </div>
                )}
              </div>
            </motion.div>
          )}

          {stage === 'adjust' && activePage && (
            <motion.div
              key="adjust"
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              className="relative w-full h-full flex items-center justify-center"
            >
              <div
                ref={adjustContainerRef}
                className="relative inline-flex items-center justify-center max-w-full max-h-[calc(100dvh-12rem)] rounded-2xl overflow-hidden bg-[#161618] touch-none shadow-2xl"
              >
                <img
                  src={activePage.rawDataUrl}
                  alt="Ajuster les bords"
                  className="block w-auto h-auto max-w-full max-h-[calc(100dvh-12rem)] object-contain pointer-events-none select-none"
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
            </motion.div>
          )}

          {stage === 'review' && activePage && (
            <motion.div
              key="review"
              initial={{ opacity: 1, scale: 1.03 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.98 }}
              transition={{ duration: 0.56, ease: [0.22, 1, 0.36, 1] }}
              className="relative w-full h-full flex flex-col items-center justify-center gap-2.5"
            >
              <div className="relative flex-1 min-h-0 w-full flex items-center justify-center">
                <ZoomablePageStage
                  darkSurface
                  resetKey={activePage.id}
                  canSwipePages={pages.length > 1}
                  canGoPrev={activeIdx > 0}
                  canGoNext={activeIdx < pages.length - 1}
                  onSwipePage={(dir) =>
                    setActiveIdx((i) =>
                      dir === 'next' ? Math.min(pages.length - 1, i + 1) : Math.max(0, i - 1)
                    )
                  }
                  className="w-full h-full"
                >
                  <AnimatePresence mode="wait" initial={false}>
                    <motion.div
                      key={activePage.id}
                      initial={{ opacity: 0.72, scale: 0.985 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0.65, scale: 0.985 }}
                      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                      className="relative w-full max-w-[392px] max-h-[calc(100vh-20rem)] sm:max-h-[calc(100vh-17.5rem)] flex items-center justify-center"
                    >
                      <img
                        src={activePage.processedDataUrl}
                        alt="Aperçu du scan"
                        draggable={false}
                        style={{
                          aspectRatio:
                            activePage.width > 0 && activePage.height > 0
                              ? String(activePage.width / activePage.height)
                              : undefined,
                        }}
                        className="max-h-[calc(100vh-20rem)] sm:max-h-[calc(100vh-17.5rem)] max-w-full w-auto h-auto rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.58)] bg-white object-contain select-none"
                      />

                      {reprocessing && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl"
                        >
                          <div className="absolute inset-y-0 w-2/5 -skew-x-12 bg-gradient-to-r from-transparent via-white/45 to-transparent animate-paper-sweep" />
                        </div>
                      )}

                      {ocrStatus === 'running' && (
                        <motion.div
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.32, delay: 0.14 }}
                          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#141416]/88 backdrop-blur-md px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg whitespace-nowrap"
                        >
                          <Loader2 className="w-3 h-3 animate-spin text-[#FF8A65]" />
                          <span>Analyse du texte…</span>
                        </motion.div>
                      )}
                      {ocrStatus === 'done' && (
                        <motion.div
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.32, delay: 0.14 }}
                          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#10B981]/95 px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg whitespace-nowrap"
                        >
                          <Check className="w-3 h-3" />
                          <span>
                            {activePage.ocrBlocks.length > 0
                              ? `Texte prêt (${activePage.ocrBlocks.length})`
                              : 'Texte prêt'}
                          </span>
                        </motion.div>
                      )}
                      {ocrStatus === 'empty' && activePage && (
                        <motion.button
                          type="button"
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.28, delay: 0.08 }}
                          onClick={() =>
                            void runBackgroundOcr(
                              activePage.id,
                              activePage.processedDataUrl,
                              activePage.rawDataUrl
                            )
                          }
                          title="Aucun texte détecté — toucher pour relancer l’analyse"
                          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#B45309]/95 hover:bg-[#92400E] px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg whitespace-nowrap cursor-pointer"
                        >
                          <RotateCw className="w-3 h-3" />
                          <span>Aucun texte · Réessayer</span>
                        </motion.button>
                      )}
                      {ocrStatus === 'error' && activePage && (
                        <motion.button
                          type="button"
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.28, delay: 0.08 }}
                          onClick={() =>
                            void runBackgroundOcr(
                              activePage.id,
                              activePage.processedDataUrl,
                              activePage.rawDataUrl
                            )
                          }
                          title={ocrErrorMsg || 'Réessayer la détection du texte'}
                          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-[#B91C1C]/95 hover:bg-[#991B1B] px-3.5 py-1.5 flex items-center gap-1.5 text-[11px] font-medium text-white shadow-lg whitespace-nowrap cursor-pointer"
                        >
                          <RotateCw className="w-3 h-3" />
                          <span>Texte non lu · Réessayer</span>
                        </motion.button>
                      )}
                    </motion.div>
                  </AnimatePresence>
                </ZoomablePageStage>

                {/* Desktop chevron fallback when reviewing multiple pages */}
                {pages.length > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={activeIdx === 0}
                      onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                      aria-label="Page précédente"
                      className="hidden sm:flex absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/12 hover:bg-white/22 text-white items-center justify-center disabled:opacity-25 cursor-pointer transition"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </button>
                    <button
                      type="button"
                      disabled={activeIdx === pages.length - 1}
                      onClick={() => setActiveIdx((i) => Math.min(pages.length - 1, i + 1))}
                      aria-label="Page suivante"
                      className="hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/12 hover:bg-white/22 text-white items-center justify-center disabled:opacity-25 cursor-pointer transition"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </button>
                  </>
                )}
              </div>

              <PageStripBar
                darkSurface
                canDeleteSinglePage
                pages={pages}
                activeIdx={activeIdx}
                onSelectPage={setActiveIdx}
                onReorderPages={(nextPages, nextActive) => {
                  setPages(nextPages);
                  setActiveIdx(nextActive);
                }}
                onDeletePage={handleDeletePage}
              />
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
                className="min-h-[48px] min-w-[48px] px-3 flex flex-col items-center justify-center gap-0.5 rounded-2xl bg-white/10 hover:bg-white/20 transition cursor-pointer"
              >
                <ImagePlus className="w-5 h-5" />
                <span className="text-[10px] text-white/75">Galerie</span>
              </button>

              <motion.button
                type="button"
                whileTap={{ scale: 0.91 }}
                whileHover={{ scale: 1.04 }}
                onClick={() => void handleCapture()}
                disabled={capturingShot || cameraState === 'loading'}
                data-testid="scanner-shutter-button"
                aria-label="Capturer et recadrer automatiquement"
                className="w-[74px] h-[74px] rounded-full border-4 border-white flex items-center justify-center bg-[#D94126] hover:bg-[#E04D33] shadow-[0_0_36px_rgba(217,65,38,0.5)] cursor-pointer transition disabled:opacity-55"
              >
                {capturingShot || cameraState === 'loading' ? (
                  <Loader2 className="w-6 h-6 text-white animate-spin" />
                ) : cameraState === 'live' ? (
                  <Camera className="w-7 h-7 text-white" />
                ) : (
                  <span className="text-sm font-semibold tracking-tight text-white">Démo</span>
                )}
              </motion.button>

              <div className="min-w-[48px] flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => nativeCameraInputRef.current?.click()}
                  aria-label="Appareil photo natif"
                  className="min-h-[48px] min-w-[48px] px-3 flex flex-col items-center justify-center gap-0.5 rounded-2xl bg-white/10 hover:bg-white/20 transition cursor-pointer"
                >
                  <Camera className="w-5 h-5" />
                  <span className="text-[10px] text-white/75">Photo</span>
                </button>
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
            className="max-w-lg mx-auto flex flex-col gap-3"
          >
            {/* Tools strip */}
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded-full bg-white/10 p-1 relative shrink-0">
                {LOOK_OPTIONS.map((opt) => {
                  const active = activePage.look === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => rerenderActivePage({ look: opt.id })}
                      className={`relative z-10 h-9 px-3.5 rounded-full text-xs font-medium transition cursor-pointer ${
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
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
                >
                  <Crop className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => rerenderActivePage({ rotation: (activePage.rotation + 90) % 360 })}
                  aria-label="Pivoter"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
                >
                  <RotateCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setStage('capture')}
                  aria-label="Ajouter une page"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
                >
                  <Plus className="w-5 h-5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleDeletePage(activeIdx)}
                  aria-label="Supprimer cette page"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-[#B91C1C]/80 transition cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Primary thumb-zone CTA at the bottom of the screen */}
            <motion.button
              type="button"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.32, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
              whileTap={{ scale: 0.97 }}
              onClick={handleFinish}
              disabled={saving}
              data-testid="scanner-finish-button"
              className="w-full h-12 rounded-full bg-[#D94126] hover:bg-[#BE351D] text-[15px] font-semibold text-white flex items-center justify-center gap-2 transition shadow-[0_10px_28px_rgba(217,65,38,0.44)] cursor-pointer disabled:opacity-60"
            >
              <Check className="w-4 h-4" />
              <span>
                {appendMode
                  ? `Ajouter au document${pages.length > 1 ? ` (${pages.length} pages)` : ''}`
                  : `Terminer${pages.length > 1 ? ` (${pages.length} pages)` : ''}`}
              </span>
            </motion.button>
          </motion.div>
        )}
      </div>

      {/* Sibling cinema overlay for 1st single-image scan; clean fast batch progress card for multi-image / follow-up scans */}
      <AnimatePresence>
        {stage === 'processing' && batchProgress && (
          <motion.div
            key="batch-processing"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.24 }}
            className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#0C0C0E] px-6 text-white"
          >
            <div className="w-full max-w-xs space-y-5 text-center">
              {processingPreview && (
                <div className="mx-auto w-36 aspect-[3/4] rounded-2xl overflow-hidden bg-[#18181B] border border-white/15 shadow-2xl relative">
                  <img
                    src={processingPreview}
                    alt="Préparation de la page"
                    className="w-full h-full object-cover opacity-85"
                  />
                  <div className="pointer-events-none absolute inset-0 overflow-hidden">
                    <div className="absolute inset-y-0 w-1/2 -skew-x-12 bg-gradient-to-r from-transparent via-white/35 to-transparent animate-paper-sweep" />
                  </div>
                </div>
              )}
              <div className="space-y-2">
                <p className="text-sm font-semibold tracking-tight">
                  Redressement rapide · {batchProgress.current} / {batchProgress.total}
                </p>
                <div className="h-1.5 w-full rounded-full bg-white/12 overflow-hidden">
                  <div
                    className="h-full rounded-full gemini-progress-fill transition-all duration-300"
                    style={{
                      width: `${Math.max(18, Math.round((batchProgress.current / Math.max(1, batchProgress.total)) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            </div>
          </motion.div>
        )}

        {stage === 'processing' && !batchProgress && processingPreview && (
          <ScanRevealSequence
            rawPreviewUrl={processingPreview}
            processedPreviewUrl={processedRevealUrl}
            quad={revealQuad}
            ocrStatus={ocrStatus}
            ocrBlocks={revealOcrBlocks}
            onAnimationComplete={handleRevealAnimComplete}
          />
        )}
      </AnimatePresence>
    </motion.div>
  );
};

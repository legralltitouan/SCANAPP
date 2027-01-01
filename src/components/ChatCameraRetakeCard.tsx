import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import type { ChatRetakeRequest, OcrBlock, Quad, ScannedDocument } from '../types';
import {
  decodeAndPreloadImage,
  decodeImageFileToDataUrl,
  detectQuadFromImage,
  renderPerspectiveScan,
  toJpegDataUrl,
} from '../utils/imageProcessor';
import { DEFAULT_QUAD, detectDocumentQuad, lerpQuad } from '../utils/autoDetect';
import { IMAGE_ACCEPT_ATTR } from '../utils/fileFormats';
import { assessPageReadability, type PageQualityAssessment } from '../utils/documentQuality';
import { postAiJson } from '../utils/aiClient';
import type { GalleryDocSummary } from '../context/DocumentTasksContext';

export interface RetakeReplacementPayload {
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
  quality: PageQualityAssessment;
}

interface ChatCameraRetakeCardProps {
  request: ChatRetakeRequest;
  existingCategories?: string[];
  galleryContext?: GalleryDocSummary[];
  onApplyReplacement: (
    docId: string,
    pageIndex: number,
    payload: RetakeReplacementPayload
  ) => void;
  onAppendPage?: (
    docId: string,
    payload: RetakeReplacementPayload
  ) => void;
  onMarkResolved?: () => void;
}

type RetakeStage = 'idle' | 'camera' | 'analyzing' | 'review';

export const ChatCameraRetakeCard: React.FC<ChatCameraRetakeCardProps> = ({
  request,
  existingCategories = [],
  galleryContext = [],
  onApplyReplacement,
  onAppendPage,
  onMarkResolved,
}) => {
  const isAppendMode = request.mode === 'append_page';
  const [stage, setStage] = useState<RetakeStage>('idle');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [liveQuad, setLiveQuad] = useState<Quad>(DEFAULT_QUAD);
  const [candidate, setCandidate] = useState<RetakeReplacementPayload | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const detectTimerRef = useRef<number | null>(null);
  const liveQuadRef = useRef<Quad>(DEFAULT_QUAD);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (stage !== 'camera') return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (video && stream && video.srcObject !== stream) {
      video.srcObject = stream;
      video.play().catch(() => undefined);
    }
  }, [stage, cameraReady]);

  const stopCameraStream = useCallback(() => {
    if (detectTimerRef.current !== null) {
      window.clearInterval(detectTimerRef.current);
      detectTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    return () => stopCameraStream();
  }, [stopCameraStream]);

  const processAndAnalyzeSource = useCallback(
    async (rawDataUrl: string, detectedQuad?: Quad) => {
      stopCameraStream();
      setAnalyzeError(null);
      setStage('analyzing');
      try {
        const quad = detectedQuad || (await detectQuadFromImage(rawDataUrl)).quad || DEFAULT_QUAD;
        const rendered = await renderPerspectiveScan({
          sourceUrl: rawDataUrl,
          quad,
          look: 'auto',
          rotation: 0,
          maxEdge: 2100,
        });
        await decodeAndPreloadImage(rendered.dataUrl);

        const { base64 } = await toJpegDataUrl(rendered.dataUrl, 1800);
        const data = await postAiJson<{
          result?: {
            blocks?: OcrBlock[];
            ocrText?: string;
            summary?: string;
            title?: string;
            keyFields?: ScannedDocument['keyFields'];
            actionItems?: string[];
          };
        }>('ocr-layout', {
          imageBase64: base64,
          mimeType: 'image/jpeg',
          existingCategories,
          galleryContext,
        });

        const result = data.result ?? {};
        const ocrBlocks: OcrBlock[] = Array.isArray(result.blocks) ? result.blocks : [];
        const ocrFallback = typeof result.ocrText === 'string' ? result.ocrText : '';

        const quality = assessPageReadability(
          {
            id: 'candidate',
            rawDataUrl,
            processedDataUrl: rendered.dataUrl,
            quad,
            look: 'auto',
            hd: true,
            rotation: 0,
            width: rendered.width,
            height: rendered.height,
            ocrBlocks,
            ocrSource:
              ocrBlocks.length > 0 || ocrFallback.trim().length > 0 ? 'ai' : undefined,
          },
          ocrFallback
        );

        setCandidate({
          rawDataUrl,
          processedDataUrl: rendered.dataUrl,
          quad,
          width: rendered.width,
          height: rendered.height,
          ocrBlocks,
          summary: typeof result.summary === 'string' ? result.summary : undefined,
          title: typeof result.title === 'string' ? result.title : undefined,
          keyFields: Array.isArray(result.keyFields) ? result.keyFields : undefined,
          actionItems: Array.isArray(result.actionItems) ? result.actionItems : undefined,
          quality,
        });
        setStage('review');
      } catch (err) {
        setAnalyzeError(err instanceof Error ? err.message : 'Erreur d’analyse.');
        setStage('idle');
      }
    },
    [existingCategories, galleryContext, stopCameraStream]
  );

  const startCameraPreview = async () => {
    stopCameraStream();
    setCameraError(null);
    setAnalyzeError(null);
    setCameraReady(false);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Caméra indisponible sur cet appareil. Importez une photo nette.');
      setStage('camera');
      return;
    }
    setStage('camera');
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      }
      streamRef.current = stream;
      const vid = videoRef.current;
      if (vid) {
        vid.srcObject = stream;
        await new Promise<void>((resolve) => {
          if (vid.readyState >= 1 && vid.videoWidth > 0) {
            resolve();
            return;
          }
          const done = () => {
            vid.removeEventListener('loadedmetadata', done);
            vid.removeEventListener('canplay', done);
            resolve();
          };
          vid.addEventListener('loadedmetadata', done);
          vid.addEventListener('canplay', done);
          window.setTimeout(done, 2500);
        });
        await vid.play().catch(() => undefined);
      }
      setCameraReady(true);

      const canvas = document.createElement('canvas');
      detectTimerRef.current = window.setInterval(() => {
        const curVid = videoRef.current;
        if (!curVid || curVid.videoWidth < 64 || curVid.videoHeight < 64) return;
        const w = 220;
        const h = Math.max(100, Math.round((curVid.videoHeight / curVid.videoWidth) * w));
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(curVid, 0, 0, w, h);
        const imgData = ctx.getImageData(0, 0, w, h);
        const res = detectDocumentQuad(imgData.data, w, h);
        const smoothed = lerpQuad(liveQuadRef.current, res.quad, 0.32);
        liveQuadRef.current = smoothed;
        setLiveQuad(smoothed);
      }, 170);
    } catch {
      stopCameraStream();
      setCameraError('Accès caméra refusé ou indisponible. Vous pouvez importer une photo.');
    }
  };

  const handleCaptureFrame = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    const ImageCaptureCtor = (
      window as unknown as {
        ImageCapture?: new (track: MediaStreamTrack) => { takePhoto: () => Promise<Blob> };
      }
    ).ImageCapture;

    if (track && ImageCaptureCtor) {
      try {
        const ic = new ImageCaptureCtor(track);
        const blob = await ic.takePhoto();
        if (blob && blob.size > 1024) {
          const dataUrl = await decodeImageFileToDataUrl(
            new File([blob], 'retake.jpg', { type: blob.type || 'image/jpeg' }),
            3200
          );
          await processAndAnalyzeSource(dataUrl, liveQuadRef.current);
          return;
        }
      } catch {
        // Fall through smoothly to canvas video frame capture
      }
    }

    const vid = videoRef.current;
    if (!vid || vid.videoWidth < 64) return;
    const canvas = document.createElement('canvas');
    canvas.width = vid.videoWidth;
    canvas.height = vid.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.96);
    await processAndAnalyzeSource(dataUrl, liveQuadRef.current);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const dataUrl = await decodeImageFileToDataUrl(file, 3200);
      await processAndAnalyzeSource(dataUrl);
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Fichier image illisible.');
      setStage('idle');
    }
  };

  const handleConfirmReplacement = () => {
    if (!candidate) return;
    if (isAppendMode && onAppendPage) {
      onAppendPage(request.docId, candidate);
      setStage('idle');
      setCandidate(null);
      return;
    }
    onApplyReplacement(request.docId, request.pageIndex, candidate);
    onMarkResolved?.();
    setStage('idle');
    setCandidate(null);
  };

  if (request.resolved) {
    const addedCount = request.addedCount ?? 0;
    return (
      <div className="rounded-xl bg-white/95 dark:bg-[#19191E] border border-[#10B981]/35 px-3 py-2.5 flex items-center gap-2.5 text-xs text-[#141413] dark:text-[#F5F4F0]">
        <CheckCircle2 className="w-4 h-4 text-[#10B981] shrink-0" />
        <div className="min-w-0">
          <p className="font-semibold truncate">
            {isAppendMode
              ? addedCount > 1
                ? `${addedCount} pages ajoutées à « ${request.docTitle} »`
                : `Nouvelle page ajoutée à « ${request.docTitle} »`
              : request.totalPages > 1
              ? `Page ${request.pageNumber} remplacée et réanalysée`
              : `Document « ${request.docTitle} » remplacé et réanalysé`}
          </p>
          <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
            {isAppendMode ? 'Document mis à jour et enregistré' : 'Nouvelle capture validée et enregistrée'}
          </p>
        </div>
      </div>
    );
  }

  const nextPageNumber = request.pageNumber + (request.addedCount ?? 0);
  const targetTitle = isAppendMode
    ? `Ajouter la page ${nextPageNumber} · ${request.docTitle}`
    : request.totalPages > 1
    ? `Page ${request.pageNumber}/${request.totalPages} à refaire`
    : `Document à refaire · ${request.docTitle}`;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
      className={`rounded-2xl bg-white dark:bg-[#18181D] border p-3 space-y-2.5 shadow-sm text-xs ${
        isAppendMode
          ? 'border-[#D94126]/35 dark:border-[#D94126]/40'
          : 'border-[#F59E0B]/40 dark:border-[#F59E0B]/35'
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT_ATTR}
        capture="environment"
        className="hidden"
        onChange={handleFileChange}
      />

      <div className="flex items-start gap-2">
        <span
          className={`w-7 h-7 rounded-xl flex items-center justify-center shrink-0 ${
            isAppendMode
              ? 'bg-[#FCEBE7] dark:bg-[#3A1E1A] text-[#D94126]'
              : 'bg-[#FEF3C7] dark:bg-[#3A280A] text-[#D97706]'
          }`}
        >
          {isAppendMode ? <Plus className="w-4 h-4" /> : <AlertTriangle className="w-3.5 h-3.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
            {targetTitle}
          </p>
          <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] leading-snug">
            {isAppendMode && (request.addedCount ?? 0) > 0
              ? `${request.addedCount} page${(request.addedCount ?? 0) > 1 ? 's' : ''} déjà ajoutée${(request.addedCount ?? 0) > 1 ? 's' : ''} — capturez la suite ou terminez.`
              : request.reason}
          </p>
        </div>
      </div>

      {analyzeError && (
        <div className="rounded-xl bg-[#FEF2F2] dark:bg-[#2B1718] px-2.5 py-2 text-[11px] text-[#B91C1C] dark:text-[#FCA5A5]">
          {analyzeError}
        </div>
      )}

      {stage === 'idle' && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => void startCameraPreview()}
            className="flex-1 min-w-[140px] h-10 px-3 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white font-semibold inline-flex items-center justify-center gap-2 transition cursor-pointer"
          >
            <Camera className="w-3.5 h-3.5" />
            <span>
              {isAppendMode
                ? (request.addedCount ?? 0) > 0
                  ? 'Ajouter une autre page'
                  : 'Prendre la photo'
                : 'Aperçu caméra'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-10 px-3 rounded-xl border border-[#E5E2DB] dark:border-[#2F2F38] bg-[#F5F4F0] dark:bg-[#232329] hover:border-[#D94126] text-[#141413] dark:text-[#F5F4F0] font-medium inline-flex items-center justify-center gap-1.5 transition cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Importer</span>
          </button>
          {isAppendMode && (request.addedCount ?? 0) > 0 && onMarkResolved && (
            <button
              type="button"
              onClick={onMarkResolved}
              className="h-10 px-3 rounded-xl bg-[#10B981] hover:bg-[#059669] text-white font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>Terminer</span>
            </button>
          )}
        </div>
      )}

      {stage === 'camera' && (
        <div className="space-y-2">
          <div className="relative w-full min-h-[190px] flex items-center justify-center rounded-xl overflow-hidden bg-black border border-black/20">
            {cameraError ? (
              <div className="w-full h-full flex flex-col items-center justify-center gap-2.5 p-4 text-center text-white/85">
                <Camera className="w-6 h-6 text-[#F59E0B]" />
                <p className="text-[11px] leading-relaxed">{cameraError}</p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-9 px-3.5 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Choisir une photo</span>
                </button>
              </div>
            ) : (
              <div className="relative inline-flex items-center justify-center max-w-full max-h-72">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className={`block w-auto h-auto max-w-full max-h-72 object-contain transition-opacity ${
                    cameraReady ? 'opacity-100' : 'opacity-0'
                  }`}
                />
                {!cameraReady && (
                  <div className="absolute inset-0 flex items-center justify-center gap-2 text-white/80">
                    <Loader2 className="w-4 h-4 animate-spin text-[#D94126]" />
                    <span className="text-[11px]">Activation de la caméra…</span>
                  </div>
                )}
                {cameraReady && (
                  <>
                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={liveQuad
                          .map((p) => `${(p.x * 100).toFixed(1)},${(p.y * 100).toFixed(1)}`)
                          .join(' ')}
                        fill="rgba(217, 65, 38, 0.10)"
                        stroke="#FF6B4A"
                        strokeWidth="1.2"
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                    <span className="absolute top-2 left-2 rounded-lg bg-black/65 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
                      {isAppendMode
                        ? `Cadrez la page ${nextPageNumber}`
                        : `Cadrez bien ${request.totalPages > 1 ? `la page ${request.pageNumber}` : 'le document'}`}
                    </span>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!cameraError && (
              <button
                type="button"
                disabled={!cameraReady}
                onClick={() => void handleCaptureFrame()}
                className="flex-1 h-10 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white font-semibold inline-flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Capturer et analyser</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="h-10 px-3 rounded-xl border border-[#E5E2DB] dark:border-[#2F2F38] text-[#141413] dark:text-[#F5F4F0] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Photo</span>
            </button>
            <button
              type="button"
              onClick={() => {
                stopCameraStream();
                setStage('idle');
              }}
              aria-label="Fermer l’aperçu caméra"
              className="h-10 w-10 rounded-xl border border-[#E5E2DB] dark:border-[#2F2F38] text-[#78716C] hover:text-[#141413] dark:hover:text-white flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {stage === 'analyzing' && (
        <div className="h-28 rounded-xl bg-[#F5F4F0] dark:bg-[#232329] flex flex-col items-center justify-center gap-2 text-[#57534E] dark:text-[#D4D4D8]">
          <Loader2 className="w-5 h-5 animate-spin text-[#D94126]" />
          <p className="font-medium">Redressement et vérification de la lisibilité…</p>
        </div>
      )}

      {stage === 'review' && candidate && (
        <div className="space-y-2.5">
          <div className="flex items-start gap-3 rounded-xl bg-[#F5F4F0] dark:bg-[#232329] p-2.5">
            <img
              src={candidate.processedDataUrl}
              alt="Nouvel aperçu"
              className="w-16 h-20 object-cover rounded-lg border border-black/10 shrink-0 bg-white"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-1.5">
                {candidate.quality.status === 'good' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
                )}
                <span className="font-semibold text-[#141413] dark:text-[#F5F4F0]">
                  {candidate.quality.status === 'good'
                    ? 'Capture nette et lisible'
                    : 'Lisibilité encore fragile'}
                </span>
              </div>
              <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA]">
                Score {candidate.quality.score}/100 · {candidate.quality.wordCount} mot
                {candidate.quality.wordCount > 1 ? 's' : ''} détecté
                {candidate.quality.wordCount > 1 ? 's' : ''}
              </p>
              {candidate.quality.issues[0] && (
                <p className="text-[11px] text-[#D97706] leading-snug">
                  {candidate.quality.issues[0]}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleConfirmReplacement}
              className={`flex-1 h-10 px-3 rounded-xl font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                candidate.quality.status === 'good'
                  ? 'bg-[#10B981] hover:bg-[#059669] text-white'
                  : 'border border-[#E5E2DB] dark:border-[#2F2F38] bg-[#F5F4F0] dark:bg-[#232329] text-[#141413] dark:text-[#F5F4F0]'
              }`}
            >
              <Check className="w-3.5 h-3.5" />
              <span>
                {isAppendMode
                  ? `Ajouter page ${nextPageNumber}`
                  : candidate.quality.status === 'good'
                  ? 'Valider et remplacer'
                  : 'Remplacer quand même'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void startCameraPreview()}
              className="h-10 px-3 rounded-xl border border-[#E5E2DB] dark:border-[#2F2F38] text-[#141413] dark:text-[#F5F4F0] hover:border-[#D94126] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Reprendre</span>
            </button>
          </div>
        </div>
      )}
    </motion.div>
  );
};

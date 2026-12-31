import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { AlertCircle, Check, Crop, Maximize2, Paintbrush, ScanText, Sparkles, Wand2 } from 'lucide-react';
import type { OcrBlock, Quad } from '../types';
import { decodeAndPreloadImage } from '../utils/imageProcessor';
import { GeminiSparkle } from './BrandIcons';

interface ScanRevealSequenceProps {
  rawPreviewUrl: string;
  processedPreviewUrl: string | null;
  quad: Quad;
  ocrStatus?: 'idle' | 'running' | 'done' | 'empty' | 'error';
  ocrBlocks?: OcrBlock[];
  onAnimationComplete: () => void;
}

/**
 * Choreographed 10-beat optical film sequence (0..9):
 * 0: Fade to pure obsidian black
 * 1: Cellular progressive assembly of the raw captured image (8x10 mosaic wave)
 * 2: Crop rectangle overlay glides in & corners lock precisely onto detected quad
 * 3: Outer desk / background smoothly fades away, isolating the cut-out sheet
 * 4: Isolated sheet animates 3D face-on & straightens cleanly to center
 * 5: Neon final document border ignites & traces behind the sheet perimeter
 * 6: Progressive pure-white paper color fill sweeps across the document
 * 7: Split clarity enhancement sweep visibly transforms soft photo -> crisp HD scan
 * 8: Highly visual line-by-line OCR text scan theater synced with live background OCR
 * 9: Gentle centered zoom-in & seamless handoff into the editor chrome
 */
const BEAT_LABELS: Record<number, { label: string; icon: React.ComponentType<{ className?: string }> }> = {
  0: { label: 'Préparation…', icon: Sparkles },
  1: { label: 'Capture de l’image brute…', icon: Sparkles },
  2: { label: 'Positionnement du recadrage…', icon: Crop },
  3: { label: 'Isolation du document…', icon: Crop },
  4: { label: 'Remise de face…', icon: Maximize2 },
  5: { label: 'Verrouillage des bordures…', icon: Sparkles },
  6: { label: 'Unification du papier blanc…', icon: Paintbrush },
  7: { label: 'Amélioration de la netteté HD…', icon: Wand2 },
  8: { label: 'Analyse optique du texte…', icon: ScanText },
  9: { label: 'Document prêt', icon: Check },
};

const COLS = 8;
const ROWS = 10;

// Start rectangle for Beat 2 before gliding onto the detected quad corners
const WIDE_START_QUAD: Quad = [
  { x: 0.02, y: 0.02 },
  { x: 0.98, y: 0.02 },
  { x: 0.98, y: 0.98 },
  { x: 0.02, y: 0.98 },
];

function quadToCssPolygon(quad: Quad): string {
  return `polygon(${quad
    .map((p) => `${(p.x * 100).toFixed(2)}% ${(p.y * 100).toFixed(2)}%`)
    .join(', ')})`;
}

const FULL_RECT_POLYGON = 'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)';

function quadToSvgPoints(quad: Quad): string {
  return quad.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
}

function buildCornerBracketPath(quad: Quad, index: number, len = 10): string {
  const cur = quad[index];
  const prev = quad[(index + 3) % 4];
  const next = quad[(index + 1) % 4];
  const stepAlong = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const dx = (to.x - from.x) * 100;
    const dy = (to.y - from.y) * 100;
    const dist = Math.hypot(dx, dy) || 1;
    const k = Math.min(len, dist * 0.3) / dist;
    return { x: from.x * 100 + dx * k, y: from.y * 100 + dy * k };
  };
  const a = stepAlong(cur, prev);
  const b = stepAlong(cur, next);
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} L ${(cur.x * 100).toFixed(2)} ${(cur.y * 100).toFixed(2)} L ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
}

// Compute subtle organic 3D tilt angle of the raw quad so Beat 4 physically un-tilts face-on
function estimateQuadVisualTilt(quad: Quad): { rotZ: number; rotX: number; rotY: number } {
  const topSlope = Math.atan2(quad[1].y - quad[0].y, Math.max(0.05, quad[1].x - quad[0].x));
  const botSlope = Math.atan2(quad[2].y - quad[3].y, Math.max(0.05, quad[2].x - quad[3].x));
  const meanDeg = (((topSlope + botSlope) * 0.5) * 180) / Math.PI;
  const topW = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
  const botW = Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y);
  const leftH = Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y);
  const rightH = Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y);

  const clampedZ = Math.max(-10, Math.min(10, meanDeg));
  const tiltX = Math.max(-12, Math.min(12, ((botW - topW) / Math.max(0.2, botW + topW)) * 45));
  const tiltY = Math.max(-12, Math.min(12, ((leftH - rightH) / Math.max(0.2, leftH + rightH)) * 45));

  // Always give a refined subtle lift even if the photo was nearly flat so Beat 4 feels tactile
  return {
    rotZ: Math.abs(clampedZ) < 0.8 ? 1.8 : clampedZ,
    rotX: Math.abs(tiltX) < 1.5 ? 6 : tiltX,
    rotY: Math.abs(tiltY) < 1.5 ? -3.5 : tiltY,
  };
}

// Placeholder shimmering line bars while live Gemini OCR is running during Beat 8
const OCR_SKELETON_LINES = [
  { y: 12, x: 12, w: 66, h: 2.8 },
  { y: 17.5, x: 12, w: 48, h: 1.8 },
  { y: 24, x: 12, w: 76, h: 2.2 },
  { y: 28, x: 12, w: 68, h: 1.7 },
  { y: 31.5, x: 12, w: 54, h: 1.7 },
  { y: 39, x: 12, w: 76, h: 2.0 },
  { y: 44, x: 12, w: 42, h: 1.8 },
  { y: 49, x: 12, w: 72, h: 1.8 },
  { y: 56, x: 12, w: 60, h: 1.9 },
  { y: 61, x: 12, w: 46, h: 1.7 },
  { y: 67, x: 12, w: 74, h: 1.8 },
  { y: 74, x: 12, w: 58, h: 1.8 },
  { y: 81, x: 12, w: 68, h: 1.8 },
];

export const ScanRevealSequence: React.FC<ScanRevealSequenceProps> = ({
  rawPreviewUrl,
  processedPreviewUrl,
  quad,
  ocrStatus = 'idle',
  ocrBlocks = [],
  onAnimationComplete,
}) => {
  const [beat, setBeat] = useState<number>(0);
  const [rawAspect, setRawAspect] = useState<number>(3 / 4);
  const [rawReady, setRawReady] = useState<boolean>(false);
  const [processedAspect, setProcessedAspect] = useState<number>(3 / 4);
  const [processedReady, setProcessedReady] = useState<boolean>(false);
  const [ocrWaitTimedOut, setOcrWaitTimedOut] = useState<boolean>(false);
  const [minBeat4Ready, setMinBeat4Ready] = useState<boolean>(false);
  const completedRef = useRef(false);

  const visibleBlocks = useMemo(
    () => ocrBlocks.filter((b) => Array.isArray(b.box) && b.box.length === 4).slice(0, 120),
    [ocrBlocks]
  );

  // Precompute 8x10 mosaic cells with organic center-out radial wave delay
  const cells = useMemo(() => {
    const list: Array<{
      id: number;
      col: number;
      row: number;
      delay: number;
      bgPosX: string;
      bgPosY: string;
    }> = [];
    const cx = (COLS - 1) / 2;
    const cy = (ROWS - 1) / 2;
    const maxDist = Math.hypot(cx, cy) || 1;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const dist = Math.hypot(c - cx, r - cy) / maxDist;
        const jitter = ((r * 31 + c * 17) % 11) * 0.018;
        list.push({
          id: r * COLS + c,
          col: c,
          row: r,
          delay: dist * 0.72 + jitter,
          bgPosX: `${(c / Math.max(1, COLS - 1)) * 100}%`,
          bgPosY: `${(r / Math.max(1, ROWS - 1)) * 100}%`,
        });
      }
    }
    return list;
  }, []);

  const cardBoxRef = useRef<HTMLDivElement>(null);
  const [cardSize, setCardSize] = useState<{ w: number; h: number }>({ w: 320, h: 420 });

  useEffect(() => {
    const el = cardBoxRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.offsetWidth);
      const h = Math.round(el.offsetHeight);
      if (w > 0 && h > 0) {
        setCardSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rawAspect, processedAspect, beat]);

  const visualTilt = useMemo(() => estimateQuadVisualTilt(quad), [quad]);

  const finishSequence = () => {
    if (!completedRef.current) {
      completedRef.current = true;
      onAnimationComplete();
    }
  };

  // Pre-decode raw photo to lock exact aspect ratio AND guarantee Beat 1 paints on frame 1
  useEffect(() => {
    let cancelled = false;
    setRawReady(false);
    const safety = window.setTimeout(() => {
      if (!cancelled) setRawReady(true);
    }, 450);
    void decodeAndPreloadImage(rawPreviewUrl)
      .then((img) => {
        if (cancelled) return;
        window.clearTimeout(safety);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          setRawAspect(img.naturalWidth / img.naturalHeight);
          setProcessedAspect(img.naturalWidth / img.naturalHeight);
        }
        setRawReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          window.clearTimeout(safety);
          setRawReady(true);
        }
      });
    return () => {
      cancelled = true;
      window.clearTimeout(safety);
    };
  }, [rawPreviewUrl]);

  // Pre-decode straightened HD image before Beats 4-7 reveal it
  useEffect(() => {
    if (!processedPreviewUrl) {
      setProcessedReady(false);
      return;
    }
    let cancelled = false;
    void decodeAndPreloadImage(processedPreviewUrl)
      .then((img) => {
        if (cancelled) return;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          setProcessedAspect(img.naturalWidth / img.naturalHeight);
        }
        setProcessedReady(true);
      })
      .catch(() => {
        if (!cancelled) setProcessedReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [processedPreviewUrl]);

  // Beats 0 -> 1 -> 2 -> 3 -> 4 pacing timeline — waits until rawReady so user NEVER watches a black screen
  useEffect(() => {
    if (!rawReady) return;
    completedRef.current = false;
    setBeat(0);
    setMinBeat4Ready(false);
    setOcrWaitTimedOut(false);

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced) {
      setBeat(7);
      setMinBeat4Ready(true);
      return;
    }

    const timers = [
      window.setTimeout(() => setBeat(1), 110), // Beat 1: cellular reveal starts IMMEDIATELY once decoded
      window.setTimeout(() => setBeat(2), 1850), // Beat 2: crop rectangle + corner lock
      window.setTimeout(() => setBeat(3), 3350), // Beat 3: outer background fades away
      window.setTimeout(() => setMinBeat4Ready(true), 4300), // Gate for Beat 4 straightening
    ];
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [rawPreviewUrl, rawReady]);

  // Beat 3 -> 4: wait until both pacing gate AND pre-decoded straightened HD image are ready
  useEffect(() => {
    if (!minBeat4Ready || !processedReady || !processedPreviewUrl) return;
    if (beat >= 4) return;
    setBeat(4);
  }, [minBeat4Ready, processedReady, processedPreviewUrl, beat]);

  // Beats 4 -> 5 -> 6 -> 7 -> 8 smooth cinematic progression
  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced) {
      if (beat === 7 && processedReady) {
        const t = window.setTimeout(() => setBeat(9), 260);
        return () => window.clearTimeout(t);
      }
      if (beat === 9) {
        const t = window.setTimeout(finishSequence, 280);
        return () => window.clearTimeout(t);
      }
      return;
    }

    if (beat === 4) {
      const t = window.setTimeout(() => setBeat(5), 1320); // Beat 5: neon border trace
      return () => window.clearTimeout(t);
    }
    if (beat === 5) {
      const t = window.setTimeout(() => setBeat(6), 1160); // Beat 6: progressive white fill
      return () => window.clearTimeout(t);
    }
    if (beat === 6) {
      const t = window.setTimeout(() => setBeat(7), 1240); // Beat 7: HD clarity lens sweep
      return () => window.clearTimeout(t);
    }
    if (beat === 7) {
      const t = window.setTimeout(() => setBeat(8), 1520); // Beat 8: visual OCR text scan
      return () => window.clearTimeout(t);
    }
    if (beat === 8) {
      if (ocrStatus === 'done') {
        // Show the real emerald text-lock sweep cleanly before zooming into review
        const t = window.setTimeout(() => setBeat(9), 1350);
        return () => window.clearTimeout(t);
      }
      if (ocrStatus === 'idle' || ocrStatus === 'empty' || ocrStatus === 'error') {
        const t = window.setTimeout(() => setBeat(9), 1150);
        return () => window.clearTimeout(t);
      }
      // Cap live OCR wait so user is never trapped on slow networks
      const tCap = window.setTimeout(() => {
        setOcrWaitTimedOut(true);
        setBeat(9);
      }, 8500);
      return () => window.clearTimeout(tCap);
    }
    if (beat === 9) {
      const t = window.setTimeout(finishSequence, 920);
      return () => window.clearTimeout(t);
    }
  }, [beat, ocrStatus, processedReady]);

  const activeMeta = BEAT_LABELS[beat] ?? BEAT_LABELS[0];
  const ActiveIcon = activeMeta.icon;
  const isWaitingForRender = minBeat4Ready && !processedReady && beat === 3;
  const stageAspect = beat >= 4 ? processedAspect : rawAspect;
  const showStraightenedLayer = beat >= 4 && Boolean(processedPreviewUrl) && processedReady;
  const progressPct =
    beat === 0
      ? 6
      : beat === 1
      ? 16
      : beat === 2
      ? 28
      : beat === 3
      ? 38
      : beat === 4
      ? 50
      : beat === 5
      ? 62
      : beat === 6
      ? 74
      : beat === 7
      ? 84
      : beat === 8
      ? ocrStatus === 'done'
        ? 96
        : 91
      : 100;

  return (
    <motion.div
      key="scan-reveal-cinema"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center px-4 overflow-hidden"
      style={{ perspective: 1500 }}
    >
      {/* Beat 0 -> 9 Velvet Graphite Backdrop (never pitch-black stall) */}
      <motion.div
        aria-hidden="true"
        initial={{ opacity: 0.9 }}
        animate={{
          opacity: 1,
          backgroundColor: beat === 9 ? '#0C0C0E' : '#090A0D',
        }}
        transition={{ duration: beat === 9 ? 0.75 : 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="absolute inset-0"
      />

      {/* Subtle ambient Gemini-inspired living glow radiating behind document once neon border ignites (Beats 5-8) */}
      <motion.div
        aria-hidden="true"
        initial={{ opacity: 0.16, scale: 0.9 }}
        animate={{
          opacity: beat >= 5 && beat <= 8 ? 0.9 : beat === 9 ? 0.18 : 0.22,
          scale: beat === 8 ? 1.1 : 1,
        }}
        transition={{ duration: 0.85, ease: [0.22, 1, 0.36, 1] }}
        className="pointer-events-none absolute w-[440px] h-[560px] rounded-full blur-[92px]"
        style={{
          background:
            beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
              ? 'radial-gradient(circle, rgba(16,185,129,0.44) 0%, rgba(66,133,244,0.22) 45%, transparent 72%)'
              : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error')
              ? 'radial-gradient(circle, rgba(245,158,11,0.28) 0%, rgba(113,113,122,0.18) 48%, transparent 74%)'
              : 'radial-gradient(circle, rgba(66,133,244,0.36) 0%, rgba(155,114,203,0.34) 38%, rgba(217,65,38,0.22) 66%, transparent 78%)',
        }}
      />

      {/* Centered Document Stage — visible from frame 1, Beat 9 gently zooms right into the exact Review slot */}
      <motion.div
        initial={{ opacity: 1, scale: 0.95 }}
        animate={
          beat === 0
            ? { opacity: 1, scale: 0.95, rotateX: visualTilt.rotX, rotateY: visualTilt.rotY, rotateZ: visualTilt.rotZ }
            : beat < 4
            ? {
                opacity: 1,
                scale: beat === 3 ? 0.985 : 0.955,
                rotateX: visualTilt.rotX,
                rotateY: visualTilt.rotY,
                rotateZ: visualTilt.rotZ,
              }
            : beat === 9
            ? {
                opacity: 1,
                scale: 1.03,
                rotateX: 0,
                rotateY: 0,
                rotateZ: 0,
              }
            : {
                opacity: 1,
                scale: 1,
                rotateX: 0,
                rotateY: 0,
                rotateZ: 0,
              }
        }
        transition={
          beat === 4
            ? { type: 'spring', stiffness: 76, damping: 18, mass: 1.15 }
            : { duration: 0.82, ease: [0.22, 1, 0.36, 1] }
        }
        className="relative z-10 w-full max-w-[392px] max-h-[calc(100vh-14.5rem)] flex items-center justify-center"
        style={{ willChange: 'transform, opacity' }}
      >
        <div
          ref={cardBoxRef}
          style={{
            aspectRatio: String(stageAspect),
            width: `min(100%, calc((100vh - 14.5rem) * ${stageAspect}))`,
            transition: 'aspect-ratio 950ms cubic-bezier(0.22, 1, 0.36, 1), width 950ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className="relative max-w-full max-h-[calc(100vh-14.5rem)] rounded-2xl"
        >
          {/* Beat 5+: Multi-Layer NEON Final Border Ignition concentric with rounded-2xl corners */}
          {(() => {
            const pad = 3;
            const svgW = Math.max(40, cardSize.w + pad * 2);
            const svgH = Math.max(40, cardSize.h + pad * 2);
            const strokeW = 2.6;
            const insetStroke = strokeW / 2;
            const cornerR = 16 + pad - insetStroke;
            return (
              <motion.div
                aria-hidden="true"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: beat >= 5 && beat <= 8 ? 1 : beat === 9 ? 0 : 0,
                }}
                transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
                className="pointer-events-none absolute -inset-[3px] rounded-[19px]"
              >
                {/* Outer soft Gemini neon bloom */}
                <div
                  className="absolute -inset-2 rounded-[27px] blur-xl opacity-75"
                  style={{
                    background:
                      beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
                        ? 'linear-gradient(135deg, rgba(16,185,129,0.75), rgba(66,133,244,0.55), rgba(52,211,153,0.65))'
                        : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error')
                        ? 'linear-gradient(135deg, rgba(245,158,11,0.62), rgba(148,163,184,0.45), rgba(217,119,6,0.55))'
                        : 'linear-gradient(135deg, rgba(66,133,244,0.82), rgba(155,114,203,0.78), rgba(217,65,38,0.68))',
                  }}
                />
                {/* Pixel-accurate concentric SVG neon trace */}
                <svg
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  className="absolute inset-0 w-full h-full overflow-visible"
                >
                  <defs>
                    <linearGradient id="neon-border-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop
                        offset="0%"
                        stopColor={
                          beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
                            ? '#10B981'
                            : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error')
                            ? '#F59E0B'
                            : '#4285F4'
                        }
                      />
                      <stop
                        offset="48%"
                        stopColor={
                          beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
                            ? '#FFFFFF'
                            : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error')
                            ? '#FDE68A'
                            : '#9B72CB'
                        }
                      />
                      <stop
                        offset="100%"
                        stopColor={
                          beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
                            ? '#34D399'
                            : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error')
                            ? '#D97706'
                            : '#D94126'
                        }
                      />
                    </linearGradient>
                  </defs>
                  <motion.rect
                    x={insetStroke}
                    y={insetStroke}
                    width={svgW - strokeW}
                    height={svgH - strokeW}
                    rx={cornerR}
                    ry={cornerR}
                    fill="none"
                    stroke="url(#neon-border-grad)"
                    strokeWidth={strokeW}
                    initial={{ pathLength: 0, opacity: 0 }}
                    animate={{
                      pathLength: beat >= 5 ? 1 : 0,
                      opacity: beat >= 5 && beat <= 8 ? 1 : 0,
                    }}
                    transition={{ duration: 0.96, ease: [0.22, 1, 0.36, 1] }}
                    style={{
                      filter: 'drop-shadow(0 0 8px rgba(66,133,244,0.85)) drop-shadow(0 0 18px rgba(155,114,203,0.58))',
                    }}
                  />
                </svg>
              </motion.div>
            );
          })()}

          {/* Studio shadow card container holding the raw cells, cutout mask, fill, HD clarity & OCR layers */}
          <motion.div
            animate={{
              boxShadow:
                beat >= 9
                  ? '0 24px 64px rgba(0,0,0,0.58)'
                  : beat >= 5
                  ? '0 28px 80px rgba(0,0,0,0.85)'
                  : '0 20px 60px rgba(0,0,0,0.72)',
            }}
            transition={{ duration: 0.7 }}
            className="relative w-full h-full rounded-2xl overflow-hidden"
          >
            {/* Inner clipped raw-image layer: Beats 1..3 hold exact quad, Beat 4 morphs & dissolves cleanly onto solid straightened paper */}
            <motion.div
              animate={{
                clipPath:
                  beat === 3
                    ? quadToCssPolygon(quad)
                    : beat >= 4
                    ? FULL_RECT_POLYGON
                    : FULL_RECT_POLYGON,
                opacity: beat >= 4 ? 0 : 1,
              }}
              transition={{
                clipPath: { duration: 0.92, ease: [0.22, 1, 0.36, 1] },
                opacity: { duration: 0.48, ease: [0.22, 1, 0.36, 1] },
              }}
              className="absolute inset-0 z-10 pointer-events-none"
              style={{ willChange: 'clip-path, opacity' }}
            >
              {/* Single decoded raw photo painted immediately on frame 1 (zero 80× duplicate base64 decoding!) */}
              <motion.img
                src={rawPreviewUrl}
                alt="Document brut capturé"
                initial={{ opacity: 1 }}
                animate={{
                  opacity: rawReady ? 1 : 0.35,
                  filter: beat === 2 ? 'brightness(0.86) contrast(1.02)' : 'brightness(0.95) contrast(1.04)',
                }}
                transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
                className="absolute inset-0 w-full h-full object-fill select-none bg-[#17191E]"
                draggable={false}
              />

              {/* Beat 0..1: Lightweight pure-CSS shutter mosaic wave opening smoothly over the single decoded photo */}
              {beat <= 1 && (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 grid pointer-events-none"
                  style={{
                    gridTemplateColumns: `repeat(${COLS}, 1fr)`,
                    gridTemplateRows: `repeat(${ROWS}, 1fr)`,
                  }}
                >
                  {cells.map((cell) => (
                    <motion.div
                      key={cell.id}
                      initial={{ opacity: 0.94, scale: 1.02 }}
                      animate={
                        beat >= 1
                          ? { opacity: 0, scale: 0.32 }
                          : { opacity: 0.92, scale: 1.02 }
                      }
                      transition={{
                        duration: 0.44,
                        delay: beat >= 1 ? cell.delay : 0,
                        ease: [0.22, 1, 0.36, 1],
                      }}
                      className="w-full h-full bg-[#111318]"
                      style={{
                        boxShadow: 'inset 0 0 0 0.5px rgba(255,255,255,0.12)',
                      }}
                    />
                  ))}
                </div>
              )}
            </motion.div>

            {/* Beat 2 & Beat 3: Crop rectangle overlay glides in & corners lock precisely onto detected quad */}
            <AnimatePresence>
              {(beat === 2 || beat === 3) && (
                <motion.svg
                  key="crop-overlay-svg"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute inset-0 z-20 w-full h-full pointer-events-none"
                >
                  <defs>
                    <mask id="cinema-crop-mask">
                      <rect width="100" height="100" fill="white" />
                      <motion.polygon
                        initial={{ points: quadToSvgPoints(WIDE_START_QUAD) }}
                        animate={{ points: quadToSvgPoints(quad) }}
                        transition={{ duration: 0.92, ease: [0.22, 1, 0.36, 1] }}
                        fill="black"
                      />
                    </mask>
                  </defs>

                  {/* Outer region dims gently on Beat 2, then vanishes cleanly to pure obsidian on Beat 3 */}
                  <motion.rect
                    width="100"
                    height="100"
                    mask="url(#cinema-crop-mask)"
                    initial={{ fill: 'rgba(3,3,5,0)' }}
                    animate={{
                      fill: beat === 3 ? 'rgba(3,3,5,1)' : 'rgba(3,3,5,0.52)',
                    }}
                    transition={{ duration: beat === 3 ? 0.68 : 0.55, ease: [0.22, 1, 0.36, 1] }}
                  />

                  {/* Moving crop polygon perimeter */}
                  <motion.polygon
                    initial={{ points: quadToSvgPoints(WIDE_START_QUAD) }}
                    animate={{ points: quadToSvgPoints(quad) }}
                    transition={{ duration: 0.92, ease: [0.22, 1, 0.36, 1] }}
                    fill={beat === 3 ? 'rgba(16,185,129,0.03)' : 'rgba(255,255,255,0.04)'}
                    stroke={beat === 3 ? '#10B981' : '#FFFFFF'}
                    strokeWidth={beat === 3 ? '1.3' : '0.9'}
                    vectorEffect="non-scaling-stroke"
                  />

                  {/* 4 precision L-brackets gliding into exact quad lock */}
                  {[0, 1, 2, 3].map((idx) => (
                    <motion.path
                      key={idx}
                      initial={{ d: buildCornerBracketPath(WIDE_START_QUAD, idx, 9), opacity: 0.45 }}
                      animate={{
                        d: buildCornerBracketPath(quad, idx, 9.5),
                        opacity: 1,
                        stroke: beat === 3 ? '#10B981' : '#FFFFFF',
                      }}
                      transition={{
                        duration: 0.92,
                        delay: idx * 0.045,
                        ease: [0.22, 1, 0.36, 1],
                      }}
                      fill="none"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </motion.svg>
              )}
            </AnimatePresence>

            {/* Distortion-free HTML corner anchor dots gliding onto exact detected quad corners */}
            <AnimatePresence>
              {(beat === 2 || beat === 3) && (
                <div
                  key="crop-corner-dots"
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-20"
                >
                  {[0, 1, 2, 3].map((idx) => (
                    <motion.div
                      key={`anchor-${idx}`}
                      initial={{
                        left: `${WIDE_START_QUAD[idx].x * 100}%`,
                        top: `${WIDE_START_QUAD[idx].y * 100}%`,
                        scale: 0.45,
                        opacity: 0.4,
                      }}
                      animate={{
                        left: `${quad[idx].x * 100}%`,
                        top: `${quad[idx].y * 100}%`,
                        scale: beat === 3 ? [1, 1.32, 1] : 1,
                        opacity: 1,
                      }}
                      exit={{ opacity: 0, scale: 0.6 }}
                      transition={{
                        left: { duration: 0.92, delay: idx * 0.045, ease: [0.22, 1, 0.36, 1] },
                        top: { duration: 0.92, delay: idx * 0.045, ease: [0.22, 1, 0.36, 1] },
                        scale: { duration: 0.48 },
                        opacity: { duration: 0.3 },
                      }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 flex items-center justify-center"
                    >
                      <span
                        className="absolute w-5 h-5 rounded-full blur-[4px] transition-colors duration-300"
                        style={{
                          backgroundColor: beat === 3 ? 'rgba(16,185,129,0.55)' : 'rgba(217,65,38,0.45)',
                        }}
                      />
                      <span
                        className="relative block w-3 h-3 rounded-full border-2 border-white shadow-md transition-colors duration-300"
                        style={{
                          backgroundColor: beat === 3 ? '#10B981' : '#D94126',
                        }}
                      />
                    </motion.div>
                  ))}
                </div>
              )}
            </AnimatePresence>

            {/* Beat 4+: Straightened HD layer sits solidly opaque underneath the dissolving raw layer */}
            {showStraightenedLayer && (
              <>
                {/* Soft-focus dimmed pre-enhancement copy shown underneath until Beat 7 clarity sweep finishes */}
                <motion.img
                  src={processedPreviewUrl!}
                  alt=""
                  aria-hidden="true"
                  initial={{ opacity: 1 }}
                  animate={{
                    opacity: beat >= 4 && beat < 8 ? 1 : 0,
                  }}
                  transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute inset-0 z-0 w-full h-full object-contain select-none"
                  style={{
                    backgroundColor: beat >= 6 ? '#FFFFFF' : '#E7E5E0',
                    filter: 'blur(1.25px) brightness(0.90) contrast(0.84) saturate(0.82)',
                  }}
                  draggable={false}
                />

                {/* Beat 6: Progressive pure-white paper color fill sweeping upward across shadows */}
                <AnimatePresence>
                  {beat === 6 && (
                    <motion.div
                      key="paper-white-fill"
                      aria-hidden="true"
                      initial={{ clipPath: 'inset(100% 0% 0% 0%)', opacity: 0.95 }}
                      animate={{ clipPath: 'inset(0% 0% 0% 0%)', opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 1.08, ease: [0.22, 1, 0.36, 1] }}
                      className="absolute inset-0 z-20 pointer-events-none"
                      style={{ willChange: 'clip-path' }}
                    >
                      <img
                        src={processedPreviewUrl!}
                        alt=""
                        className="w-full h-full object-contain bg-white select-none"
                        style={{
                          filter: 'blur(0.7px) brightness(1.02) contrast(0.94)',
                        }}
                        draggable={false}
                      />
                      {/* Soft luminous white fill frontier line */}
                      <motion.div
                        initial={{ top: '100%' }}
                        animate={{ top: '0%' }}
                        transition={{ duration: 1.08, ease: [0.22, 1, 0.36, 1] }}
                        className="absolute inset-x-0 h-14 -translate-y-1/2"
                        style={{
                          background:
                            'linear-gradient(180deg, transparent 0%, rgba(255,255,255,0.78) 45%, rgba(56,189,248,0.22) 70%, transparent 100%)',
                        }}
                      />
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Beat 7+: Razor-sharp HD scan revealed left-to-right behind precision optical clarity lens */}
                <motion.div
                  initial={{ clipPath: 'inset(0% 100% 0% 0%)' }}
                  animate={{
                    clipPath: beat >= 7 ? 'inset(0% 0% 0% 0%)' : 'inset(0% 100% 0% 0%)',
                  }}
                  transition={{ duration: 1.28, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute inset-0 z-30 bg-white"
                  style={{ willChange: 'clip-path' }}
                >
                  <img
                    src={processedPreviewUrl!}
                    alt="Document scanné HD"
                    className="w-full h-full object-contain bg-white select-none"
                    draggable={false}
                  />
                </motion.div>

                {/* Beat 7: Luminous vertical HD enhancement divider bar + focus reticle */}
                <AnimatePresence>
                  {beat === 7 && (
                    <motion.div
                      key="hd-clarity-bar"
                      aria-hidden="true"
                      initial={{ left: '0%', opacity: 0.95 }}
                      animate={{ left: '100%', opacity: [0.95, 1, 1, 0] }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 1.28, ease: [0.22, 1, 0.36, 1] }}
                      className="pointer-events-none absolute inset-y-0 z-30 w-0"
                    >
                      <div className="absolute inset-y-0 -left-8 w-16 bg-gradient-to-r from-transparent via-sky-400/22 to-transparent" />
                      <div className="absolute inset-y-0 -left-[1px] w-[2px] bg-gradient-to-b from-sky-400 via-white to-emerald-400 shadow-[0_0_16px_rgba(56,189,248,0.95)]" />
                      <div className="absolute top-1/2 -left-4 -translate-y-1/2 w-8 h-8 rounded-full border border-white/90 bg-white/25 backdrop-blur-[1px] shadow-[0_0_16px_rgba(255,255,255,0.85)] flex items-center justify-center">
                        <span className="w-1.5 h-1.5 rounded-full bg-white" />
                      </div>
                      <span className="absolute top-3.5 -left-6 -translate-x-1/2 px-2 py-0.5 rounded-full bg-[#111110]/85 text-[9px] font-mono font-semibold text-white whitespace-nowrap shadow-md">
                        HD
                      </span>
                    </motion.div>
                  )}
                </AnimatePresence>
              </>
            )}

            {/* Beat 8: Expressive visual OCR text scanning theater */}
            <AnimatePresence>
              {beat === 8 && (
                <motion.div
                  key="ocr-theater"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.35 }}
                  className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
                >
                  {/* Optical reading ribbon ONLY while actively running or when real text was confirmed */}
                  {(ocrStatus === 'running' || (ocrStatus === 'done' && visibleBlocks.length > 0 && !ocrWaitTimedOut)) && (
                    <motion.div
                      aria-hidden="true"
                      initial={{ top: '-12%' }}
                      animate={{ top: '108%' }}
                      transition={{
                        duration: ocrStatus === 'done' ? 1.15 : 1.9,
                        repeat: ocrStatus === 'running' ? Infinity : 0,
                        repeatType: 'reverse',
                        ease: [0.45, 0, 0.55, 1],
                      }}
                      className="absolute inset-x-0 h-[18%]"
                      style={{
                        background:
                          ocrStatus === 'done'
                            ? 'linear-gradient(180deg, transparent 0%, rgba(16,185,129,0.12) 38%, rgba(16,185,129,0.24) 52%, rgba(56,189,248,0.12) 70%, transparent 100%)'
                            : 'linear-gradient(180deg, transparent 0%, rgba(56,189,248,0.10) 40%, rgba(148,163,184,0.18) 52%, rgba(56,189,248,0.10) 68%, transparent 100%)',
                      }}
                    >
                      <div
                        className={`absolute inset-x-0 top-1/2 -translate-y-1/2 h-[2px] opacity-90 ${
                          ocrStatus === 'done'
                            ? 'gemini-beam'
                            : 'bg-gradient-to-r from-transparent via-sky-300/80 to-transparent'
                        }`}
                      />
                    </motion.div>
                  )}

                  {/* Real detected OCR line highlights lock cleanly when OCR succeeded; neutral shimmer only while actively running */}
                  {ocrStatus === 'done' && visibleBlocks.length > 0 && !ocrWaitTimedOut
                    ? visibleBlocks.map((b, idx) => {
                        const [ymin, xmin, ymax, xmax] = b.box;
                        return (
                          <motion.div
                            key={idx}
                            style={{
                              top: `${Math.max(0, Math.min(98, ymin / 10))}%`,
                              left: `${Math.max(0, Math.min(98, xmin / 10))}%`,
                              width: `${Math.max(2, Math.min(100, (xmax - xmin) / 10))}%`,
                              height: `${Math.max(1.2, Math.min(100, (ymax - ymin) / 10))}%`,
                            }}
                            initial={{ opacity: 0, scaleX: 0 }}
                            animate={{
                              opacity: [0, 0.72, 0.24],
                              scaleX: 1,
                              backgroundColor: ['rgba(217,65,38,0.26)', 'rgba(16,185,129,0.24)', 'rgba(16,185,129,0.12)'],
                            }}
                            transition={{
                              duration: 0.62,
                              delay: Math.min(idx * 0.025, 0.72),
                              ease: [0.22, 1, 0.36, 1],
                            }}
                            className="absolute origin-left rounded-[2px] ring-1 ring-[#10B981]/50"
                          />
                        );
                      })
                    : ocrStatus === 'running' && !ocrWaitTimedOut
                    ? OCR_SKELETON_LINES.map((line, idx) => (
                        <motion.div
                          key={`sk-${idx}`}
                          style={{
                            top: `${line.y}%`,
                            left: `${line.x}%`,
                            width: `${line.w}%`,
                            height: `${line.h}%`,
                          }}
                          initial={{ opacity: 0, scaleX: 0 }}
                          animate={{ opacity: [0.1, 0.34, 0.1], scaleX: [0.68, 1, 0.88] }}
                          transition={{
                            duration: 1.5,
                            delay: idx * 0.08,
                            repeat: Infinity,
                            ease: 'easeInOut',
                          }}
                          className="absolute origin-left rounded-[3px] bg-gradient-to-r from-sky-400/20 via-slate-200/25 to-sky-400/15"
                        />
                      ))
                    : null}

                  {/* Left-margin optical index ticks ONLY when actively reading or real blocks were found */}
                  {(ocrStatus === 'running' || (ocrStatus === 'done' && visibleBlocks.length > 0)) && !ocrWaitTimedOut && (
                    <div className="absolute left-2 inset-y-6 flex flex-col justify-between opacity-55">
                      {Array.from({ length: 12 }).map((_, i) => (
                        <motion.span
                          key={i}
                          initial={{ scaleX: 0.4, opacity: 0.3 }}
                          animate={{ scaleX: [0.4, 1, 0.4], opacity: [0.3, 0.95, 0.3] }}
                          transition={{
                            duration: 1.1,
                            delay: i * 0.08,
                            repeat: ocrStatus === 'running' ? Infinity : 0,
                          }}
                          className={`block w-1.5 h-[1.5px] rounded-full ${
                            ocrStatus === 'done' ? 'bg-[#10B981]' : 'bg-sky-300/80'
                          }`}
                        />
                      ))}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        </div>
      </motion.div>

      {/* Bottom Floating Label & Progress Rail (visible immediately, fades smoothly out on Beat 9!) */}
      <motion.div
        animate={{
          opacity: beat === 9 ? 0 : 1,
          y: beat === 9 ? 10 : 0,
        }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="relative z-10 mt-6 w-full max-w-[270px] space-y-2.5 text-center"
      >
        <AnimatePresence mode="wait">
          <motion.div
            key={isWaitingForRender ? 'wait-render' : beat === 8 ? `8-${ocrStatus}-${ocrWaitTimedOut}` : beat}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="inline-flex items-center gap-2 text-xs font-medium text-white/92 tracking-tight"
          >
            {beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut ? (
              <Check className="w-3.5 h-3.5 text-[#10B981]" />
            ) : beat === 8 && (ocrStatus === 'empty' || ocrStatus === 'error') ? (
              <AlertCircle className="w-3.5 h-3.5 text-[#FBBF24]" />
            ) : beat === 1 || beat === 5 ? (
              <GeminiSparkle id="reveal-pill-sp" className="w-3.5 h-3.5 animate-sparkle-breathe" />
            ) : (
              <ActiveIcon className="w-3.5 h-3.5 text-[#93C5FD]" />
            )}
            <span>
              {isWaitingForRender
                ? 'Finalisation du rendu…'
                : beat === 8 && ocrStatus === 'done' && !ocrWaitTimedOut
                ? visibleBlocks.length > 0
                  ? `Texte détecté (${visibleBlocks.length} zones)`
                  : 'Texte extrait'
                : beat === 8 && ocrStatus === 'empty'
                ? 'Aucun texte détecté'
                : beat === 8 && ocrStatus === 'error'
                ? 'Texte non lu — réessayable'
                : beat === 8 && ocrWaitTimedOut
                ? 'Analyse toujours en cours…'
                : beat === 8 && ocrStatus === 'running'
                ? 'Lecture du texte…'
                : activeMeta.label}
            </span>
          </motion.div>
        </AnimatePresence>

        <div className="h-[4px] w-full rounded-full bg-white/15 overflow-hidden">
          <motion.div
            initial={{ width: '4%' }}
            animate={{ width: `${progressPct}%` }}
            transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
            className="h-full rounded-full gemini-progress-fill"
          />
        </div>

        <AnimatePresence>
          {beat === 8 && ocrStatus === 'running' && (
            <motion.button
              type="button"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ delay: 0.75 }}
              onClick={finishSequence}
              className="inline-flex items-center justify-center h-7 px-3 rounded-full bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white/80 hover:text-white transition cursor-pointer"
            >
              Passer
            </motion.button>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );
};

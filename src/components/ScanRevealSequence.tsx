import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Check, Crop, Maximize2, Sparkles, Wand2 } from 'lucide-react';
import type { Quad } from '../types';

interface ScanRevealSequenceProps {
  rawPreviewUrl: string;
  processedPreviewUrl: string | null;
  quad: Quad;
  onAnimationComplete: () => void;
}

const STEPS = [
  { id: 0, label: 'Cadrage', icon: Crop },
  { id: 1, label: 'Redressement', icon: Maximize2 },
  { id: 2, label: 'Bords blancs', icon: Wand2 },
  { id: 3, label: 'Qualité HD', icon: Sparkles },
];

function quadToPointsAttr(quad: Quad): string {
  return quad.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
}

export const ScanRevealSequence: React.FC<ScanRevealSequenceProps> = ({
  rawPreviewUrl,
  processedPreviewUrl,
  quad,
  onAnimationComplete,
}) => {
  const [step, setStep] = useState<number>(0);

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced) {
      setStep(3);
      const t = window.setTimeout(onAnimationComplete, 450);
      return () => window.clearTimeout(t);
    }

    const t1 = window.setTimeout(() => setStep(1), 620);
    const t2 = window.setTimeout(() => setStep(2), 1280);
    const t3 = window.setTimeout(() => setStep(3), 1920);
    const t4 = window.setTimeout(onAnimationComplete, 2600);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(t4);
    };
  }, [onAnimationComplete]);

  const showClean = step >= 2 && Boolean(processedPreviewUrl);
  const activeStep = STEPS[Math.min(step, STEPS.length - 1)];
  const ActiveIcon = activeStep.icon;

  return (
    <motion.div
      key="scan-reveal"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.25 }}
      className="relative w-full h-full flex flex-col items-center justify-center gap-6 px-4"
      style={{ perspective: 1100 }}
    >
      {/* Center animated document stage */}
      <motion.div
        animate={
          step === 0
            ? { rotateX: 8, rotateY: -6, rotateZ: -3, scale: 0.92 }
            : step === 1
            ? { rotateX: 0, rotateY: 0, rotateZ: 0, scale: 0.98 }
            : { rotateX: 0, rotateY: 0, rotateZ: 0, scale: 1 }
        }
        transition={{ type: 'spring', stiffness: 170, damping: 22 }}
        className="relative w-full max-w-[330px] sm:max-w-[360px] aspect-[3/4] rounded-3xl overflow-hidden bg-white shadow-[0_28px_80px_rgba(0,0,0,0.65)] ring-1 ring-white/20"
      >
        {/* Raw captured photo */}
        <motion.img
          src={rawPreviewUrl}
          alt="Document en cours de traitement"
          animate={{
            opacity: showClean ? 0 : 1,
            filter: step === 1 ? 'brightness(1.04) contrast(1.06)' : 'brightness(0.95)',
          }}
          transition={{ duration: 0.45, ease: 'easeInOut' }}
          className="absolute inset-0 w-full h-full object-contain bg-[#18181B]"
        />

        {/* Processed spotless HD flatbed scan crossfading in smoothly */}
        {processedPreviewUrl && (
          <motion.img
            src={processedPreviewUrl}
            alt="Document nettoyé HD"
            initial={{ opacity: 0, scale: 1.03 }}
            animate={{
              opacity: showClean ? 1 : 0,
              scale: step >= 3 ? 1 : 1.02,
              filter: step >= 3 ? 'contrast(1.03) saturate(1.02)' : 'contrast(0.98)',
            }}
            transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-0 w-full h-full object-contain bg-white"
          />
        )}

        {/* Phase 0: animated tightening corner frame locking onto detected document quad */}
        <AnimatePresence>
          {step === 0 && (
            <motion.svg
              key="frame-lock"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              initial={{ opacity: 0, scale: 1.12 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
              className="absolute inset-0 w-full h-full pointer-events-none"
            >
              <defs>
                <mask id="reveal-lock-mask">
                  <rect width="100" height="100" fill="white" />
                  <polygon points={quadToPointsAttr(quad)} fill="black" />
                </mask>
              </defs>
              <rect
                width="100"
                height="100"
                fill="rgba(0,0,0,0.48)"
                mask="url(#reveal-lock-mask)"
              />
              <polygon
                points={quadToPointsAttr(quad)}
                fill="rgba(16,185,129,0.08)"
                stroke="#10B981"
                strokeWidth="0.9"
                vectorEffect="non-scaling-stroke"
              />
              {quad.map((p, idx) => (
                <circle
                  key={idx}
                  cx={p.x * 100}
                  cy={p.y * 100}
                  r="2.1"
                  fill="#10B981"
                  stroke="#FFFFFF"
                  strokeWidth="0.55"
                />
              ))}
            </motion.svg>
          )}
        </AnimatePresence>

        {/* Phase 1: subtle straightening grid flash */}
        <AnimatePresence>
          {step === 1 && (
            <motion.div
              key="grid-deskew"
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.55 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.3 }}
              className="absolute inset-0 pointer-events-none"
              style={{
                backgroundImage:
                  'linear-gradient(rgba(255,255,255,0.28) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.28) 1px, transparent 1px)',
                backgroundSize: '33.33% 25%',
              }}
            />
          )}
        </AnimatePresence>

        {/* Phase 2: white paper border wipe seamlessly filling dark margins */}
        <AnimatePresence>
          {step === 2 && (
            <motion.div
              key="white-fill-edges"
              initial={{ opacity: 0, borderWidth: 26 }}
              animate={{ opacity: [0, 0.9, 0], borderWidth: [26, 8, 0] }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.58, ease: 'easeOut' }}
              className="absolute inset-0 rounded-3xl border-white pointer-events-none"
            />
          )}
        </AnimatePresence>

        {/* Phase 3: prismatic Gemini light sweep for final HD polish */}
        <AnimatePresence>
          {step >= 2 && (
            <motion.div
              key="hd-sweep"
              initial={{ y: '-20%', opacity: 0 }}
              animate={{ y: '115%', opacity: [0, 0.95, 0.95, 0] }}
              transition={{ duration: 1.05, ease: [0.4, 0, 0.2, 1] }}
              className="absolute inset-x-0 top-0 h-20 pointer-events-none"
              style={{
                background:
                  'linear-gradient(180deg, transparent 0%, rgba(217,65,38,0.22) 38%, rgba(255,255,255,0.62) 55%, rgba(99,102,241,0.18) 72%, transparent 100%)',
              }}
            />
          )}
        </AnimatePresence>

        {/* Crisp completion corner glow */}
        <AnimatePresence>
          {step === 3 && (
            <motion.div
              key="hd-ring"
              initial={{ opacity: 0 }}
              animate={{ opacity: [0, 0.85, 0.25] }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.55 }}
              className="absolute inset-0 rounded-3xl ring-2 ring-inset ring-[#10B981]/60 pointer-events-none"
            />
          )}
        </AnimatePresence>
      </motion.div>

      {/* Clean minimal step indicator & smooth progress rail */}
      <div className="w-full max-w-[260px] space-y-2.5 text-center">
        <AnimatePresence mode="wait">
          <motion.div
            key={activeStep.id}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.2 }}
            className="inline-flex items-center gap-2 text-xs font-medium text-white/92"
          >
            {step === 3 ? (
              <Check className="w-3.5 h-3.5 text-[#10B981]" />
            ) : (
              <ActiveIcon className="w-3.5 h-3.5 text-[#FF8A65]" />
            )}
            <span>{activeStep.label}…</span>
          </motion.div>
        </AnimatePresence>

        <div className="h-1 w-full rounded-full bg-white/15 overflow-hidden">
          <motion.div
            initial={{ width: '10%' }}
            animate={{ width: `${((step + 1) / STEPS.length) * 100}%` }}
            transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            className="h-full rounded-full bg-gradient-to-r from-[#D94126] via-[#F59E0B] to-[#10B981]"
          />
        </div>
      </div>
    </motion.div>
  );
};

import React, { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Check, Languages, ScanText, X } from 'lucide-react';
import type { OcrBlock } from '../types';
import type { TranslationPhase } from '../context/DocumentTasksContext';
import { GeminiSparkle } from './BrandIcons';

interface TranslationRevealOverlayProps {
  phase: TranslationPhase;
  targetLanguage: string | null;
  blocks: OcrBlock[];
  revealUrl: string | null;
  onRevealComplete: () => void;
  onCancel?: () => void;
}

const PHASE_META: Record<
  Exclude<TranslationPhase, 'idle'>,
  { label: (lang: string | null) => string; progress: number; icon: 'scan' | 'lang' | 'sparkle' | 'done' }
> = {
  ocr: {
    label: () => 'Lecture des zones…',
    progress: 24,
    icon: 'scan',
  },
  translating: {
    label: (lang) => (lang ? `Traduction en ${lang}…` : 'Traduction en cours…'),
    progress: 62,
    icon: 'lang',
  },
  rendering: {
    label: () => 'Harmonie typographique…',
    progress: 88,
    icon: 'sparkle',
  },
  revealing: {
    label: (lang) => (lang ? `Traduit en ${lang}` : 'Traduction prête'),
    progress: 100,
    icon: 'done',
  },
};

export const TranslationRevealOverlay: React.FC<TranslationRevealOverlayProps> = ({
  phase,
  targetLanguage,
  blocks,
  revealUrl,
  onRevealComplete,
  onCancel,
}) => {
  const [wipeDone, setWipeDone] = useState(false);

  const visibleBlocks = useMemo(
    () =>
      blocks
        .filter((b) => Array.isArray(b.box) && b.box.length === 4)
        .slice(0, 34),
    [blocks]
  );

  // Subtle ambient Gemini sparkles anchored near active detected lines during transformation
  const sparkleAnchors = useMemo(() => {
    if (visibleBlocks.length >= 4) {
      const picks = [0, Math.floor(visibleBlocks.length * 0.28), Math.floor(visibleBlocks.length * 0.58), Math.min(visibleBlocks.length - 1, Math.floor(visibleBlocks.length * 0.84))];
      return picks.map((i, idx) => {
        const [ymin, xmin, ymax, xmax] = visibleBlocks[i].box;
        return {
          key: idx,
          top: `${Math.max(8, Math.min(90, (ymin + ymax) / 20))}%`,
          left: `${Math.max(8, Math.min(90, (idx % 2 === 0 ? xmax : xmin) / 10))}%`,
          delay: idx * 0.42,
          size: idx === 1 ? 'w-5 h-5' : 'w-3.5 h-3.5',
        };
      });
    }
    return [
      { key: 0, top: '20%', left: '78%', delay: 0, size: 'w-5 h-5' },
      { key: 1, top: '44%', left: '22%', delay: 0.5, size: 'w-4 h-4' },
      { key: 2, top: '68%', left: '74%', delay: 0.9, size: 'w-4 h-4' },
      { key: 3, top: '82%', left: '28%', delay: 1.3, size: 'w-3.5 h-3.5' },
    ];
  }, [visibleBlocks]);

  useEffect(() => {
    if (phase !== 'revealing') {
      setWipeDone(false);
      return;
    }

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced) {
      const t = window.setTimeout(onRevealComplete, 260);
      return () => window.clearTimeout(t);
    }

    const tGlow = window.setTimeout(() => setWipeDone(true), 1160);
    const tDone = window.setTimeout(onRevealComplete, 1620);
    return () => {
      window.clearTimeout(tGlow);
      window.clearTimeout(tDone);
    };
  }, [phase, onRevealComplete]);

  if (phase === 'idle') return null;

  const meta = PHASE_META[phase];
  const isRevealing = phase === 'revealing' && Boolean(revealUrl);

  return (
    <div className="absolute inset-0 z-20 pointer-events-none overflow-hidden rounded-2xl">
      {/* Working phases: Gemini-inspired living luminous energy veil & text-zone glow */}
      <AnimatePresence>
        {!isRevealing && (
          <motion.div
            key="trans-working"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-0 bg-[#141418]/[0.06] dark:bg-black/26 backdrop-blur-[0.6px]"
          >
            {/* Breathing diagonal multi-hue aurora drift */}
            <motion.div
              aria-hidden="true"
              animate={{
                backgroundPosition: ['0% 0%', '100% 100%', '0% 0%'],
                opacity: [0.42, 0.7, 0.42],
              }}
              transition={{ duration: 6.2, repeat: Infinity, ease: 'easeInOut' }}
              className="absolute inset-0"
              style={{
                backgroundImage:
                  'radial-gradient(60% 45% at 22% 24%, rgba(66,133,244,0.22), transparent 70%), radial-gradient(55% 42% at 80% 35%, rgba(155,114,203,0.22), transparent 70%), radial-gradient(58% 48% at 48% 76%, rgba(217,65,38,0.18), transparent 72%)',
                backgroundSize: '180% 180%',
              }}
            />

            {/* Flowing prismatic silk wave sweeping gently across the document */}
            <motion.div
              aria-hidden="true"
              initial={{ y: '-42%' }}
              animate={{ y: '142%' }}
              transition={{
                duration: 2.35,
                repeat: Infinity,
                repeatType: 'reverse',
                ease: [0.42, 0, 0.58, 1],
              }}
              className="absolute inset-x-0 top-0 h-[38%]"
              style={{
                background:
                  'linear-gradient(180deg, transparent 0%, rgba(66,133,244,0.14) 24%, rgba(155,114,203,0.2) 48%, rgba(217,65,38,0.16) 70%, rgba(245,158,11,0.1) 86%, transparent 100%)',
              }}
            >
              <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[2px] gemini-beam opacity-95" />
            </motion.div>

            {/* Luminous pill-soft pulses over detected text regions */}
            {visibleBlocks.length > 0 && (
              <div className="absolute inset-0" aria-hidden="true">
                {visibleBlocks.map((b, idx) => {
                  const [ymin, xmin, ymax, xmax] = b.box;
                  const top = `${Math.max(0, Math.min(99, ymin / 10))}%`;
                  const left = `${Math.max(0, Math.min(99, xmin / 10))}%`;
                  const width = `${Math.max(2, Math.min(100, (xmax - xmin) / 10))}%`;
                  const height = `${Math.max(1.2, Math.min(100, (ymax - ymin) / 10))}%`;
                  const colorCls =
                    phase === 'translating'
                      ? 'bg-[#9B72CB]/18 ring-1 ring-[#9B72CB]/35'
                      : phase === 'rendering'
                      ? 'bg-[#4285F4]/18 ring-1 ring-[#4285F4]/40'
                      : 'bg-white/45 ring-1 ring-[#D94126]/28';
                  return (
                    <motion.div
                      key={idx}
                      style={{ top, left, width, height }}
                      initial={{ opacity: 0.08, scaleX: 0.97 }}
                      animate={{ opacity: [0.1, 0.48, 0.1], scaleX: [0.985, 1, 0.985] }}
                      transition={{
                        duration: 1.9,
                        delay: (idx % 12) * 0.085,
                        repeat: Infinity,
                        ease: 'easeInOut',
                      }}
                      className={`absolute origin-left rounded-[4px] ${colorCls}`}
                    />
                  );
                })}
              </div>
            )}

            {/* Floating 4-pointed Gemini sparkles breathing organically over the text */}
            {sparkleAnchors.map((sp) => (
              <motion.div
                key={sp.key}
                style={{ top: sp.top, left: sp.left }}
                initial={{ opacity: 0, scale: 0.4, rotate: -18 }}
                animate={{
                  opacity: [0, 0.95, 0.25, 0.9, 0],
                  scale: [0.5, 1.15, 0.85, 1.08, 0.5],
                  rotate: [-12, 10, 0, 14, -12],
                }}
                transition={{
                  duration: 3.1,
                  delay: sp.delay,
                  repeat: Infinity,
                  ease: [0.22, 1, 0.36, 1],
                }}
                className="absolute -translate-x-1/2 -translate-y-1/2 drop-shadow-[0_0_10px_rgba(155,114,203,0.65)]"
              >
                <GeminiSparkle id={`trans-sp-${sp.key}`} className={sp.size} />
              </motion.div>
            ))}

            {/* Soft iridescent inner border glow */}
            <motion.div
              aria-hidden="true"
              animate={{ opacity: [0.35, 0.82, 0.35] }}
              transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }}
              className="absolute inset-0 rounded-2xl ring-2 ring-inset"
              style={{
                boxShadow:
                  'inset 0 0 28px rgba(66,133,244,0.22), inset 0 0 18px rgba(155,114,203,0.24)',
                borderColor: 'rgba(155,114,203,0.45)',
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Reveal phase: silky top-to-bottom optical clip-path unveiling the pre-decoded translated page */}
      <AnimatePresence>
        {isRevealing && revealUrl && (
          <motion.div
            key="trans-wipe-layer"
            initial={{ clipPath: 'inset(0% 0% 100% 0%)' }}
            animate={{ clipPath: 'inset(0% 0% 0% 0%)' }}
            transition={{ duration: 1.18, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-0"
            style={{ willChange: 'clip-path' }}
          >
            <img
              src={revealUrl}
              alt="Révélation de la traduction"
              className="w-full h-full object-contain bg-white select-none"
              draggable={false}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Feathered Gemini aurora light-seam riding smoothly along the reveal frontier */}
      <AnimatePresence>
        {isRevealing && !wipeDone && (
          <motion.div
            key="trans-wipe-beam"
            initial={{ y: '0%', opacity: 0.98 }}
            animate={{ y: '100%', opacity: [0.98, 1, 0.94, 0] }}
            exit={{ opacity: 0 }}
            transition={{ duration: 1.18, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-x-0 top-0 h-full pointer-events-none"
            aria-hidden="true"
          >
            <div className="relative -top-8 h-16 w-full">
              <div
                className="w-full h-full"
                style={{
                  background:
                    'linear-gradient(180deg, transparent 0%, rgba(66,133,244,0.28) 28%, rgba(155,114,203,0.34) 45%, rgba(255,255,255,0.96) 52%, rgba(217,65,38,0.28) 64%, transparent 100%)',
                }}
              />
              <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[2.5px] gemini-beam" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Calm sapphire-emerald completion halo */}
      <AnimatePresence>
        {isRevealing && wipeDone && (
          <motion.div
            key="trans-done-ring"
            initial={{ opacity: 0 }}
            animate={{ opacity: [0, 0.95, 0] }}
            transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-0 rounded-2xl pointer-events-none"
            style={{
              boxShadow:
                'inset 0 0 0 2px rgba(16,185,129,0.75), inset 0 0 36px rgba(66,133,244,0.24)',
            }}
            aria-hidden="true"
          />
        )}
      </AnimatePresence>

      {/* Floating frosted Gemini capsule with shimmering spectrum progress rail */}
      <div className="absolute inset-x-3 bottom-3.5 flex justify-center pointer-events-auto">
        <motion.div
          initial={{ opacity: 0, y: 16, scale: 0.94 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.96 }}
          transition={{ type: 'spring', stiffness: 360, damping: 30 }}
          className="flex flex-col gap-2 min-w-[228px] max-w-[300px] rounded-2xl bg-[#141418]/86 backdrop-blur-xl text-white px-4 py-2.5 shadow-[0_18px_46px_rgba(0,0,0,0.42)] border border-white/14"
        >
          <div className="flex items-center justify-between gap-2.5">
            <AnimatePresence mode="wait">
              <motion.div
                key={phase}
                initial={{ opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -5 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                className="flex items-center gap-2 text-xs font-medium min-w-0"
              >
                {meta.icon === 'done' ? (
                  <Check className="w-3.5 h-3.5 shrink-0 text-[#34D399]" />
                ) : meta.icon === 'sparkle' ? (
                  <GeminiSparkle id="trans-pill-sp" className="w-3.5 h-3.5 shrink-0 animate-sparkle-breathe" />
                ) : meta.icon === 'lang' ? (
                  <Languages className="w-3.5 h-3.5 shrink-0 text-[#C4B5FD]" />
                ) : (
                  <ScanText className="w-3.5 h-3.5 shrink-0 text-[#93C5FD]" />
                )}
                <span className="truncate">{meta.label(targetLanguage)}</span>
              </motion.div>
            </AnimatePresence>

            {onCancel && phase !== 'revealing' && (
              <button
                type="button"
                onClick={onCancel}
                aria-label="Arrêter la traduction"
                className="w-6 h-6 rounded-full flex items-center justify-center text-white/70 hover:text-white hover:bg-white/15 transition cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="h-[5px] w-full rounded-full bg-white/16 overflow-hidden">
            <motion.div
              initial={{ width: '10%' }}
              animate={{ width: `${meta.progress}%` }}
              transition={{ duration: 0.68, ease: [0.22, 1, 0.36, 1] }}
              className="h-full rounded-full gemini-progress-fill"
            />
          </div>
        </motion.div>
      </div>
    </div>
  );
};

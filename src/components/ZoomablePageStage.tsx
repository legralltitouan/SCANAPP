import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import {
  clampPanOffset,
  computeDoubleTapTransform,
  computePinchTransform,
  detectHorizontalSwipe,
  type Transform2D,
} from '../utils/touchGestures';

interface PointerPoint {
  x: number;
  y: number;
}

interface ZoomablePageStageProps {
  children: React.ReactNode;
  resetKey?: string | number;
  canSwipePages?: boolean;
  canGoPrev?: boolean;
  canGoNext?: boolean;
  onSwipePage?: (direction: 'prev' | 'next') => void;
  darkSurface?: boolean;
  className?: string;
}

function pointerDistance(a: PointerPoint, b: PointerPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function pointerMidpoint(a: PointerPoint, b: PointerPoint): PointerPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, input, textarea, select, [role="button"]'));
}

export const ZoomablePageStage: React.FC<ZoomablePageStageProps> = ({
  children,
  resetKey,
  canSwipePages = false,
  canGoPrev = true,
  canGoNext = true,
  onSwipePage,
  darkSurface = false,
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<Transform2D>({ scale: 1, x: 0, y: 0 });
  const [isInteracting, setIsInteracting] = useState(false);
  const [swipeOffsetX, setSwipeOffsetX] = useState(0);

  const transformRef = useRef<Transform2D>(transform);
  transformRef.current = transform;

  const pointersRef = useRef<Map<number, PointerPoint>>(new Map());
  const pinchBaseDistRef = useRef<number | null>(null);
  const singleStartRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    time: number;
    startPanX: number;
    startPanY: number;
    mode: 'pan' | 'swipe';
  } | null>(null);
  const lastTapRef = useRef<{ x: number; y: number; time: number } | null>(null);

  const resetZoom = useCallback(() => {
    setIsInteracting(false);
    setSwipeOffsetX(0);
    setTransform({ scale: 1, x: 0, y: 0 });
  }, []);

  // Reset cleanly whenever switching page/document
  useEffect(() => {
    pointersRef.current.clear();
    pinchBaseDistRef.current = null;
    singleStartRef.current = null;
    resetZoom();
  }, [resetKey, resetZoom]);

  // Trackpad / desktop Ctrl+wheel zoom centered on cursor
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.008);
      setIsInteracting(false);
      setTransform((prev) =>
        computePinchTransform({
          prevScale: prev.scale,
          prevX: prev.x,
          prevY: prev.y,
          distanceRatio: factor,
          focalX: e.clientX,
          focalY: e.clientY,
          centerX: rect.left + rect.width / 2,
          centerY: rect.top + rect.height / 2,
          viewportW: rect.width,
          viewportH: rect.height,
        })
      );
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const toggleDoubleTapAt = useCallback((clientX: number, clientY: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setIsInteracting(false);
    setSwipeOffsetX(0);
    setTransform((prev) =>
      computeDoubleTapTransform({
        currentScale: prev.scale,
        tapX: clientX,
        tapY: clientY,
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2,
        viewportW: rect.width,
        viewportH: rect.height,
        zoomScale: 2.25,
      })
    );
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isInteractiveTarget(e.target)) return;
    // Allow mouse drag text selection inside OCR overlay at 1x
    if (
      e.pointerType === 'mouse' &&
      transformRef.current.scale <= 1.02 &&
      e.target instanceof Element &&
      e.target.closest('[data-ocr-layer="true"]')
    ) {
      return;
    }

    const pt = { x: e.clientX, y: e.clientY };
    pointersRef.current.set(e.pointerId, pt);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }

    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      pinchBaseDistRef.current = Math.max(8, pointerDistance(a, b));
      singleStartRef.current = null;
      setSwipeOffsetX(0);
      setIsInteracting(true);
      return;
    }

    if (pointersRef.current.size === 1) {
      const zoomed = transformRef.current.scale > 1.03;
      singleStartRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        time: performance.now(),
        startPanX: transformRef.current.x,
        startPanY: transformRef.current.y,
        mode: zoomed ? 'pan' : 'swipe',
      };
      setIsInteracting(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();

    // Two-finger pinch zoom + pan around focal point
    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      const dist = Math.max(8, pointerDistance(a, b));
      const base = pinchBaseDistRef.current ?? dist;
      const ratio = dist / base;
      pinchBaseDistRef.current = dist;
      const mid = pointerMidpoint(a, b);

      setTransform((prev) =>
        computePinchTransform({
          prevScale: prev.scale,
          prevX: prev.x,
          prevY: prev.y,
          distanceRatio: ratio,
          focalX: mid.x,
          focalY: mid.y,
          centerX: rect.left + rect.width / 2,
          centerY: rect.top + rect.height / 2,
          viewportW: rect.width,
          viewportH: rect.height,
        })
      );
      return;
    }

    const start = singleStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;

    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;

    if (start.mode === 'pan') {
      const clamped = clampPanOffset(
        start.startPanX + dx,
        start.startPanY + dy,
        transformRef.current.scale,
        rect.width,
        rect.height
      );
      setTransform((prev) => ({ ...prev, x: clamped.x, y: clamped.y }));
    } else if (
      canSwipePages &&
      transformRef.current.scale <= 1.02 &&
      Math.abs(dx) > 10 &&
      Math.abs(dx) > Math.abs(dy) * 1.15
    ) {
      // Subtle rubberband resistance when already at edge page
      const tryingInvalidPrev = dx > 0 && !canGoPrev;
      const tryingInvalidNext = dx < 0 && !canGoNext;
      const resistance = tryingInvalidPrev || tryingInvalidNext ? 0.22 : 0.65;
      setSwipeOffsetX(Math.max(-84, Math.min(84, dx * resistance)));
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const hadPointer = pointersRef.current.has(e.pointerId);
    pointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    if (pointersRef.current.size < 2) {
      pinchBaseDistRef.current = null;
    }

    if (!hadPointer) return;

    // If lifting second finger while one remains, transition smoothly to single-finger pan
    if (pointersRef.current.size === 1) {
      const [remId, remPt] = Array.from(pointersRef.current.entries())[0];
      singleStartRef.current = {
        pointerId: remId,
        x: remPt.x,
        y: remPt.y,
        time: performance.now(),
        startPanX: transformRef.current.x,
        startPanY: transformRef.current.y,
        mode: transformRef.current.scale > 1.03 ? 'pan' : 'swipe',
      };
      return;
    }

    setIsInteracting(false);
    setSwipeOffsetX(0);

    // Clean spring snap-back to 1x if barely zoomed
    if (transformRef.current.scale < 1.06) {
      setTransform({ scale: 1, x: 0, y: 0 });
    }

    const start = singleStartRef.current;
    singleStartRef.current = null;
    if (!start || start.pointerId !== e.pointerId) return;

    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const elapsed = performance.now() - start.time;

    // Touch double-tap zoom toggle
    if (e.pointerType !== 'mouse' && Math.hypot(dx, dy) < 12 && elapsed < 260) {
      const now = performance.now();
      const prevTap = lastTapRef.current;
      if (
        prevTap &&
        now - prevTap.time < 300 &&
        Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < 32
      ) {
        lastTapRef.current = null;
        toggleDoubleTapAt(e.clientX, e.clientY);
        return;
      }
      lastTapRef.current = { x: e.clientX, y: e.clientY, time: now };
      return;
    }

    // Horizontal swipe page turn when unzoomed
    if (start.mode === 'swipe' && canSwipePages && onSwipePage) {
      const dir = detectHorizontalSwipe({ dx, dy, durationMs: elapsed });
      if (dir === 'next' && canGoNext) {
        onSwipePage('next');
      } else if (dir === 'prev' && canGoPrev) {
        onSwipePage('prev');
      }
    }
  };

  const isZoomed = transform.scale > 1.06;

  return (
    <div
      ref={containerRef}
      data-testid="zoomable-page-stage"
      data-zoom-scale={transform.scale.toFixed(2)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onDoubleClick={(e) => {
        if (isInteractiveTarget(e.target)) return;
        toggleDoubleTapAt(e.clientX, e.clientY);
      }}
      className={`relative flex items-center justify-center touch-none select-none overflow-hidden ${className}`}
    >
      <div
        style={{
          transform: `translate3d(${(transform.x + swipeOffsetX).toFixed(2)}px, ${transform.y.toFixed(2)}px, 0) scale(${transform.scale.toFixed(4)})`,
          transformOrigin: 'center center',
          transition: isInteracting
            ? 'none'
            : 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
          willChange: isZoomed || swipeOffsetX !== 0 ? 'transform' : undefined,
        }}
        className="relative flex items-center justify-center max-w-full max-h-full"
      >
        {children}
      </div>

      {/* Subtle zoom reset control — appears ONLY while zoomed so idle UI remains pure */}
      {isZoomed && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            resetZoom();
          }}
          aria-label="Réinitialiser le zoom"
          className={`absolute bottom-3 right-3 z-30 h-9 px-3 rounded-full text-xs font-semibold flex items-center gap-1.5 backdrop-blur-md shadow-lg transition active:scale-95 cursor-pointer ${
            darkSurface
              ? 'bg-[#18181D]/90 text-white border border-white/15 hover:bg-[#23232B]'
              : 'bg-white/92 dark:bg-[#1E1E24]/92 text-[#141413] dark:text-white border border-[#E5E2DB] dark:border-white/12'
          }`}
        >
          <span>{transform.scale.toFixed(1)}×</span>
          <RotateCcw className="w-3.5 h-3.5 text-[#D94126]" />
        </button>
      )}
    </div>
  );
};

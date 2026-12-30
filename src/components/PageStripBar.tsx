import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { ScanPage } from '../types';
import {
  computeDropTargetIndex,
  reorderPagesAndTrackActive,
  type SlotBounds,
} from '../utils/touchGestures';

interface PageStripBarProps {
  pages: ScanPage[];
  activeIdx: number;
  onSelectPage: (idx: number) => void;
  onReorderPages: (nextPages: ScanPage[], nextActiveIdx: number) => void;
  onDeletePage: (idx: number) => void;
  canDeleteSinglePage?: boolean;
  darkSurface?: boolean;
}

const LONG_PRESS_MS = 260;
const MOVE_CANCEL_PX = 9;

interface AnimatedTrashIconProps {
  isOpen: boolean;
  active: boolean;
}

const AnimatedTrashIcon: React.FC<AnimatedTrashIconProps> = ({ isOpen, active }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={active ? 2 : 1.85}
    strokeLinecap="round"
    strokeLinejoin="round"
    className="w-6 h-6 overflow-visible"
    aria-hidden="true"
  >
    {/* Articulated lid with left-corner hinge pivot */}
    <motion.g
      initial={false}
      animate={
        isOpen
          ? { rotate: -38, x: -1.5, y: -2.4 }
          : { rotate: 0, x: 0, y: 0 }
      }
      transition={{ type: 'spring', stiffness: 460, damping: 22 }}
      style={{ transformOrigin: '4.5px 6.5px' }}
    >
      <path d="M3.5 6.5h17" />
      <path d="M9 6.5V4.4c0-.7.55-1.2 1.25-1.2h3.5c.7 0 1.25.5 1.25 1.2v2.1" />
    </motion.g>

    {/* Steady bin body */}
    <path d="M5.5 6.5l1.05 12.1c.1 1.05.95 1.9 2 1.9h6.9c1.05 0 1.9-.85 2-1.9L18.5 6.5" />
    <path d="M10 10.5v5.8" />
    <path d="M14 10.5v5.8" />
  </svg>
);

export const PageStripBar: React.FC<PageStripBarProps> = ({
  pages,
  activeIdx,
  onSelectPage,
  onReorderPages,
  onDeletePage,
  canDeleteSinglePage = false,
  darkSurface = false,
}) => {
  const canDelete = pages.length > 1 || canDeleteSinglePage;
  const slotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stripRef = useRef<HTMLDivElement>(null);
  const trashRef = useRef<HTMLDivElement>(null);

  const [dragState, setDragState] = useState<{
    fromIdx: number;
    targetIdx: number;
    pointerX: number;
    pointerY: number;
    overTrash: boolean;
  } | null>(null);

  const [deletingAnim, setDeletingAnim] = useState<{
    page: ScanPage;
    fromX: number;
    fromY: number;
    trashX: number;
    trashY: number;
  } | null>(null);

  const dragStateRef = useRef(dragState);
  dragStateRef.current = dragState;
  const deletingAnimRef = useRef(deletingAnim);
  deletingAnimRef.current = deletingAnim;

  const pendingPressRef = useRef<{
    pointerId: number;
    idx: number;
    startX: number;
    startY: number;
    lastX: number;
    timerId: number;
    scrolling: boolean;
  } | null>(null);

  const deleteTimeoutRef = useRef<number | null>(null);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  const clearPendingPress = () => {
    const p = pendingPressRef.current;
    if (p) {
      window.clearTimeout(p.timerId);
      pendingPressRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearPendingPress();
      if (deleteTimeoutRef.current !== null) {
        window.clearTimeout(deleteTimeoutRef.current);
      }
    };
  }, []);

  const readSlotBounds = (): SlotBounds[] =>
    pagesRef.current.map((_, i) => {
      const r = slotRefs.current[i]?.getBoundingClientRect();
      return r ? { left: r.left, width: r.width } : { left: i * 52, width: 44 };
    });

  const isPointInTrashZone = (x: number, y: number): boolean => {
    if (!canDelete || !trashRef.current) return false;
    const r = trashRef.current.getBoundingClientRect();
    const pad = 26;
    return (
      x >= r.left - pad &&
      x <= r.right + pad &&
      y >= r.top - pad &&
      y <= r.bottom + pad
    );
  };

  const handleThumbPointerDown = (e: React.PointerEvent<HTMLButtonElement>, idx: number) => {
    if (deletingAnimRef.current) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    clearPendingPress();

    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;

    const timerId = window.setTimeout(() => {
      pendingPressRef.current = null;
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(14);
        } catch {
          // Ignore haptic errors
        }
      }
      setDragState({
        fromIdx: idx,
        targetIdx: idx,
        pointerX: startX,
        pointerY: startY,
        overTrash: false,
      });
    }, LONG_PRESS_MS);

    pendingPressRef.current = {
      pointerId,
      idx,
      startX,
      startY,
      lastX: startX,
      timerId,
      scrolling: false,
    };
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const pending = pendingPressRef.current;
      if (pending && pending.pointerId === e.pointerId) {
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist > MOVE_CANCEL_PX) {
          window.clearTimeout(pending.timerId);
          pending.scrolling = true;
          if (stripRef.current) {
            stripRef.current.scrollLeft -= e.clientX - pending.lastX;
          }
          pending.lastX = e.clientX;
        }
        return;
      }

      const activeDrag = dragStateRef.current;
      if (!activeDrag) return;
      e.preventDefault();

      const overTrash = isPointInTrashZone(e.clientX, e.clientY);
      if (overTrash && !activeDrag.overTrash && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(8);
        } catch {
          // Ignore
        }
      }
      let targetIdx = activeDrag.targetIdx;
      if (!overTrash && pagesRef.current.length > 1) {
        targetIdx = computeDropTargetIndex(e.clientX, readSlotBounds());
      }

      setDragState({
        fromIdx: activeDrag.fromIdx,
        targetIdx,
        pointerX: e.clientX,
        pointerY: e.clientY,
        overTrash,
      });
    };

    const onUpOrCancel = (e: PointerEvent) => {
      const pending = pendingPressRef.current;
      if (pending && pending.pointerId === e.pointerId) {
        const tappedIdx = pending.idx;
        const wasScrolling = pending.scrolling;
        clearPendingPress();
        if (e.type === 'pointerup' && !wasScrolling) {
          onSelectPage(tappedIdx);
        }
        return;
      }

      const activeDrag = dragStateRef.current;
      if (!activeDrag) return;
      setDragState(null);

      if (e.type !== 'pointerup') return;

      const overTrashNow = activeDrag.overTrash || isPointInTrashZone(e.clientX, e.clientY);
      if (overTrashNow && canDelete) {
        const deletedPage = pagesRef.current[activeDrag.fromIdx];
        const trashRect = trashRef.current?.getBoundingClientRect();
        const trashX = trashRect ? trashRect.left + trashRect.width / 2 : e.clientX;
        const trashY = trashRect ? trashRect.top + trashRect.height / 2 : e.clientY;
        const deleteIdx = activeDrag.fromIdx;

        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate([12, 25, 16]);
          } catch {
            // Ignore
          }
        }

        if (deletedPage) {
          setDeletingAnim({
            page: deletedPage,
            fromX: e.clientX,
            fromY: e.clientY - 32,
            trashX,
            trashY,
          });
          if (deleteTimeoutRef.current !== null) {
            window.clearTimeout(deleteTimeoutRef.current);
          }
          deleteTimeoutRef.current = window.setTimeout(() => {
            deleteTimeoutRef.current = null;
            setDeletingAnim(null);
            onDeletePage(deleteIdx);
          }, 260);
        } else {
          onDeletePage(deleteIdx);
        }
        return;
      }

      if (activeDrag.targetIdx !== activeDrag.fromIdx && pagesRef.current.length > 1) {
        const reordered = reorderPagesAndTrackActive(
          pagesRef.current,
          activeDrag.fromIdx,
          activeDrag.targetIdx,
          activeIdxRef.current
        );
        onReorderPages(reordered.items, reordered.activeIdx);
      }
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUpOrCancel);
    window.addEventListener('pointercancel', onUpOrCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUpOrCancel);
      window.removeEventListener('pointercancel', onUpOrCancel);
    };
  }, [canDelete, onDeletePage, onReorderPages, onSelectPage]);

  const draggedPage = dragState ? pages[dragState.fromIdx] : null;
  const showTrash = Boolean((dragState || deletingAnim) && canDelete);
  const trashActive = Boolean(dragState?.overTrash || deletingAnim);
  const lidOpen = Boolean(dragState?.overTrash && !deletingAnim);

  return (
    <div
      data-testid="page-strip-bar"
      className="relative flex flex-col items-center gap-1 w-full max-w-full"
    >
      {/* Gemini-inspired crimson atmospheric aura emitted from the trash side when hovering/deleting */}
      <AnimatePresence>
        {trashActive && (
          <motion.div
            key="gemini-trash-aurora"
            aria-hidden="true"
            initial={{ opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-none fixed inset-x-0 bottom-0 h-[44vh] z-[95]"
            style={{
              background:
                'radial-gradient(ellipse 68% 58% at 50% 82%, rgba(239,68,68,0.44) 0%, rgba(217,65,38,0.24) 38%, rgba(155,114,203,0.10) 68%, transparent 100%)',
            }}
          />
        )}
      </AnimatePresence>

      {/* Clean circular Trash Icon drop target — appears only while dragging */}
      <AnimatePresence>
        {showTrash && (
          <motion.div
            ref={trashRef}
            data-testid="page-strip-trash-zone"
            data-trash-open={lidOpen ? 'true' : 'false'}
            aria-label="Corbeille de suppression"
            initial={{ opacity: 0, y: 14, scale: 0.72 }}
            animate={{
              opacity: 1,
              y: 0,
              scale: lidOpen ? 1.18 : deletingAnim ? [1.18, 0.94, 1] : 1,
            }}
            exit={{ opacity: 0, y: 10, scale: 0.7 }}
            transition={{ type: 'spring', stiffness: 460, damping: 26 }}
            className={`pointer-events-none absolute -top-16 z-[110] w-14 h-14 rounded-full flex items-center justify-center border backdrop-blur-xl transition-colors duration-200 ${
              trashActive
                ? 'bg-[#DC2626] text-white border-[#FCA5A5]/80 shadow-[0_0_38px_rgba(239,68,68,0.75)]'
                : darkSurface
                ? 'bg-[#1C1C22]/90 text-white/90 border-white/18 shadow-[0_14px_34px_rgba(0,0,0,0.5)]'
                : 'bg-white/92 dark:bg-[#1E1E24]/92 text-[#141413] dark:text-white border-[#E5E2DB] dark:border-white/16 shadow-[0_14px_34px_rgba(0,0,0,0.2)]'
            }`}
          >
            {/* Layered crimson Gemini radiance behind the trash icon */}
            <motion.span
              aria-hidden="true"
              animate={
                lidOpen
                  ? { opacity: [0.65, 1, 0.65], scale: [1, 1.32, 1] }
                  : { opacity: 0, scale: 0.8 }
              }
              transition={{ duration: 1.35, repeat: Infinity, ease: 'easeInOut' }}
              className="absolute -inset-3 rounded-full -z-10 blur-xl"
              style={{
                background:
                  'radial-gradient(circle, rgba(248,113,113,0.92) 0%, rgba(220,38,38,0.58) 52%, transparent 78%)',
              }}
            />

            {/* Crimson shockwave ring when dropped into trash */}
            {deletingAnim && (
              <motion.span
                aria-hidden="true"
                initial={{ opacity: 0.9, scale: 0.8 }}
                animate={{ opacity: 0, scale: 2.1 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="absolute inset-0 rounded-full border-2 border-[#FCA5A5]"
              />
            )}

            <AnimatedTrashIcon isOpen={lidOpen} active={trashActive} />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Scrollable Thumbnail Rail */}
      <div
        ref={stripRef}
        className="flex items-center gap-2 overflow-x-auto max-w-full px-2 py-1 no-scrollbar"
      >
        {pages.map((p, idx) => {
          const isActive = idx === activeIdx;
          const isBeingDragged = dragState?.fromIdx === idx;
          const isDropTarget =
            dragState &&
            !dragState.overTrash &&
            dragState.targetIdx === idx &&
            dragState.fromIdx !== idx;

          return (
            <button
              key={p.id}
              ref={(el) => {
                slotRefs.current[idx] = el;
              }}
              type="button"
              data-testid={`page-thumb-${idx}`}
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={(e) => handleThumbPointerDown(e, idx)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectPage(idx);
                } else if (e.key === 'Backspace' || e.key === 'Delete') {
                  if (canDelete) {
                    e.preventDefault();
                    onDeletePage(idx);
                  }
                }
              }}
              aria-label={`Page ${idx + 1} sur ${pages.length}${
                isActive ? ' (sélectionnée)' : ''
              } — maintenir pour déplacer ou supprimer`}
              className={`relative w-11 h-14 rounded-xl overflow-hidden border-2 shrink-0 transition-all duration-150 select-none touch-none cursor-pointer ${
                isBeingDragged
                  ? 'opacity-30 scale-90 border-dashed border-[#D94126]'
                  : isDropTarget
                  ? 'border-[#D94126] scale-108 ring-4 ring-[#D94126]/30'
                  : isActive
                  ? 'border-[#D94126] scale-105 shadow-md'
                  : darkSurface
                  ? 'border-white/25 opacity-75 hover:opacity-100'
                  : 'border-[#D6D3CD] dark:border-white/20 opacity-80 hover:opacity-100'
              }`}
            >
              <img
                src={p.translatedDataUrl || p.processedDataUrl || p.rawDataUrl}
                alt={`Page ${idx + 1}`}
                draggable={false}
                className="w-full h-full object-cover bg-white pointer-events-none select-none"
              />
              <span
                className={`absolute bottom-0.5 right-0.5 min-w-[16px] h-4 px-1 rounded-full text-[9px] font-bold flex items-center justify-center pointer-events-none ${
                  isActive
                    ? 'bg-[#D94126] text-white'
                    : 'bg-black/65 text-white'
                }`}
              >
                {idx + 1}
              </span>
            </button>
          );
        })}
      </div>

      {/* Whisper-quiet discoverability cue */}
      {(pages.length > 1 || canDeleteSinglePage) && !dragState && !deletingAnim && (
        <p
          className={`text-[10px] tracking-tight pointer-events-none select-none ${
            darkSurface ? 'text-white/45' : 'text-[#78716C]/80 dark:text-[#A1A1AA]/70'
          }`}
        >
          Balayer pour naviguer · Maintenir une page pour déplacer ou supprimer
        </p>
      )}

      {/* Floating Lifted Thumbnail Ghost following finger */}
      {dragState && draggedPage && (
        <div
          aria-hidden="true"
          style={{
            left: `${dragState.pointerX}px`,
            top: `${dragState.pointerY - 32}px`,
          }}
          className={`fixed -translate-x-1/2 -translate-y-1/2 z-[120] pointer-events-none w-14 h-[72px] rounded-xl overflow-hidden border-2 shadow-2xl transition-transform duration-150 ${
            dragState.overTrash
              ? 'border-[#F87171] scale-75 -rotate-12 opacity-85 shadow-[0_0_24px_rgba(239,68,68,0.65)]'
              : 'border-[#D94126] scale-115 rotate-2 ring-4 ring-[#D94126]/30'
          }`}
        >
          <img
            src={
              draggedPage.translatedDataUrl ||
              draggedPage.processedDataUrl ||
              draggedPage.rawDataUrl
            }
            alt=""
            className="w-full h-full object-cover bg-white"
          />
          <span className="absolute bottom-1 right-1 min-w-[18px] h-4 px-1 rounded-full bg-[#D94126] text-white text-[9px] font-bold flex items-center justify-center">
            {dragState.fromIdx + 1}
          </span>
        </div>
      )}

      {/* Suction micro-animation when released into open trash */}
      {deletingAnim && (
        <motion.div
          aria-hidden="true"
          initial={{
            left: deletingAnim.fromX,
            top: deletingAnim.fromY,
            scale: 0.78,
            rotate: -12,
            opacity: 0.95,
          }}
          animate={{
            left: deletingAnim.trashX,
            top: deletingAnim.trashY,
            scale: 0.14,
            rotate: 16,
            opacity: 0,
          }}
          transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
          className="fixed -translate-x-1/2 -translate-y-1/2 z-[120] pointer-events-none w-14 h-[72px] rounded-xl overflow-hidden border-2 border-[#FCA5A5] shadow-xl"
        >
          <img
            src={
              deletingAnim.page.translatedDataUrl ||
              deletingAnim.page.processedDataUrl ||
              deletingAnim.page.rawDataUrl
            }
            alt=""
            className="w-full h-full object-cover bg-white"
          />
        </motion.div>
      )}
    </div>
  );
};

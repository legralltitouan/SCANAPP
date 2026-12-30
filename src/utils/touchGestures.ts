export interface Transform2D {
  scale: number;
  x: number;
  y: number;
}

export interface SlotBounds {
  left: number;
  width: number;
}

export function clampZoomScale(scale: number, min = 1, max = 4.5): number {
  if (!Number.isFinite(scale)) return min;
  return Math.min(max, Math.max(min, scale));
}

export function clampPanOffset(
  x: number,
  y: number,
  scale: number,
  viewportW: number,
  viewportH: number
): { x: number; y: number } {
  if (!Number.isFinite(scale) || scale <= 1.001) {
    return { x: 0, y: 0 };
  }
  const safeW = Math.max(0, viewportW);
  const safeH = Math.max(0, viewportH);
  const maxX = Math.max(0, ((scale - 1) * safeW) / 2);
  const maxY = Math.max(0, ((scale - 1) * safeH) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, Number.isFinite(x) ? x : 0)),
    y: Math.min(maxY, Math.max(-maxY, Number.isFinite(y) ? y : 0)),
  };
}

export function computePinchTransform(params: {
  prevScale: number;
  prevX: number;
  prevY: number;
  distanceRatio: number;
  focalX: number;
  focalY: number;
  centerX: number;
  centerY: number;
  viewportW: number;
  viewportH: number;
  minScale?: number;
  maxScale?: number;
}): Transform2D {
  const minScale = params.minScale ?? 1;
  const maxScale = params.maxScale ?? 4.5;
  const prevScale = Math.max(0.2, params.prevScale || 1);
  const nextScale = clampZoomScale(prevScale * params.distanceRatio, minScale, maxScale);

  const u = params.focalX - params.centerX;
  const v = params.focalY - params.centerY;
  const scaleFactor = nextScale / prevScale;

  const rawX = u - (u - params.prevX) * scaleFactor;
  const rawY = v - (v - params.prevY) * scaleFactor;
  const clamped = clampPanOffset(rawX, rawY, nextScale, params.viewportW, params.viewportH);

  return {
    scale: nextScale,
    x: clamped.x,
    y: clamped.y,
  };
}

export function computeDoubleTapTransform(params: {
  currentScale: number;
  tapX: number;
  tapY: number;
  centerX: number;
  centerY: number;
  viewportW: number;
  viewportH: number;
  zoomScale?: number;
}): Transform2D {
  if (params.currentScale > 1.15) {
    return { scale: 1, x: 0, y: 0 };
  }
  const zoomScale = clampZoomScale(params.zoomScale ?? 2.25, 1.2, 4.5);
  const u = params.tapX - params.centerX;
  const v = params.tapY - params.centerY;
  const rawX = -u * (zoomScale - 1);
  const rawY = -v * (zoomScale - 1);
  const clamped = clampPanOffset(rawX, rawY, zoomScale, params.viewportW, params.viewportH);
  return {
    scale: zoomScale,
    x: clamped.x,
    y: clamped.y,
  };
}

export function detectHorizontalSwipe(params: {
  dx: number;
  dy: number;
  durationMs: number;
  minDistance?: number;
  maxDurationMs?: number;
  slopeRatio?: number;
}): 'prev' | 'next' | null {
  const minDistance = params.minDistance ?? 44;
  const maxDurationMs = params.maxDurationMs ?? 650;
  const slopeRatio = params.slopeRatio ?? 1.25;

  const absX = Math.abs(params.dx);
  const absY = Math.abs(params.dy);
  if (absX < minDistance) return null;
  if (absX < absY * slopeRatio) return null;
  // Fast flick above minDistance OR deliberate long drag >= ~96px
  if (params.durationMs > maxDurationMs && absX < Math.max(minDistance * 2, 96)) {
    return null;
  }
  return params.dx < 0 ? 'next' : 'prev';
}

export function reorderPagesAndTrackActive<T>(
  items: readonly T[],
  fromIdx: number,
  toIdx: number,
  activeIdx: number
): { items: T[]; activeIdx: number } {
  const len = items.length;
  if (len <= 1) {
    return { items: [...items], activeIdx: len === 1 ? 0 : -1 };
  }
  const safeFrom = Math.min(len - 1, Math.max(0, fromIdx));
  const safeTo = Math.min(len - 1, Math.max(0, toIdx));
  if (safeFrom === safeTo) {
    return { items: [...items], activeIdx: Math.min(len - 1, Math.max(0, activeIdx)) };
  }

  const next = [...items];
  const [moved] = next.splice(safeFrom, 1);
  next.splice(safeTo, 0, moved);

  let nextActive = activeIdx;
  if (activeIdx === safeFrom) {
    nextActive = safeTo;
  } else if (safeFrom < activeIdx && safeTo >= activeIdx) {
    nextActive = activeIdx - 1;
  } else if (safeFrom > activeIdx && safeTo <= activeIdx) {
    nextActive = activeIdx + 1;
  }

  return {
    items: next,
    activeIdx: Math.min(next.length - 1, Math.max(0, nextActive)),
  };
}

export function removePageAtIndex<T>(
  items: readonly T[],
  removeIdx: number,
  activeIdx: number
): { items: T[]; activeIdx: number } {
  if (items.length === 0) return { items: [], activeIdx: 0 };
  if (removeIdx < 0 || removeIdx >= items.length) {
    return { items: [...items], activeIdx: Math.min(items.length - 1, Math.max(0, activeIdx)) };
  }
  const next = items.filter((_, i) => i !== removeIdx);
  if (next.length === 0) {
    return { items: [], activeIdx: 0 };
  }
  let nextActive = activeIdx;
  if (activeIdx > removeIdx) {
    nextActive = activeIdx - 1;
  } else if (activeIdx >= next.length) {
    nextActive = next.length - 1;
  }
  return {
    items: next,
    activeIdx: Math.max(0, nextActive),
  };
}

export function computeDropTargetIndex(
  pointerClientX: number,
  slotBounds: readonly SlotBounds[]
): number {
  if (slotBounds.length === 0) return 0;
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < slotBounds.length; i++) {
    const mid = slotBounds[i].left + slotBounds[i].width / 2;
    const dist = Math.abs(pointerClientX - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

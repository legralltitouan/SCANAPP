import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPanOffset,
  clampZoomScale,
  computeDoubleTapTransform,
  computeDropTargetIndex,
  computePinchTransform,
  detectHorizontalSwipe,
  removePageAtIndex,
  reorderPagesAndTrackActive,
} from './touchGestures';

test('clampZoomScale enforces bounds and handles NaN', () => {
  assert.equal(clampZoomScale(0.4), 1);
  assert.equal(clampZoomScale(6.2), 4.5);
  assert.equal(clampZoomScale(2.5), 2.5);
  assert.equal(clampZoomScale(Number.NaN), 1);
});

test('clampPanOffset resets at 1x and bounds pan to sheet edges when zoomed', () => {
  assert.deepEqual(clampPanOffset(80, -40, 1, 300, 400), { x: 0, y: 0 });
  // At 2x on 300x400 stage, maxX = 150, maxY = 200
  assert.deepEqual(clampPanOffset(220, -280, 2, 300, 400), { x: 150, y: -200 });
  assert.deepEqual(clampPanOffset(-45, 90, 2, 300, 400), { x: -45, y: 90 });
});

test('computePinchTransform keeps focal point anchored under fingers', () => {
  const res = computePinchTransform({
    prevScale: 1,
    prevX: 0,
    prevY: 0,
    distanceRatio: 2,
    focalX: 250, // +50px right of center (200, 300)
    focalY: 300,
    centerX: 200,
    centerY: 300,
    viewportW: 400,
    viewportH: 600,
  });
  assert.equal(res.scale, 2);
  // Point at +50px right scales to +100px so pan must shift -50px to stay under focalX
  assert.equal(res.x, -50);
  assert.equal(res.y, 0);
});

test('computeDoubleTapTransform toggles cleanly between 1x and clamped zoom', () => {
  const zoomed = computeDoubleTapTransform({
    currentScale: 1,
    tapX: 260,
    tapY: 200,
    centerX: 200,
    centerY: 300,
    viewportW: 400,
    viewportH: 600,
    zoomScale: 2,
  });
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.x, -60);
  assert.equal(zoomed.y, 100);

  const reset = computeDoubleTapTransform({
    currentScale: 2,
    tapX: 260,
    tapY: 200,
    centerX: 200,
    centerY: 300,
    viewportW: 400,
    viewportH: 600,
  });
  assert.deepEqual(reset, { scale: 1, x: 0, y: 0 });
});

test('detectHorizontalSwipe distinguishes crisp swipes from vertical scroll or tiny taps', () => {
  assert.equal(detectHorizontalSwipe({ dx: -72, dy: 12, durationMs: 210 }), 'next');
  assert.equal(detectHorizontalSwipe({ dx: 68, dy: -15, durationMs: 180 }), 'prev');
  assert.equal(detectHorizontalSwipe({ dx: -18, dy: 2, durationMs: 120 }), null);
  assert.equal(detectHorizontalSwipe({ dx: -48, dy: 64, durationMs: 200 }), null);
  // Deliberate long horizontal drag (>= 96px) still counts even if slow
  assert.equal(detectHorizontalSwipe({ dx: -110, dy: 10, durationMs: 900 }), 'next');
});

test('reorderPagesAndTrackActive moves items and keeps active page reference coherent', () => {
  const pages = ['p1', 'p2', 'p3', 'p4'];
  // Move active p2 (idx 1) to idx 3
  const r1 = reorderPagesAndTrackActive(pages, 1, 3, 1);
  assert.deepEqual(r1.items, ['p1', 'p3', 'p4', 'p2']);
  assert.equal(r1.activeIdx, 3);

  // Move p1 (idx 0) after p3 (idx 2) while viewing p2 (idx 1)
  const r2 = reorderPagesAndTrackActive(pages, 0, 2, 1);
  assert.deepEqual(r2.items, ['p2', 'p3', 'p1', 'p4']);
  assert.equal(r2.activeIdx, 0);
});

test('removePageAtIndex removes target page and shifts active index cleanly', () => {
  const r1 = removePageAtIndex(['a', 'b', 'c'], 0, 2);
  assert.deepEqual(r1.items, ['b', 'c']);
  assert.equal(r1.activeIdx, 1);

  const r2 = removePageAtIndex(['a', 'b'], 1, 1);
  assert.deepEqual(r2.items, ['a']);
  assert.equal(r2.activeIdx, 0);

  const r3 = removePageAtIndex(['only'], 0, 0);
  assert.deepEqual(r3.items, []);
  assert.equal(r3.activeIdx, 0);
});

test('computeDropTargetIndex returns slot closest to pointer x', () => {
  const slots = [
    { left: 10, width: 44 },
    { left: 62, width: 44 },
    { left: 114, width: 44 },
  ];
  assert.equal(computeDropTargetIndex(20, slots), 0);
  assert.equal(computeDropTargetIndex(86, slots), 1);
  assert.equal(computeDropTargetIndex(190, slots), 2);
});

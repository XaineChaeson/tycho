// Guards the shared image lightbox zoom and pan geometry against NaN scales, off-screen
// pan drift, focal-point jumps during pinch or double-tap zoom, and un-clamped 1x offsets.
import { describe, expect, test } from 'vitest';
import {
  clampPanOffset,
  clampZoomScale,
  computePinchTransform,
  IMAGE_DOUBLE_TAP_ZOOM,
  IMAGE_MAX_ZOOM,
  IMAGE_MIN_ZOOM,
  nextZoomStep,
  toggleDoubleTapZoom,
  zoomAroundPoint,
  type RectLike,
  type SizeLike,
} from './image-zoom-math';

const MOBILE_STAGE: RectLike = { left: 0, top: 0, width: 390, height: 844 };
const WIDE_SHOT_AT_1X: SizeLike = { width: 390, height: 220 };
const DESKTOP_STAGE: RectLike = { left: 0, top: 0, width: 1920, height: 1080 };
const DESKTOP_IMG_AT_1X: SizeLike = { width: 1600, height: 900 };

describe('image-zoom-math', () => {
  test('clamps scale strictly within [1, 5] and rejects non-finite numbers', () => {
    expect(clampZoomScale(0.3)).toBe(IMAGE_MIN_ZOOM);
    expect(clampZoomScale(9.8)).toBe(IMAGE_MAX_ZOOM);
    expect(clampZoomScale(2.5)).toBe(2.5);
    expect(clampZoomScale(Number.NaN)).toBe(IMAGE_MIN_ZOOM);
    expect(clampZoomScale(Number.POSITIVE_INFINITY)).toBe(IMAGE_MAX_ZOOM);
  });

  test('clamps pan offset to zero at 1x and enforces exact viewport bounds when zoomed', () => {
    expect(clampPanOffset({ x: 140, y: -90 }, 1, MOBILE_STAGE, WIDE_SHOT_AT_1X)).toEqual({ x: 0, y: 0 });

    // At 2.5x on 390x844 mobile: scaled image is 975x550 -> maxX = (975 - 390)/2 = 292.5, maxY = 0.
    expect(clampPanOffset({ x: 600, y: 200 }, 2.5, MOBILE_STAGE, WIDE_SHOT_AT_1X)).toEqual({ x: 292.5, y: 0 });
    expect(clampPanOffset({ x: -600, y: -200 }, 2.5, MOBILE_STAGE, WIDE_SHOT_AT_1X)).toEqual({ x: -292.5, y: 0 });

    // At 5x on 390x844 mobile: scaled image is 1950x1100 -> maxX = 780, maxY = (1100 - 844)/2 = 128.
    expect(clampPanOffset({ x: 999, y: 999 }, 5, MOBILE_STAGE, WIDE_SHOT_AT_1X)).toEqual({ x: 780, y: 128 });
  });

  test('zoomAroundPoint preserves the content pixel beneath the focal point within bounds', () => {
    // Zoom desktop image to 2.5x around a point 200px right and 100px below center.
    const focal = { x: 960 + 200, y: 540 + 100 };
    const next = zoomAroundPoint({ scale: 1, x: 0, y: 0 }, 2.5, focal, DESKTOP_STAGE, DESKTOP_IMG_AT_1X);
    expect(next.scale).toBe(2.5);
    // Expected offset: dx - dx * 2.5 = -300, dy - dy * 2.5 = -150 (both inside maxX=1040, maxY=585).
    expect(next.x).toBeCloseTo(-300, 1);
    expect(next.y).toBeCloseTo(-150, 1);
  });

  test('toggleDoubleTapZoom switches cleanly between 1x and 2.5x anchored at tap point', () => {
    const tapped = toggleDoubleTapZoom(
      { scale: 1, x: 0, y: 0 },
      { x: 320, y: 422 },
      MOBILE_STAGE,
      WIDE_SHOT_AT_1X,
    );
    expect(tapped.scale).toBe(IMAGE_DOUBLE_TAP_ZOOM);
    // Tap is right of center (320 > 195), so image shifts left (negative x) to inspect right side.
    expect(tapped.x).toBeLessThan(0);
    expect(tapped.y).toBe(0);

    // Second double-tap returns cleanly to 1x centered.
    const reset = toggleDoubleTapZoom(tapped, { x: 195, y: 422 }, MOBILE_STAGE, WIDE_SHOT_AT_1X);
    expect(reset).toEqual({ scale: 1, x: 0, y: 0 });
  });

  test('computePinchTransform scales proportionally around finger midpoint and clamps bounds', () => {
    const result = computePinchTransform(
      { scale: 1, x: 0, y: 0 },
      { x: 260, y: 422 },
      100,
      { x: 240, y: 422 },
      250,
      MOBILE_STAGE,
      WIDE_SHOT_AT_1X,
    );
    expect(result.scale).toBe(2.5);
    // Midpoint started 65px right of center, moved 20px left -> content shifts left by 65*1.5 + 20 = 117.5px.
    expect(result.x).toBeCloseTo(-117.5, 1);
    expect(result.y).toBe(0);

    // Extreme spread clamps at MAX_ZOOM (5x) and keeps offset inside valid pan limits.
    const maxed = computePinchTransform(
      { scale: 2, x: 0, y: 0 },
      { x: 390, y: 422 },
      50,
      { x: 0, y: 422 },
      400,
      MOBILE_STAGE,
      WIDE_SHOT_AT_1X,
    );
    expect(maxed.scale).toBe(IMAGE_MAX_ZOOM);
    expect(Math.abs(maxed.x)).toBeLessThanOrEqual(780);
  });

  test('nextZoomStep advances and retreats smoothly through ergonomic zoom stops', () => {
    expect(nextZoomStep(1, 1)).toBe(1.5);
    expect(nextZoomStep(1.5, 1)).toBe(2);
    expect(nextZoomStep(2, 1)).toBe(2.5);
    expect(nextZoomStep(2.5, 1)).toBe(3);
    expect(nextZoomStep(3, 1)).toBe(4);
    expect(nextZoomStep(4, 1)).toBe(5);
    expect(nextZoomStep(5, 1)).toBe(5);
    expect(nextZoomStep(2.5, -1)).toBe(2);
    expect(nextZoomStep(1.5, -1)).toBe(1);
    expect(nextZoomStep(1, -1)).toBe(1);
  });
});

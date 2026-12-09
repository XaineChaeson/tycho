// Pure geometry and gesture math for the shared image zoom lightbox.
// Keeps focal-point zoom, pinch scaling, double-tap toggle, and bounded panning
// deterministic and testable without DOM layout dependencies.

export const IMAGE_MIN_ZOOM = 1;
export const IMAGE_MAX_ZOOM = 5;
export const IMAGE_DOUBLE_TAP_ZOOM = 2.5;

const IMAGE_ZOOM_STOPS = [1, 1.5, 2, 2.5, 3, 4, 5] as const;

export interface Point {
  x: number;
  y: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export interface RectLike extends SizeLike {
  left: number;
  top: number;
}

export interface ZoomTransform {
  scale: number;
  x: number;
  y: number;
}

export function clampZoomScale(
  scale: number,
  min = IMAGE_MIN_ZOOM,
  max = IMAGE_MAX_ZOOM,
): number {
  if (!Number.isFinite(scale)) return scale > 0 ? max : min;
  const clamped = Math.min(max, Math.max(min, scale));
  return Math.round(clamped * 100) / 100;
}

export function clampPanOffset(
  offset: Point,
  scale: number,
  stage: SizeLike,
  content: SizeLike,
): Point {
  if (scale <= 1.001) return { x: 0, y: 0 };

  const stageW = Math.max(0, stage.width);
  const stageH = Math.max(0, stage.height);
  // Fall back to stage dimensions when the image has not painted layout metrics yet (e.g. JSDOM).
  const baseW = content.width > 0 ? content.width : stageW;
  const baseH = content.height > 0 ? content.height : stageH;

  const maxX = Math.max(0, (baseW * scale - stageW) / 2);
  const maxY = Math.max(0, (baseH * scale - stageH) / 2);

  const x = Math.min(maxX, Math.max(-maxX, Number.isFinite(offset.x) ? offset.x : 0));
  const y = Math.min(maxY, Math.max(-maxY, Number.isFinite(offset.y) ? offset.y : 0));
  return {
    x: Math.round(x * 100) / 100 || 0,
    y: Math.round(y * 100) / 100 || 0,
  };
}

export function zoomAroundPoint(
  current: ZoomTransform,
  targetScale: number,
  focalClient: Point,
  stage: RectLike,
  content: SizeLike,
  min = IMAGE_MIN_ZOOM,
  max = IMAGE_MAX_ZOOM,
): ZoomTransform {
  const nextScale = clampZoomScale(targetScale, min, max);
  if (nextScale <= 1.001 && min >= 1) {
    return { scale: nextScale, x: 0, y: 0 };
  }
  const cx = stage.left + stage.width / 2;
  const cy = stage.top + stage.height / 2;
  const dx = focalClient.x - cx;
  const dy = focalClient.y - cy;
  const ratio = current.scale > 0 ? nextScale / current.scale : 1;
  const rawOffset = {
    x: dx - (dx - current.x) * ratio,
    y: dy - (dy - current.y) * ratio,
  };
  const clamped = min >= 1 ? clampPanOffset(rawOffset, nextScale, stage, content) : rawOffset;
  return { scale: nextScale, x: clamped.x, y: clamped.y };
}

export function toggleDoubleTapZoom(
  current: ZoomTransform,
  tapClient: Point,
  stage: RectLike,
  content: SizeLike,
  zoomTarget = IMAGE_DOUBLE_TAP_ZOOM,
): ZoomTransform {
  if (current.scale > 1.05 || Math.abs(current.x) > 1 || Math.abs(current.y) > 1) {
    return { scale: IMAGE_MIN_ZOOM, x: 0, y: 0 };
  }
  return zoomAroundPoint(current, zoomTarget, tapClient, stage, content);
}

export function computePinchTransform(
  start: ZoomTransform,
  startMid: Point,
  startDist: number,
  currentMid: Point,
  currentDist: number,
  stage: RectLike,
  content: SizeLike,
  min = IMAGE_MIN_ZOOM,
  max = IMAGE_MAX_ZOOM,
): ZoomTransform {
  if (startDist <= 0 || currentDist <= 0) return start;
  const nextScale = clampZoomScale(start.scale * (currentDist / startDist), min, max);
  if (nextScale <= 1.001 && min >= 1) {
    return { scale: nextScale, x: 0, y: 0 };
  }
  const cx = stage.left + stage.width / 2;
  const cy = stage.top + stage.height / 2;
  const contentX = (startMid.x - cx - start.x) / start.scale;
  const contentY = (startMid.y - cy - start.y) / start.scale;
  const rawOffset = {
    x: currentMid.x - cx - contentX * nextScale,
    y: currentMid.y - cy - contentY * nextScale,
  };
  const clamped = min >= 1 ? clampPanOffset(rawOffset, nextScale, stage, content) : rawOffset;
  return { scale: nextScale, x: clamped.x, y: clamped.y };
}

export function nextZoomStep(
  currentScale: number,
  direction: 1 | -1,
  min = IMAGE_MIN_ZOOM,
  max = IMAGE_MAX_ZOOM,
): number {
  const epsilon = 0.04;
  if (min < 1) {
    return clampZoomScale(currentScale + direction * 0.25, min, max);
  }
  if (direction > 0) {
    const next = IMAGE_ZOOM_STOPS.find((stop) => stop > currentScale + epsilon && stop <= max);
    return next ?? max;
  }
  for (let i = IMAGE_ZOOM_STOPS.length - 1; i >= 0; i -= 1) {
    const stop = IMAGE_ZOOM_STOPS[i]!;
    if (stop < currentScale - epsilon && stop >= min) return stop;
  }
  return min;
}

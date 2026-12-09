// Unified touch-first & desktop-complete zoom/pan stage for the shared image lightbox
// (and Mermaid fullscreen zoom):
// - Two-finger pinch zoom (1x-5x) anchored around finger midpoint + simultaneous pan
// - Touch double-tap & desktop double-click toggling 1x <-> 2.5x anchored at tap point
// - Single-finger / mouse pan when zoomed (>1x) with strict viewport-edge clamping
// - Desktop wheel zoom around pointer + keyboard +/-/0 shortcuts
// - `touch-action: none` + non-passive touchmove guard so gestures never scroll the page beneath
import { Download, ExternalLink, Maximize, Minus, Plus, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { PREVIEW_EDITABLE_SELECTOR } from '@shared/preview-keys.ts';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  clampPanOffset,
  computePinchTransform,
  IMAGE_DOUBLE_TAP_ZOOM,
  IMAGE_MAX_ZOOM,
  IMAGE_MIN_ZOOM,
  nextZoomStep,
  toggleDoubleTapZoom,
  zoomAroundPoint,
  type Point,
  type RectLike,
  type SizeLike,
  type ZoomTransform,
} from './image-zoom-math';
import './image-lightbox.css';

const DOUBLE_TAP_MAX_MS = 320;
const DOUBLE_TAP_MAX_DIST = 36;
const TAP_SLOP_PX = 12;

interface GestureSession {
  pointers: Map<number, Point>;
  panStart: { pointerId: number; client: Point; origin: Point; moved: boolean } | null;
  pinchStart: { mid: Point; dist: number; transform: ZoomTransform } | null;
  wasMultiTouch: boolean;
  lastTap: { at: number; point: Point } | null;
  lastDoubleTapHandledAt: number;
}

function pointerPairMetrics(pointers: Map<number, Point>): { mid: Point; dist: number } | null {
  const iter = pointers.values();
  const a = iter.next().value;
  const b = iter.next().value;
  if (!a || !b) return null;
  return {
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    dist: Math.hypot(b.x - a.x, b.y - a.y),
  };
}

export interface ImageZoomCanvasProps {
  src?: string;
  alt?: string;
  onImageError?: () => void;
  minZoom?: number;
  maxZoom?: number;
  doubleTapZoom?: number;
  extraActions?: ReactNode;
  children?: ReactNode;
}

export function ImageZoomCanvas({
  src,
  alt,
  onImageError,
  minZoom = IMAGE_MIN_ZOOM,
  maxZoom = IMAGE_MAX_ZOOM,
  doubleTapZoom = IMAGE_DOUBLE_TAP_ZOOM,
  extraActions,
  children,
}: ImageZoomCanvasProps) {
  const { t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<ZoomTransform>({ scale: 1, x: 0, y: 0 });
  const transformRef = useRef<ZoomTransform>(transform);
  transformRef.current = transform;

  const [gesturing, setGesturing] = useState(false);
  const [animating, setAnimating] = useState(false);
  const [baseSize, setBaseSize] = useState<SizeLike | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const settleTimerRef = useRef<number | null>(null);
  const gestureRef = useRef<GestureSession>({
    pointers: new Map(),
    panStart: null,
    pinchStart: null,
    wasMultiTouch: false,
    lastTap: null,
    lastDoubleTapHandledAt: 0,
  });

  const measureGeometry = useCallback((): { stage: RectLike; content: SizeLike } => {
    const stageEl = stageRef.current;
    const contentEl = contentRef.current;
    const stageRect = stageEl?.getBoundingClientRect();
    const stage: RectLike = stageRect && stageRect.width > 0 && stageRect.height > 0
      ? { left: stageRect.left, top: stageRect.top, width: stageRect.width, height: stageRect.height }
      : { left: 0, top: 0, width: window.innerWidth || 390, height: window.innerHeight || 844 };

    // Prefer recorded 1x fit size so native-resolution rasterization keeps identical bounds.
    const content: SizeLike = baseSize && baseSize.width > 0 && baseSize.height > 0
      ? baseSize
      : contentEl && contentEl.offsetWidth > 0 && contentEl.offsetHeight > 0
        ? { width: contentEl.offsetWidth, height: contentEl.offsetHeight }
        : { width: stage.width, height: stage.height };
    return { stage, content };
  }, [baseSize]);

  const captureBaseSize = useCallback(() => {
    const img = imgRef.current;
    if (!img || transformRef.current.scale > 1.001) return;
    const rect = img.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setBaseSize({ width: rect.width, height: rect.height });
    }
  }, []);

  const commitTransform = useCallback((next: ZoomTransform, animate = false) => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (transformRef.current.scale <= 1.001 && next.scale > 1.001) {
      captureBaseSize();
    }
    setAnimating(animate);
    transformRef.current = next;
    setTransform(next);
    if (animate) {
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null;
        setAnimating(false);
      }, 175);
    }
  }, [captureBaseSize]);

  useEffect(() => () => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
  }, []);

  const resetView = useCallback(() => {
    commitTransform({ scale: 1, x: 0, y: 0 }, true);
  }, [commitTransform]);

  const stepZoom = useCallback((direction: 1 | -1) => {
    const current = transformRef.current;
    const targetScale = nextZoomStep(current.scale, direction, minZoom, maxZoom);
    const { stage, content } = measureGeometry();
    const center = { x: stage.left + stage.width / 2, y: stage.top + stage.height / 2 };
    const next = zoomAroundPoint(current, targetScale, center, stage, content, minZoom, maxZoom);
    commitTransform(next, true);
  }, [commitTransform, maxZoom, measureGeometry, minZoom]);

  const triggerDoubleZoom = useCallback((focalClient: Point) => {
    const { stage, content } = measureGeometry();
    const next = toggleDoubleTapZoom(transformRef.current, focalClient, stage, content, doubleTapZoom);
    commitTransform(next, true);
  }, [commitTransform, doubleTapZoom, measureGeometry]);

  // Keep pan offset clamped when the viewport resizes or device rotates.
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return undefined;
    const reclamp = () => {
      const current = transformRef.current;
      if (current.scale <= 1.001 && minZoom >= 1) {
        captureBaseSize();
        return;
      }
      const { stage, content } = measureGeometry();
      const clamped = clampPanOffset({ x: current.x, y: current.y }, current.scale, stage, content);
      if (clamped.x !== current.x || clamped.y !== current.y) {
        commitTransform({ scale: current.scale, x: clamped.x, y: clamped.y }, false);
      }
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reclamp) : null;
    observer?.observe(stageEl);
    window.addEventListener('resize', reclamp);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', reclamp);
    };
  }, [captureBaseSize, commitTransform, measureGeometry, minZoom]);

  // Non-passive wheel & touchmove listeners: ensures crisp wheel zoom without passive warnings
  // and blocks Safari/mobile rubber-band page scroll underneath the zoomed canvas.
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return undefined;

    function onWheel(event: globalThis.WheelEvent) {
      event.preventDefault();
      const current = transformRef.current;
      const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
      const targetScale = current.scale * factor;
      const { stage, content } = measureGeometry();
      const next = zoomAroundPoint(
        current,
        targetScale,
        { x: event.clientX, y: event.clientY },
        stage,
        content,
        minZoom,
        maxZoom,
      );
      commitTransform(next, false);
    }

    function onTouchMove(event: globalThis.TouchEvent) {
      if (event.cancelable) event.preventDefault();
    }

    stageEl.addEventListener('wheel', onWheel, { passive: false });
    stageEl.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', onWheel);
      stageEl.removeEventListener('touchmove', onTouchMove);
    };
  }, [commitTransform, maxZoom, measureGeometry, minZoom]);

  // Keyboard shortcuts (`+`, `=`, `-`, `_`, `0`) scoped inside the enclosing dialog.
  useEffect(() => {
    const host: HTMLElement | null = stageRef.current?.closest('dialog') ?? stageRef.current;
    if (!host) return undefined;

    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.target instanceof HTMLElement && event.target.closest(PREVIEW_EDITABLE_SELECTOR)) return;

      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        stepZoom(1);
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        stepZoom(-1);
      } else if (event.key === '0') {
        event.preventDefault();
        resetView();
      }
    }

    host.addEventListener('keydown', onKeyDown);
    return () => host.removeEventListener('keydown', onKeyDown);
  }, [resetView, stepZoom]);

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events or detached pointers may reject capture; gesture state still works.
    }
    const session = gestureRef.current;
    const point = { x: event.clientX, y: event.clientY };
    session.pointers.set(event.pointerId, point);

    if (session.pointers.size === 1) {
      session.wasMultiTouch = false;
      session.pinchStart = null;
      session.panStart = {
        pointerId: event.pointerId,
        client: point,
        origin: { x: transformRef.current.x, y: transformRef.current.y },
        moved: false,
      };
      if (transformRef.current.scale > 1.001 || minZoom < 1) {
        setGesturing(true);
        setAnimating(false);
      }
    } else if (session.pointers.size >= 2) {
      session.wasMultiTouch = true;
      session.panStart = null;
      const pair = pointerPairMetrics(session.pointers);
      if (pair) {
        session.pinchStart = {
          mid: pair.mid,
          dist: Math.max(1, pair.dist),
          transform: { ...transformRef.current },
        };
      }
      setGesturing(true);
      setAnimating(false);
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const session = gestureRef.current;
    if (!session.pointers.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    session.pointers.set(event.pointerId, point);

    if (session.pointers.size >= 2 && session.pinchStart) {
      const pair = pointerPairMetrics(session.pointers);
      if (!pair) return;
      const { stage, content } = measureGeometry();
      const next = computePinchTransform(
        session.pinchStart.transform,
        session.pinchStart.mid,
        session.pinchStart.dist,
        pair.mid,
        pair.dist,
        stage,
        content,
        minZoom,
        maxZoom,
      );
      commitTransform(next, false);
      return;
    }

    if (session.pointers.size === 1 && session.panStart && session.panStart.pointerId === event.pointerId) {
      const dx = point.x - session.panStart.client.x;
      const dy = point.y - session.panStart.client.y;
      if (Math.hypot(dx, dy) > TAP_SLOP_PX) {
        session.panStart.moved = true;
      }
      const current = transformRef.current;
      if (current.scale <= 1.001 && minZoom >= 1) return;
      const { stage, content } = measureGeometry();
      const raw = { x: session.panStart.origin.x + dx, y: session.panStart.origin.y + dy };
      const clamped = minZoom >= 1 ? clampPanOffset(raw, current.scale, stage, content) : raw;
      commitTransform({ scale: current.scale, x: clamped.x, y: clamped.y }, false);
    }
  }

  function handlePointerEnd(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const session = gestureRef.current;
    if (!session.pointers.has(event.pointerId)) return;
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Synthetic events in tests may not hold native pointer capture.
    }

    const finishedPan = session.panStart && session.panStart.pointerId === event.pointerId ? session.panStart : null;
    session.pointers.delete(event.pointerId);

    if (session.pointers.size === 1) {
      // Smooth handoff from 2-finger pinch to remaining single-finger pan without visual jump.
      session.pinchStart = null;
      const [remainingId, remainingPoint] = [...session.pointers.entries()][0]!;
      session.panStart = {
        pointerId: remainingId,
        client: remainingPoint,
        origin: { x: transformRef.current.x, y: transformRef.current.y },
        moved: true,
      };
      return;
    }

    if (session.pointers.size === 0) {
      session.pinchStart = null;
      session.panStart = null;
      setGesturing(false);

      // Detect touch/pen double-tap reliably even with `touch-action: none` disabling browser dblclick.
      if (!cancelled && !session.wasMultiTouch && finishedPan && !finishedPan.moved && event.pointerType !== 'mouse') {
        const now = Date.now();
        const point = { x: event.clientX, y: event.clientY };
        const prev = session.lastTap;
        if (prev && now - prev.at <= DOUBLE_TAP_MAX_MS && Math.hypot(point.x - prev.point.x, point.y - prev.point.y) <= DOUBLE_TAP_MAX_DIST) {
          session.lastTap = null;
          session.lastDoubleTapHandledAt = now;
          triggerDoubleZoom(point);
        } else {
          session.lastTap = { at: now, point };
        }
      }
    }
  }

  function handleDoubleClick(event: MouseEvent<HTMLDivElement>) {
    // Avoid double-firing if touch double-tap already toggled zoom milliseconds earlier.
    if (Date.now() - gestureRef.current.lastDoubleTapHandledAt < 400) return;
    triggerDoubleZoom({ x: event.clientX, y: event.clientY });
  }

  const scalePct = `${Math.round(transform.scale * 100)}%`;
  const isZoomed = transform.scale > 1.001;
  const atMin = transform.scale <= minZoom + 0.01;
  const atMax = transform.scale >= maxZoom - 0.01;
  // Once a zoom gesture or transition settles on a raster image, render the `<img>` at its
  // exact post-zoom layout dimensions so the browser decodes the full source bitmap sharply
  // instead of GPU-upscaling a 1x thumbnail texture.
  const useNativeRaster = Boolean(src && !children && !gesturing && !animating && isZoomed && baseSize);

  return (
    <div
      ref={stageRef}
      data-slot="lightbox-stage"
      data-zoom-scale={transform.scale.toFixed(2)}
      data-pan-x={Math.round(transform.x)}
      data-pan-y={Math.round(transform.y)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => handlePointerEnd(event, false)}
      onPointerCancel={(event) => handlePointerEnd(event, true)}
      onDoubleClick={handleDoubleClick}
      className={cn(
        'v1-lightbox-stage',
        gesturing ? 'cursor-grabbing' : isZoomed ? 'cursor-grab' : 'cursor-zoom-in',
      )}
    >
      <div
        ref={contentRef}
        data-slot="lightbox-transform"
        data-animating={animating ? 'true' : 'false'}
        className="v1-lightbox-transform"
        style={{
          transform: useNativeRaster
            ? `translate(${transform.x}px, ${transform.y}px)`
            : `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
          ...(useNativeRaster ? { maxWidth: 'none', maxHeight: 'none' } : {}),
        }}
      >
        {children ?? (
          <img
            ref={imgRef}
            src={src}
            alt={alt ?? ''}
            decoding="async"
            draggable={false}
            onLoad={captureBaseSize}
            onError={onImageError}
            className="v1-lightbox-img"
            style={useNativeRaster && baseSize ? {
              width: `${baseSize.width * transform.scale}px`,
              height: `${baseSize.height * transform.scale}px`,
              maxWidth: 'none',
              maxHeight: 'none',
            } : undefined}
          />
        )}
      </div>

      {/* Floating dark translucent bottom control pill (touch hit targets >= 40px) */}
      <div
        className="v1-lightbox-dock"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <div
          role="toolbar"
          data-slot="lightbox-toolbar"
          aria-label={t('proj.preview.zoomToolbarAria')}
          className="v1-lightbox-toolbar"
        >
          <button
            type="button"
            className="v1-lightbox-btn"
            aria-label={t('proj.preview.zoomOut')}
            title={t('proj.preview.zoomOut')}
            disabled={atMin}
            onClick={() => stepZoom(-1)}
          >
            <Minus className="size-4" aria-hidden="true" />
          </button>

          <span
            data-slot="lightbox-zoom-level"
            aria-live="polite"
            aria-atomic="true"
            className="v1-lightbox-readout"
          >
            {scalePct}
          </span>

          <button
            type="button"
            className="v1-lightbox-btn"
            aria-label={t('proj.preview.zoomIn')}
            title={t('proj.preview.zoomIn')}
            disabled={atMax}
            onClick={() => stepZoom(1)}
          >
            <Plus className="size-4" aria-hidden="true" />
          </button>

          <span aria-hidden="true" className="v1-lightbox-sep" />

          <button
            type="button"
            className="v1-lightbox-btn"
            aria-label={t('proj.preview.resetZoomAria')}
            title={t('proj.preview.resetZoomTitle')}
            onClick={resetView}
          >
            {isZoomed ? (
              <RotateCcw className="size-4" aria-hidden="true" />
            ) : (
              <Maximize className="size-4" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">{t('proj.preview.reset')}</span>
          </button>

          {src ? (
            <>
              <a
                href={src}
                target="_blank"
                rel="noopener noreferrer"
                className="v1-lightbox-btn"
                aria-label={t('proj.preview.openOriginalNewTab')}
                title={t('proj.preview.openOriginalNewTab')}
              >
                <ExternalLink className="size-4" aria-hidden="true" />
                <span className="hidden sm:inline">{t('proj.preview.openOriginalNewTab')}</span>
              </a>

              <a
                href={src}
                download
                className="v1-lightbox-btn"
                aria-label={t('proj.preview.downloadOriginal')}
                title={t('proj.preview.downloadOriginal')}
              >
                <Download className="size-4" aria-hidden="true" />
                <span className="hidden sm:inline">{t('proj.preview.downloadOriginal')}</span>
              </a>
            </>
          ) : extraActions}
        </div>

        <span className="v1-lightbox-hint">{t('proj.preview.panZoomHint')}</span>
      </div>
    </div>
  );
}

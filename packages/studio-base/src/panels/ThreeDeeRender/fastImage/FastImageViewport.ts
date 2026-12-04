// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers JS #private to WeakMap lookups; TS private compiles to direct V8 hidden-class slots on hot render paths. */

import type { SegmentationImageMetadata } from "@foxglove/studio-base/segmentation/imageSource";
import type { NativeImageView } from "@foxglove/studio-base/segmentation/nativeImageTransform";
import { palette } from "@foxglove/theme";

import { AnnotationOverlay2D } from "./AnnotationOverlay2D";
import { ImageViewTransform } from "./ImageViewTransform";
import { type CompositeSource, getSharedImageCompositor } from "./SharedImageCompositor";
import type {
  FastImageFrameMeta,
  FastImageInputFrame,
  FastImageViewSettings,
  FastImageViewportCallbacks,
  IFastImageViewport,
  NormalizedAnnotations,
  ParticipantViewportState,
} from "./types";
import { stringToRgba } from "../color";
import { INITIAL_BRIGHTNESS, INITIAL_CONTRAST } from "../renderables/ImageMode/constants";
import { clampBrightness, clampContrast } from "../renderables/ImageMode/utils";
import type { CameraInfo } from "../ros";

const DEFAULT_SETTINGS: FastImageViewSettings = {
  rotation: 0,
  flipHorizontal: false,
  flipVertical: false,
  brightness: INITIAL_BRIGHTNESS,
  contrast: INITIAL_CONTRAST,
  backgroundColor: undefined,
  colorScheme: "dark",
  synchronize: false,
};

const WHEEL_DELTA_CLAMP = 30;
const WHEEL_ZOOM_STEP = 0.01;
const DRAG_CLICK_THRESHOLD_PX = 4;
const ADAPTIVE_DPR_PANEL_THRESHOLD = 4;
const ADAPTIVE_DPR_SPEED_THRESHOLD = 1.05;
const ADAPTIVE_DPR_ZOOM_THRESHOLD = 1.5;
const HERO_AREA_THRESHOLD = 640 * 480;

const LIGHT_DEFAULT_BG = palette.light.background?.default ?? "#f5f5f7";
const DARK_DEFAULT_BG = palette.dark.background?.default ?? "#121217";

type IntersectionState = "intersecting" | "hidden";
type IntersectionCallback = (state: IntersectionState) => void;
type ResizeCallback = (width: number, height: number) => void;

let sharedIntersectionObserver: IntersectionObserver | undefined;
const intersectionCallbacks = new Map<Element, IntersectionCallback>();

function observeIntersection(element: Element, callback: IntersectionCallback): () => void {
  if (typeof IntersectionObserver === "undefined") {
    return () => {};
  }
  sharedIntersectionObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const cb = intersectionCallbacks.get(entry.target);
        cb?.(entry.isIntersecting ? "intersecting" : "hidden");
      }
    },
    { threshold: 0 },
  );
  intersectionCallbacks.set(element, callback);
  sharedIntersectionObserver.observe(element);
  return () => {
    intersectionCallbacks.delete(element);
    sharedIntersectionObserver?.unobserve(element);
    if (intersectionCallbacks.size === 0) {
      sharedIntersectionObserver?.disconnect();
      sharedIntersectionObserver = undefined;
    }
  };
}

let sharedResizeObserver: ResizeObserver | undefined;
const resizeCallbacks = new Map<Element, ResizeCallback>();

function observeResize(element: Element, callback: ResizeCallback): () => void {
  if (typeof ResizeObserver === "undefined") {
    return () => {};
  }
  sharedResizeObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const cb = resizeCallbacks.get(entry.target);
      if (!cb) {
        continue;
      }
      const rect = entry.contentRect;
      cb(rect.width, rect.height);
    }
  });
  resizeCallbacks.set(element, callback);
  sharedResizeObserver.observe(element);
  return () => {
    resizeCallbacks.delete(element);
    sharedResizeObserver?.unobserve(element);
    if (resizeCallbacks.size === 0) {
      sharedResizeObserver?.disconnect();
      sharedResizeObserver = undefined;
    }
  };
}

function isVideoFrame(source: unknown): source is VideoFrame {
  return typeof VideoFrame !== "undefined" && source instanceof VideoFrame;
}

function isImageData(source: unknown): source is ImageData {
  return typeof ImageData !== "undefined" && source instanceof ImageData;
}

function getSourceDimensions(source: CompositeSource | HTMLCanvasElement): {
  width: number;
  height: number;
} {
  if (isVideoFrame(source)) {
    const w = source.displayWidth > 0 ? source.displayWidth : source.codedWidth;
    const h = source.displayHeight > 0 ? source.displayHeight : source.codedHeight;
    return { width: w, height: h };
  }
  return { width: source.width, height: source.height };
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

function resolveBackgroundCss(settings: FastImageViewSettings): string {
  if (settings.backgroundColor != undefined && settings.backgroundColor.trim().length > 0) {
    return settings.backgroundColor;
  }
  return settings.colorScheme === "light" ? LIGHT_DEFAULT_BG : DARK_DEFAULT_BG;
}

function resolveBackgroundRgba(settings: FastImageViewSettings): [number, number, number, number] {
  const css = resolveBackgroundCss(settings);
  const parsed = stringToRgba({ r: 0, g: 0, b: 0, a: 1 }, css);
  return [parsed.r, parsed.g, parsed.b, 1];
}

function closeSafe(resource: VideoFrame | ImageBitmap): void {
  try {
    resource.close();
  } catch {
    // Already closed or detached
  }
}

/**
 * Tier 1 (Zero-WebGL Canvas2D) + Tier 2 (Shared single-GPU compositor) Image Panel Viewport.
 *
 * - Scales to 32-64 simultaneous camera panels with 0 per-panel WebGL contexts.
 * - Strictly honors borrowed-frame zero-pinning discipline: never closes borrowed VideoFrames,
 *   immediately closes owned VideoFrames during playback, and retains at most 1 frame when paused.
 * - Uses display-size + adaptive DPR backing store (caps DPR to 1.0 during multi-camera / >1x
 *   playback and snaps instantaneously to full Retina DPR on pause or zoom > 1.5x).
 * - Decouples Layer 1 annotations into a dirty-flagged 2D overlay with analytical hit-testing.
 */
export class FastImageViewport implements IFastImageViewport {
  private readonly callbacks: FastImageViewportCallbacks;
  private readonly transform = new ImageViewTransform();
  private readonly overlay = new AnnotationOverlay2D();

  private wrapper: HTMLDivElement | undefined;
  private canvas: HTMLCanvasElement | undefined;
  private ctx: CanvasRenderingContext2D | undefined;
  private imageDataStagingCanvas: HTMLCanvasElement | undefined;
  private imageDataStagingCtx: CanvasRenderingContext2D | undefined;

  private settings: FastImageViewSettings = DEFAULT_SETTINGS;
  private bgCss: string = DARK_DEFAULT_BG;
  private bgRgba: [number, number, number, number] = resolveBackgroundRgba(DEFAULT_SETTINGS);

  private cssWidth = 0;
  private cssHeight = 0;
  private rawDpr = 1;
  private isIntersecting = true;
  private tabVisible = true;
  private lastViewportState: ParticipantViewportState | undefined;

  private isPlaying = false;
  private activePanelCount = 1;
  private playbackSpeed = 1;
  private pickingEnabled = false;

  private retainedFrame: FastImageInputFrame | undefined;
  private displayedMeta: FastImageFrameMeta | undefined;
  private frameCounter = 0;
  private decodedIdentityFrame = -1;
  private decodedIdentity: object | undefined;
  private lastSourceWidth = 0;
  private lastSourceHeight = 0;
  private captureBlocked = false;

  // Cached Tier-1 steady-state draw plan (0 allocations per VideoFrame blit)
  private cachedEffectiveDpr = 1;
  private cachedNeedsTier2 = false;
  private cachedPlanVersion = -1;
  private cachedPlanCssW = -1;
  private cachedPlanCssH = -1;
  private cachedPlanSrcW = -1;
  private cachedPlanSrcH = -1;
  private cachedPlanEffectiveDpr = -1;
  private cachedBackingW = 0;
  private cachedBackingH = 0;
  private cachedMatA = 1;
  private cachedMatB = 0;
  private cachedMatC = 0;
  private cachedMatD = 1;
  private cachedMatE = 0;
  private cachedMatF = 0;
  private cachedMatValid = false;
  private cachedNeedsBgClear = true;

  private unobserveIntersection: (() => void) | undefined;
  private unobserveResize: (() => void) | undefined;
  private disposed = false;

  // Interactive drag state
  private isDragging = false;
  private dragMoved = false;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragStartPanX = 0;
  private dragStartPanY = 0;

  public constructor(callbacks: FastImageViewportCallbacks = {}) {
    this.callbacks = callbacks;
    this.rawDpr = this.readDevicePixelRatio();
    this.cachedEffectiveDpr = this.rawDpr;
  }

  public mount(container: HTMLElement): void {
    if (this.disposed) {
      return;
    }
    if (this.wrapper) {
      if (this.wrapper.parentElement !== container) {
        container.appendChild(this.wrapper);
      }
      return;
    }

    const wrapper = document.createElement("div");
    wrapper.style.position = "relative";
    wrapper.style.width = "100%";
    wrapper.style.height = "100%";
    wrapper.style.overflow = "hidden";
    wrapper.style.userSelect = "none";
    wrapper.style.touchAction = "none";

    const canvas = document.createElement("canvas");
    canvas.style.position = "absolute";
    canvas.style.inset = "0";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    wrapper.appendChild(canvas);

    this.overlay.mount(wrapper);
    container.appendChild(wrapper);

    this.wrapper = wrapper;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true }) ?? undefined;

    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("mousedown", this.onMouseDown);
    canvas.addEventListener("click", this.onClick);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onDocumentVisibilityChange);
    }

    // Read initial layout dimensions immediately if already laid out.
    const rect = wrapper.getBoundingClientRect();
    const initW = rect.width > 0 ? rect.width : container.clientWidth;
    const initH = rect.height > 0 ? rect.height : container.clientHeight;
    this.updateSize(initW, initH);

    this.unobserveIntersection = observeIntersection(wrapper, (state) => {
      const isIntersecting = state === "intersecting";
      if (this.isIntersecting !== isIntersecting) {
        this.isIntersecting = isIntersecting;
        this.emitViewportStateIfChanged();
      }
    });
    this.unobserveResize = observeResize(wrapper, (width, height) => {
      this.updateSize(width, height);
    });

    this.emitViewportStateIfChanged();
    this.paintBackground();
    this.renderOverlayIfDirty();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopDragListeners();

    this.unobserveIntersection?.();
    this.unobserveIntersection = undefined;
    this.unobserveResize?.();
    this.unobserveResize = undefined;

    if (this.canvas) {
      this.canvas.removeEventListener("wheel", this.onWheel);
      this.canvas.removeEventListener("mousedown", this.onMouseDown);
      this.canvas.removeEventListener("click", this.onClick);
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onDocumentVisibilityChange);
    }

    this.releaseRetainedFrame();
    this.overlay.dispose();

    if (this.imageDataStagingCanvas) {
      this.imageDataStagingCanvas.width = 0;
      this.imageDataStagingCanvas.height = 0;
      this.imageDataStagingCanvas = undefined;
      this.imageDataStagingCtx = undefined;
    }

    this.wrapper?.remove();
    this.wrapper = undefined;
    this.canvas = undefined;
    this.ctx = undefined;
    this.displayedMeta = undefined;
    this.decodedIdentity = undefined;
    this.decodedIdentityFrame = -1;
    this.lastViewportState = undefined;
    this.invalidateDrawPlan();
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setTabVisible(visible: boolean): void {
    if (this.tabVisible === visible) {
      return;
    }
    this.tabVisible = visible;
    this.emitViewportStateIfChanged();
  }

  public setSettings(settings: FastImageViewSettings): void {
    const prev = this.settings;
    const prevModified = this.transform.hasModifiedView();
    this.settings = settings;
    this.bgCss = resolveBackgroundCss(settings);
    this.bgRgba = resolveBackgroundRgba(settings);

    let changed =
      prev.brightness !== settings.brightness ||
      prev.contrast !== settings.contrast ||
      prev.backgroundColor !== settings.backgroundColor ||
      prev.colorScheme !== settings.colorScheme;

    if (this.transform.setRotation(settings.rotation)) {
      changed = true;
    }
    if (this.transform.setFlipHorizontal(settings.flipHorizontal)) {
      changed = true;
    }
    if (this.transform.setFlipVertical(settings.flipVertical)) {
      changed = true;
    }

    const nextModified = this.transform.hasModifiedView();
    if (prevModified !== nextModified) {
      this.callbacks.onViewModifiedChange?.(nextModified);
    }

    this.cachedNeedsTier2 = this.needsTier2Compositor();
    this.cachedEffectiveDpr = this.computeEffectiveDpr();
    if (changed) {
      this.invalidateDrawPlan();
      this.redrawRetainedOrBackground();
    }
  }

  public setCameraInfo(info: CameraInfo | undefined): void {
    if (this.transform.setCameraInfo(info)) {
      this.cachedNeedsTier2 = this.needsTier2Compositor();
      this.invalidateDrawPlan();
      this.redrawRetainedOrBackground();
    }
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setPlaybackActive(isPlaying: boolean, activePanelCount: number, speed: number): void {
    const prevDpr = this.cachedEffectiveDpr;
    const wasPlaying = this.isPlaying;

    this.isPlaying = isPlaying;
    this.activePanelCount = Math.max(1, activePanelCount);
    this.playbackSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;

    // Entering playback: never pin a hardware VideoFrame surface across frames.
    if (isPlaying && !wasPlaying && this.retainedFrame?.kind === "video-frame") {
      this.releaseRetainedFrame();
    }

    const nextDpr = this.computeEffectiveDpr();
    this.cachedEffectiveDpr = nextDpr;
    if (nextDpr !== prevDpr) {
      this.invalidateDrawPlan();
      this.redrawRetainedOrBackground();
    }
  }

  public presentFrame(input: FastImageInputFrame, meta: FastImageFrameMeta): void {
    if (this.disposed) {
      if (input.kind === "video-frame" && !input.borrowed) {
        closeSafe(input.frame);
      } else if (input.kind === "bitmap") {
        closeSafe(input.bitmap);
      }
      return;
    }

    // Ultra-fast steady-state Tier-1 borrowed VideoFrame path: 0 object allocations,
    // 0 DOM reads, and 2 native Canvas2D calls (setTransform + drawImage) when full-bleed.
    if (
      input.kind === "video-frame" &&
      input.borrowed &&
      !this.cachedNeedsTier2 &&
      this.ctx != undefined &&
      this.cssWidth > 0 &&
      this.cssHeight > 0 &&
      input.width === this.lastSourceWidth &&
      input.height === this.lastSourceHeight &&
      this.cachedMatValid &&
      this.cachedPlanVersion === this.transform.getVersion() &&
      this.cachedPlanCssW === this.cssWidth &&
      this.cachedPlanCssH === this.cssHeight &&
      this.cachedPlanSrcW === input.width &&
      this.cachedPlanSrcH === input.height &&
      this.cachedPlanEffectiveDpr === this.cachedEffectiveDpr
    ) {
      this.displayedMeta = meta;
      this.frameCounter++;
      this.captureBlocked = false;
      if (this.retainedFrame != undefined) {
        this.releaseRetainedFrame();
      }
      const ctx = this.ctx;
      if (this.cachedNeedsBgClear) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = this.bgCss;
        ctx.fillRect(0, 0, this.cachedBackingW, this.cachedBackingH);
      }
      ctx.setTransform(
        this.cachedMatA,
        this.cachedMatB,
        this.cachedMatC,
        this.cachedMatD,
        this.cachedMatE,
        this.cachedMatF,
      );
      ctx.drawImage(input.frame, 0, 0);
      if (this.overlay.hasActiveContent()) {
        this.overlay.renderIfDirty(
          this.transform,
          this.cssWidth,
          this.cssHeight,
          this.cachedEffectiveDpr,
        );
      }
      this.callbacks.onFramePresented?.();
      return;
    }

    this.lastSourceWidth = input.width;
    this.lastSourceHeight = input.height;
    this.displayedMeta = meta;
    this.frameCounter++;
    this.captureBlocked = false;

    this.transform.setImageDimensions(input.width, input.height);

    // Draw synchronously while borrowed VideoFrame is valid.
    this.drawInputFrame(input);
    this.renderOverlayIfDirty();

    // Enforce borrowed-frame zero-pinning lifecycle discipline.
    if (input.kind === "video-frame") {
      if (input.borrowed) {
        // Coordinator owns borrowed frame lifetime; never close or retain it.
        this.releaseRetainedFrame();
      } else if (this.isPlaying) {
        // Unmanaged/owned VideoFrame during playback: release immediately post-draw.
        this.releaseRetainedFrame();
        closeSafe(input.frame);
      } else {
        // Paused: retain at most 1 frame for crisp pan/zoom/resize/export.
        this.replaceRetainedFrame(input);
      }
    } else {
      // ImageBitmap / ImageData: replace previously retained frame (closing prior bitmap).
      this.replaceRetainedFrame(input);
    }

    this.callbacks.onFramePresented?.();
  }

  public clearDisplay(): void {
    this.releaseRetainedFrame();
    this.displayedMeta = undefined;
    this.decodedIdentity = undefined;
    this.decodedIdentityFrame = -1;
    this.lastSourceWidth = 0;
    this.lastSourceHeight = 0;
    this.captureBlocked = false;
    this.invalidateDrawPlan();
    this.paintBackground();
    this.renderOverlayIfDirty();
  }

  public invalidateForSeek(): void {
    this.captureBlocked = true;
    this.releaseRetainedFrame();
  }

  public setAnnotations(annotationsByTopic: ReadonlyMap<string, NormalizedAnnotations>): void {
    if (this.overlay.setAnnotations(annotationsByTopic)) {
      this.renderOverlayIfDirty();
    }
  }

  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setPickingEnabled(enabled: boolean): void {
    this.pickingEnabled = enabled;
  }

  public resetView(): void {
    const prevModified = this.transform.hasModifiedView();
    if (!this.transform.resetModifications()) {
      return;
    }
    this.cachedEffectiveDpr = this.computeEffectiveDpr();
    this.invalidateDrawPlan();
    if (prevModified !== this.transform.hasModifiedView()) {
      this.callbacks.onViewModifiedChange?.(false);
    }
    this.redrawRetainedOrBackground();
  }

  public zoomAt(ratio: number, canvasX: number, canvasY: number): void {
    const prevModified = this.transform.hasModifiedView();
    if (!this.transform.zoomAt(ratio, canvasX, canvasY)) {
      return;
    }
    this.cachedEffectiveDpr = this.computeEffectiveDpr();
    this.invalidateDrawPlan();
    const nextModified = this.transform.hasModifiedView();
    if (prevModified !== nextModified) {
      this.callbacks.onViewModifiedChange?.(nextModified);
    }
    this.redrawRetainedOrBackground();
  }

  public panBy(dx: number, dy: number): void {
    const prevModified = this.transform.hasModifiedView();
    if (!this.transform.panBy(dx, dy)) {
      return;
    }
    this.invalidateDrawPlan();
    const nextModified = this.transform.hasModifiedView();
    if (prevModified !== nextModified) {
      this.callbacks.onViewModifiedChange?.(nextModified);
    }
    this.redrawRetainedOrBackground();
  }

  public hasModifiedView(): boolean {
    return this.transform.hasModifiedView();
  }

  public getCanvasElement(): HTMLCanvasElement | undefined {
    return this.canvas;
  }

  public getNativeImageView(): NativeImageView | undefined {
    return this.transform.getNativeImageView();
  }

  public getDisplayedMetadata(): SegmentationImageMetadata | undefined {
    if (
      this.captureBlocked ||
      !this.displayedMeta ||
      this.lastSourceWidth <= 0 ||
      this.lastSourceHeight <= 0
    ) {
      return undefined;
    }
    if (this.decodedIdentityFrame !== this.frameCounter || this.decodedIdentity == undefined) {
      this.decodedIdentity = {};
      this.decodedIdentityFrame = this.frameCounter;
    }
    return {
      nativeView: this.transform.getNativeImageView(),
      imageWidth: this.lastSourceWidth,
      imageHeight: this.lastSourceHeight,
      topic: this.displayedMeta.topic,
      timestamp: this.displayedMeta.timestamp,
      receiveTime: this.displayedMeta.receiveTime,
      decodedIdentity: this.decodedIdentity,
    };
  }

  public async exportPngBlob(frameOverride?: VideoFrame | ImageBitmap | ImageData): Promise<Blob> {
    const rawSource = frameOverride ?? this.getRetainedCompositeSource();
    if (rawSource) {
      const { width: imageWidth, height: imageHeight } = getSourceDimensions(rawSource);
      if (imageWidth <= 0 || imageHeight <= 0) {
        throw new Error("Cannot export empty image frame");
      }
      const { rotation, flipHorizontal, flipVertical } = this.settings;
      const width = rotation === 90 || rotation === 270 ? imageHeight : imageWidth;
      const height = rotation === 90 || rotation === 270 ? imageWidth : imageHeight;

      const outCanvas = document.createElement("canvas");
      outCanvas.width = width;
      outCanvas.height = height;
      const ctx = outCanvas.getContext("2d");
      if (!ctx) {
        throw new Error("Unable to create 2D rendering context for image export");
      }

      const drawable = this.toDrawableSource(rawSource, imageWidth, imageHeight);
      if (!drawable) {
        throw new Error("Unable to stage image data for PNG export");
      }

      // Apply exact orientation transform matching ImageMode download callback.
      ctx.translate(width / 2, height / 2);
      ctx.scale(flipHorizontal ? -1 : 1, flipVertical ? -1 : 1);
      ctx.rotate((rotation / 180) * Math.PI);
      ctx.translate(-imageWidth / 2, -imageHeight / 2);
      ctx.drawImage(drawable, 0, 0);

      return await canvasToPngBlob(outCanvas, width, height);
    }

    if (this.canvas && this.canvas.width > 0 && this.canvas.height > 0) {
      return await canvasToPngBlob(this.canvas, this.canvas.width, this.canvas.height);
    }

    throw new Error("No displayed image frame available for export");
  }

  public encodeDataUrlSync(frameOverride?: VideoFrame | ImageBitmap | ImageData): string {
    const rawSource = frameOverride ?? this.getRetainedCompositeSource();
    if (rawSource) {
      const { width, height } = getSourceDimensions(rawSource);
      if (width <= 0 || height <= 0) {
        return "";
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return "";
      }
      if (isImageData(rawSource)) {
        ctx.putImageData(rawSource, 0, 0);
      } else {
        ctx.drawImage(rawSource, 0, 0);
      }
      return canvas.toDataURL("image/png");
    }

    if (this.canvas && this.canvas.width > 0 && this.canvas.height > 0) {
      return this.canvas.toDataURL("image/png");
    }

    return "";
  }

  /** Exposed for diagnostics and unit tests to inspect backing store dimensions / effective DPR. */
  public getEffectiveDpr(): number {
    this.cachedEffectiveDpr = this.computeEffectiveDpr();
    return this.cachedEffectiveDpr;
  }

  private invalidateDrawPlan(): void {
    this.cachedMatValid = false;
    this.cachedPlanVersion = -1;
  }

  private readDevicePixelRatio(): number {
    if (typeof window === "undefined") {
      return 1;
    }
    const dpr = window.devicePixelRatio;
    return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  }

  private computeEffectiveDpr(): number {
    this.rawDpr = this.readDevicePixelRatio();
    const shouldThrottleDpr =
      this.isPlaying &&
      (this.activePanelCount > ADAPTIVE_DPR_PANEL_THRESHOLD ||
        this.playbackSpeed > ADAPTIVE_DPR_SPEED_THRESHOLD) &&
      this.transform.getUserZoom() <= ADAPTIVE_DPR_ZOOM_THRESHOLD;
    return shouldThrottleDpr ? Math.min(this.rawDpr, 1.0) : this.rawDpr;
  }

  private computeBackingStoreSize(
    sourceWidth: number,
    sourceHeight: number,
  ): { width: number; height: number } {
    const cssW = this.cssWidth;
    const cssH = this.cssHeight;
    if (cssW <= 0 || cssH <= 0) {
      return { width: 0, height: 0 };
    }
    const effectiveDpr = this.computeEffectiveDpr();
    this.cachedEffectiveDpr = effectiveDpr;
    const targetW = Math.max(1, Math.ceil(cssW * effectiveDpr));
    const targetH = Math.max(1, Math.ceil(cssH * effectiveDpr));

    if (sourceWidth <= 0 || sourceHeight <= 0) {
      return { width: targetW, height: targetH };
    }

    const rotated = this.settings.rotation === 90 || this.settings.rotation === 270;
    const orientedSrcW = rotated ? sourceHeight : sourceWidth;
    const orientedSrcH = rotated ? sourceWidth : sourceHeight;

    // When zoomed in past threshold, allow full display*effectiveDpr for crisp pixel edges.
    // Otherwise cap backing density so the aspect-fitted image preserves 1:1 native source
    // pixels without downsampling pillarboxed/letterboxed frames or over-rendering 4K tiles.
    const backingScale =
      this.transform.getUserZoom() > ADAPTIVE_DPR_ZOOM_THRESHOLD
        ? effectiveDpr
        : Math.min(effectiveDpr, Math.max(orientedSrcW / cssW, orientedSrcH / cssH));
    return {
      width: Math.max(1, Math.min(targetW, Math.ceil(cssW * backingScale))),
      height: Math.max(1, Math.min(targetH, Math.ceil(cssH * backingScale))),
    };
  }

  private syncBackingStore(
    sourceWidth: number,
    sourceHeight: number,
  ): { width: number; height: number } {
    const canvas = this.canvas;
    if (!canvas) {
      return { width: 0, height: 0 };
    }
    const desired = this.computeBackingStoreSize(sourceWidth, sourceHeight);
    if (desired.width <= 0 || desired.height <= 0) {
      return desired;
    }
    if (canvas.width !== desired.width || canvas.height !== desired.height) {
      canvas.width = desired.width;
      canvas.height = desired.height;
    }
    return desired;
  }

  private needsTier2Compositor(): boolean {
    return (
      this.transform.hasDistortion() ||
      this.settings.brightness !== INITIAL_BRIGHTNESS ||
      this.settings.contrast !== INITIAL_CONTRAST
    );
  }

  private ensureTier1DrawPlan(sourceWidth: number, sourceHeight: number): boolean {
    const version = this.transform.getVersion();
    if (
      this.cachedMatValid &&
      this.cachedPlanVersion === version &&
      this.cachedPlanCssW === this.cssWidth &&
      this.cachedPlanCssH === this.cssHeight &&
      this.cachedPlanSrcW === sourceWidth &&
      this.cachedPlanSrcH === sourceHeight &&
      this.cachedPlanEffectiveDpr === this.cachedEffectiveDpr
    ) {
      return true;
    }

    const { width: backingW, height: backingH } = this.syncBackingStore(sourceWidth, sourceHeight);
    if (backingW <= 0 || backingH <= 0) {
      this.cachedMatValid = false;
      return false;
    }

    const matrix = this.transform.getAffineMatrix(sourceWidth, sourceHeight);
    if (!matrix) {
      this.cachedMatValid = false;
      return false;
    }

    const scaleX = backingW / this.cssWidth;
    const scaleY = backingH / this.cssHeight;
    const a = matrix[0] * scaleX;
    const b = matrix[1] * scaleY;
    const c = matrix[2] * scaleX;
    const d = matrix[3] * scaleY;
    const e = matrix[4] * scaleX;
    const f = matrix[5] * scaleY;

    // Check whether the opaque source rectangle covers 100% of the backing store (0 letterbox bars).
    const c0x = e;
    const c0y = f;
    const c1x = a * sourceWidth + e;
    const c1y = b * sourceWidth + f;
    const c2x = c * sourceHeight + e;
    const c2y = d * sourceHeight + f;
    const c3x = a * sourceWidth + c * sourceHeight + e;
    const c3y = b * sourceWidth + d * sourceHeight + f;
    const minX = Math.min(c0x, c1x, c2x, c3x);
    const maxX = Math.max(c0x, c1x, c2x, c3x);
    const minY = Math.min(c0y, c1y, c2y, c3y);
    const maxY = Math.max(c0y, c1y, c2y, c3y);

    this.cachedBackingW = backingW;
    this.cachedBackingH = backingH;
    this.cachedMatA = a;
    this.cachedMatB = b;
    this.cachedMatC = c;
    this.cachedMatD = d;
    this.cachedMatE = e;
    this.cachedMatF = f;
    this.cachedNeedsBgClear = !(minX <= 0 && minY <= 0 && maxX >= backingW && maxY >= backingH);
    this.cachedPlanVersion = version;
    this.cachedPlanCssW = this.cssWidth;
    this.cachedPlanCssH = this.cssHeight;
    this.cachedPlanSrcW = sourceWidth;
    this.cachedPlanSrcH = sourceHeight;
    this.cachedPlanEffectiveDpr = this.cachedEffectiveDpr;
    this.cachedMatValid = true;
    return true;
  }

  private drawInputFrame(input: FastImageInputFrame): void {
    const ctx = this.ctx;
    if (!ctx || this.cssWidth <= 0 || this.cssHeight <= 0) {
      return;
    }

    const source = this.extractCompositeSource(input);
    this.cachedNeedsTier2 = this.needsTier2Compositor();

    if (this.cachedNeedsTier2) {
      const { width: backingW, height: backingH } = this.syncBackingStore(
        input.width,
        input.height,
      );
      if (backingW <= 0 || backingH <= 0) {
        return;
      }
      const rendered = getSharedImageCompositor().renderToCanvas2D(
        {
          source,
          sourceWidth: input.width,
          sourceHeight: input.height,
          targetWidth: backingW,
          targetHeight: backingH,
          frustum: this.transform.getFrustum(),
          rotation: this.settings.rotation,
          cameraModel: this.transform.getCameraModel(),
          planeBounds: this.transform.getUndistortedPlaneBounds(),
          brightnessOffset: clampBrightness(this.settings.brightness),
          contrastGain: clampContrast(this.settings.contrast),
          backgroundRgba: this.bgRgba,
        },
        ctx,
      );
      if (rendered) {
        return;
      }
      // Graceful fallback to Tier 1 Canvas2D when WebGL2/WebGPU is unavailable or context lost.
    }

    this.drawTier1Canvas2D(
      ctx,
      source,
      input.width,
      input.height,
      input.kind === "video-frame" ? "opaque" : "alpha",
    );
  }

  private drawTier1Canvas2D(
    ctx: CanvasRenderingContext2D,
    source: CompositeSource,
    sourceWidth: number,
    sourceHeight: number,
    opacity: "opaque" | "alpha",
  ): void {
    if (!this.ensureTier1DrawPlan(sourceWidth, sourceHeight)) {
      return;
    }

    if (this.cachedNeedsBgClear || opacity !== "opaque") {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = this.bgCss;
      ctx.fillRect(0, 0, this.cachedBackingW, this.cachedBackingH);
    }

    const drawable = this.toDrawableSource(source, sourceWidth, sourceHeight);
    if (!drawable) {
      return;
    }

    ctx.setTransform(
      this.cachedMatA,
      this.cachedMatB,
      this.cachedMatC,
      this.cachedMatD,
      this.cachedMatE,
      this.cachedMatF,
    );

    const applyFallbackFilter =
      this.settings.brightness !== INITIAL_BRIGHTNESS ||
      this.settings.contrast !== INITIAL_CONTRAST;
    const prevFilter = applyFallbackFilter ? ctx.filter : undefined;
    if (applyFallbackFilter) {
      const bPct = Math.round((1 + clampBrightness(this.settings.brightness)) * 100);
      const cPct = Math.round(clampContrast(this.settings.contrast) * 100);
      ctx.filter = `brightness(${bPct}%) contrast(${cPct}%)`;
    }

    try {
      ctx.drawImage(drawable, 0, 0);
    } finally {
      if (prevFilter != undefined) {
        ctx.filter = prevFilter;
      }
    }
  }

  private paintBackground(): void {
    const ctx = this.ctx;
    if (!ctx || this.cssWidth <= 0 || this.cssHeight <= 0) {
      return;
    }
    const { width: backingW, height: backingH } = this.syncBackingStore(
      this.lastSourceWidth,
      this.lastSourceHeight,
    );
    if (backingW <= 0 || backingH <= 0) {
      return;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.bgCss;
    ctx.fillRect(0, 0, backingW, backingH);
  }

  private redrawRetainedOrBackground(): void {
    if (this.retainedFrame) {
      this.drawInputFrame(this.retainedFrame);
    } else if (this.displayedMeta != undefined) {
      const borrowed = this.callbacks.borrowPausedFrame?.();
      if (borrowed) {
        try {
          const { width, height } = getSourceDimensions(borrowed.frame);
          if (width > 0 && height > 0) {
            this.drawInputFrame({
              kind: "video-frame",
              frame: borrowed.frame,
              borrowed: true,
              width,
              height,
            });
          }
        } finally {
          borrowed.release();
        }
      }
    } else {
      this.paintBackground();
    }
    this.renderOverlayIfDirty();
  }

  private renderOverlayIfDirty(): void {
    if (this.cssWidth <= 0 || this.cssHeight <= 0 || !this.overlay.hasActiveContent()) {
      return;
    }
    const dpr = this.cachedEffectiveDpr;
    this.overlay.renderIfDirty(this.transform, this.cssWidth, this.cssHeight, dpr);
  }

  private extractCompositeSource(input: FastImageInputFrame): CompositeSource {
    switch (input.kind) {
      case "video-frame":
        return input.frame;
      case "bitmap":
        return input.bitmap;
      case "image-data":
        return input.imageData;
    }
  }

  private getRetainedCompositeSource(): CompositeSource | undefined {
    if (!this.retainedFrame) {
      return undefined;
    }
    return this.extractCompositeSource(this.retainedFrame);
  }

  private toDrawableSource(
    source: CompositeSource,
    width: number,
    height: number,
  ): VideoFrame | ImageBitmap | HTMLCanvasElement | undefined {
    if (!isImageData(source)) {
      return source;
    }
    if (!this.imageDataStagingCanvas) {
      this.imageDataStagingCanvas = document.createElement("canvas");
      this.imageDataStagingCtx = this.imageDataStagingCanvas.getContext("2d") ?? undefined;
    }
    const staging = this.imageDataStagingCanvas;
    const stagingCtx = this.imageDataStagingCtx;
    if (!stagingCtx) {
      return undefined;
    }
    if (staging.width !== width || staging.height !== height) {
      staging.width = width;
      staging.height = height;
    }
    stagingCtx.putImageData(source, 0, 0);
    return staging;
  }

  private replaceRetainedFrame(next: FastImageInputFrame): void {
    if (this.retainedFrame === next) {
      return;
    }
    const prev = this.retainedFrame;
    this.retainedFrame = next;
    if (!prev) {
      return;
    }
    if (prev.kind === "video-frame" && !prev.borrowed) {
      if (next.kind !== "video-frame" || prev.frame !== next.frame) {
        closeSafe(prev.frame);
      }
    } else if (prev.kind === "bitmap") {
      if (next.kind !== "bitmap" || prev.bitmap !== next.bitmap) {
        closeSafe(prev.bitmap);
      }
    }
  }

  private releaseRetainedFrame(): void {
    const prev = this.retainedFrame;
    this.retainedFrame = undefined;
    if (!prev) {
      return;
    }
    if (prev.kind === "video-frame" && !prev.borrowed) {
      closeSafe(prev.frame);
    } else if (prev.kind === "bitmap") {
      closeSafe(prev.bitmap);
    }
  }

  private updateSize(width: number, height: number): void {
    const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
    const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 0;
    const sizeChanged = safeW !== this.cssWidth || safeH !== this.cssHeight;
    this.cssWidth = safeW;
    this.cssHeight = safeH;

    const transformChanged = this.transform.setCanvasSize(safeW, safeH);
    this.cachedEffectiveDpr = this.computeEffectiveDpr();
    this.emitViewportStateIfChanged();

    if (sizeChanged || transformChanged) {
      this.invalidateDrawPlan();
      this.redrawRetainedOrBackground();
    }
  }

  private emitViewportStateIfChanged(): void {
    const docHidden = typeof document !== "undefined" && document.hidden;
    const visible =
      this.isIntersecting &&
      this.tabVisible &&
      this.cssWidth > 0 &&
      this.cssHeight > 0 &&
      !docHidden;
    const dpr = this.readDevicePixelRatio();
    const isHero = this.cssWidth * this.cssHeight >= HERO_AREA_THRESHOLD;

    const prev = this.lastViewportState;
    if (
      prev?.visible === visible &&
      prev.cssWidth === this.cssWidth &&
      prev.cssHeight === this.cssHeight &&
      prev.dpr === dpr &&
      prev.isHero === isHero
    ) {
      return;
    }

    const next: ParticipantViewportState = {
      visible,
      cssWidth: this.cssWidth,
      cssHeight: this.cssHeight,
      dpr,
      isHero,
    };
    this.lastViewportState = next;
    this.callbacks.onViewportStateChange?.(next);
  }

  private getCanvasCoords(clientX: number, clientY: number): { x: number; y: number } {
    const canvas = this.canvas;
    if (!canvas) {
      return { x: clientX, y: clientY };
    }
    const rect = canvas.getBoundingClientRect();
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  }

  private onDocumentVisibilityChange = (): void => {
    this.emitViewportStateIfChanged();
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const { x, y } = this.getCanvasCoords(event.clientX, event.clientY);
    const ratio = 1 - WHEEL_ZOOM_STEP * clamp(event.deltaY, -WHEEL_DELTA_CLAMP, WHEEL_DELTA_CLAMP);
    this.zoomAt(ratio, x, y);
  };

  private onMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const pan = this.transform.getPanOffset();
    this.isDragging = true;
    this.dragMoved = false;
    this.dragStartClientX = event.clientX;
    this.dragStartClientY = event.clientY;
    this.dragStartPanX = pan.x;
    this.dragStartPanY = pan.y;

    if (typeof window !== "undefined") {
      window.addEventListener("mousemove", this.onWindowMouseMove);
      window.addEventListener("mouseup", this.onWindowMouseUp);
    }
  };

  private onWindowMouseMove = (event: MouseEvent): void => {
    if (!this.isDragging) {
      return;
    }
    const dx = event.clientX - this.dragStartClientX;
    const dy = event.clientY - this.dragStartClientY;
    if (!this.dragMoved && Math.hypot(dx, dy) >= DRAG_CLICK_THRESHOLD_PX) {
      this.dragMoved = true;
    }
    const prevModified = this.transform.hasModifiedView();
    if (this.transform.setPanOffset(this.dragStartPanX + dx, this.dragStartPanY + dy)) {
      this.invalidateDrawPlan();
      const nextModified = this.transform.hasModifiedView();
      if (prevModified !== nextModified) {
        this.callbacks.onViewModifiedChange?.(nextModified);
      }
      this.redrawRetainedOrBackground();
    }
  };

  private onWindowMouseUp = (): void => {
    this.isDragging = false;
    this.stopDragListeners();
  };

  private stopDragListeners(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener("mousemove", this.onWindowMouseMove);
      window.removeEventListener("mouseup", this.onWindowMouseUp);
    }
  }

  private onClick = (event: MouseEvent): void => {
    if (!this.pickingEnabled || this.dragMoved) {
      this.dragMoved = false;
      return;
    }
    const { x, y } = this.getCanvasCoords(event.clientX, event.clientY);
    const hits = this.overlay.hitTest(x, y, this.transform);
    this.callbacks.onPickAnnotation?.(hits, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };
}

async function canvasToPngBlob(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): Promise<Blob> {
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error(`Failed to create PNG blob from ${width}x${height} canvas`));
      }
    }, "image/png");
  });
}

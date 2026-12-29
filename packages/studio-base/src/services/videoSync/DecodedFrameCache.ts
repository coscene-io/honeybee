// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on hot video paths. */

import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type { RawDecodedFramePlanes } from "@foxglove/studio-base/services/videoDecode";

import { type LiveVideoFrameTracker } from "./types";

const MIB = 1024 * 1024;
/** Hard global cap for the paused-only backward-step micro-ring (0 MiB during playback!). */
export const DEFAULT_DECODED_CACHE_L2_MAX_BYTES = 20 * MIB;
export const MIN_DECODED_CACHE_L2_MAX_BYTES = 12 * MIB;
/** L1 cloned-VideoFrame tier is permanently disabled (0 extra HW/CPU surface clones). */
export const DEFAULT_DECODED_CACHE_L1_MAX_BYTES = 0;
export const DEFAULT_PAUSED_IDLE_PURGE_MS = 15_000;
/** Default estimated size of a 640x360 RGBA GPU-downscaled micro-ring bitmap (~0.88 MiB). */
const DEFAULT_ESTIMATED_BITMAP_BYTES = 640 * 360 * 4;
const DEFAULT_ESTIMATED_NV12_BYTES = 1920 * 1080 * 1.5;

const DIRECT_RECONSTRUCTIBLE_PIXEL_FORMATS = new Set<VideoPixelFormat>([
  "NV12",
  "I420",
  "I420A",
  "I422",
  "I444",
  "RGBA",
  "RGBX",
  "BGRA",
  "BGRX",
]);

type NavigatorWithDeviceMemory = Partial<Navigator> & {
  deviceMemory?: number;
};

type PerformanceWithMemory = Partial<Performance> & {
  memory?: {
    jsHeapSizeLimit?: number;
    usedJSHeapSize?: number;
  };
};

/**
 * Tiny scalar-only frame metadata retained in the paused micro-ring.
 * NEVER retains `event` or `event.message.data` (eliminates 100–400 MiB zombie `packSlab` pinning!).
 */
export type DecodedFrameCacheMetadata = Readonly<{
  topic: string;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  frameId: string;
  format: string;
  schemaName: string;
  isKeyframe: boolean;
}>;

export type DecodedFrameCacheEntry =
  | Readonly<{
      kind: "bitmap";
      topic: string;
      receiveTimeNs: bigint;
      publishTimeNs: bigint;
      isKeyframe: boolean;
      priority: "anchor" | "normal";
      metadata: DecodedFrameCacheMetadata;
      bitmap: ImageBitmap;
      codedWidth: number;
      codedHeight: number;
      logicalWidth: number;
      logicalHeight: number;
      timestamp: number;
      byteSize: number;
    }>
  | Readonly<{
      kind: "planes";
      topic: string;
      receiveTimeNs: bigint;
      publishTimeNs: bigint;
      isKeyframe: boolean;
      priority: "anchor" | "normal";
      metadata: DecodedFrameCacheMetadata;
      planes: RawDecodedFramePlanes;
      codedWidth: number;
      codedHeight: number;
      logicalWidth: number;
      logicalHeight: number;
      byteSize: number;
    }>;

export type DecodedFrameCacheCheckout = Readonly<{
  frame: VideoFrame;
  metadata: DecodedFrameCacheMetadata;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  logicalWidth: number;
  logicalHeight: number;
  isFullRes: boolean;
  onFrameClosed: () => void;
}>;

export type DecodedFrameCachePreviewCheckout =
  | Readonly<{
      kind: "bitmap";
      bitmap: ImageBitmap;
      metadata: DecodedFrameCacheMetadata;
      receiveTimeNs: bigint;
      publishTimeNs: bigint;
      isKeyframe: boolean;
      logicalWidth: number;
      logicalHeight: number;
      isFullRes: boolean;
    }>
  | Readonly<{
      kind: "video-frame";
      frame: VideoFrame;
      metadata: DecodedFrameCacheMetadata;
      receiveTimeNs: bigint;
      publishTimeNs: bigint;
      isKeyframe: boolean;
      logicalWidth: number;
      logicalHeight: number;
      isFullRes: boolean;
      onFrameClosed: () => void;
    }>;

export type DecodedFrameCacheOptions = {
  /** Override paused micro-ring byte cap (default dynamic 12–20 MiB, strictly <= 20 MiB). */
  maxL2Bytes?: number;
  /** Deprecated: L1 tier is permanently disabled (0 MiB / 0 cloned VideoFrames). */
  maxL1Bytes?: number;
  /** Paused idle purge timeout in ms (default 15,000ms -> purges to 0 MiB). */
  idlePurgeMs?: number;
  /** Optional LiveVideoFrameTracker to account for checked-out VideoFrames. */
  tracker?: LiveVideoFrameTracker;
  /** Optional custom reconstructor for tests without native WebCodecs VideoFrame(buffer, init). */
  reconstructVideoFrame?: (planes: RawDecodedFramePlanes) => VideoFrame | undefined;
};

/**
 * Compute dynamic paused micro-ring byte cap scaled by `navigator.deviceMemory`:
 * - `>= 8 GiB` (including 16 GB Windows laptops capped at 8 by Chrome) -> `20 MiB` hard cap
 * - `4 GiB` -> `16 MiB`
 * - `<= 2 GiB` -> `12 MiB`
 */
export function computeDecodedFrameCacheL2BudgetBytes(
  nav: NavigatorWithDeviceMemory | undefined = typeof navigator !== "undefined"
    ? navigator
    : undefined,
  perf: PerformanceWithMemory | undefined = typeof performance !== "undefined"
    ? performance
    : undefined,
): number {
  const deviceMemGb = nav?.deviceMemory;
  let budget = DEFAULT_DECODED_CACHE_L2_MAX_BYTES;
  if (typeof deviceMemGb === "number" && Number.isFinite(deviceMemGb) && deviceMemGb > 0) {
    if (deviceMemGb <= 2) {
      budget = MIN_DECODED_CACHE_L2_MAX_BYTES;
    } else if (deviceMemGb <= 4) {
      budget = 16 * MIB;
    } else {
      budget = DEFAULT_DECODED_CACHE_L2_MAX_BYTES;
    }
  }

  const heapLimit = perf?.memory?.jsHeapSizeLimit;
  const heapUsed = perf?.memory?.usedJSHeapSize;
  if (
    typeof heapLimit === "number" &&
    Number.isFinite(heapLimit) &&
    heapLimit > 0 &&
    typeof heapUsed === "number" &&
    Number.isFinite(heapUsed) &&
    heapUsed >= 0
  ) {
    const freeHeap = Math.max(0, heapLimit - heapUsed);
    budget = Math.min(budget, Math.max(MIN_DECODED_CACHE_L2_MAX_BYTES, Math.floor(freeHeap * 0.1)));
  }

  return Math.max(
    MIN_DECODED_CACHE_L2_MAX_BYTES,
    Math.min(DEFAULT_DECODED_CACHE_L2_MAX_BYTES, budget),
  );
}

export function canCopyVideoFrameToPlanes(frame: VideoFrame): boolean {
  return (
    typeof (frame as { copyTo?: unknown }).copyTo === "function" &&
    typeof (frame as { allocationSize?: unknown }).allocationSize === "function"
  );
}

function closeImageBitmapSafe(bitmap: ImageBitmap | undefined): void {
  if (bitmap == undefined) {
    return;
  }
  try {
    bitmap.close();
  } catch {
    // Ignore double-close errors from already-closed ImageBitmaps.
  }
}

function extractColorSpaceInit(cs: VideoColorSpace | undefined): VideoColorSpaceInit | undefined {
  if (cs == undefined) {
    return undefined;
  }
  const init: VideoColorSpaceInit = {};
  if (cs.primaries != undefined) {
    init.primaries = cs.primaries;
  }
  if (cs.transfer != undefined) {
    init.transfer = cs.transfer;
  }
  if (cs.matrix != undefined) {
    init.matrix = cs.matrix;
  }
  if (typeof cs.fullRange === "boolean") {
    init.fullRange = cs.fullRange;
  }
  return init;
}

function extractScalarMetadata(args: {
  topic: string;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  event?: MessageEvent<CompressedVideo>;
  metadata?: Partial<DecodedFrameCacheMetadata>;
}): DecodedFrameCacheMetadata {
  return {
    topic: args.topic,
    receiveTimeNs: args.receiveTimeNs,
    publishTimeNs: args.publishTimeNs,
    frameId: args.metadata?.frameId ?? args.event?.message.frame_id ?? "",
    format: args.metadata?.format ?? args.event?.message.format ?? "h264",
    schemaName: args.metadata?.schemaName ?? args.event?.schemaName ?? "foxglove.CompressedVideo",
    isKeyframe: args.isKeyframe,
  };
}

/**
 * Copy a WebCodecs VideoFrame off its hardware decoder surface into a standalone CPU RAM buffer.
 * Used ONLY as a fallback when `createImageBitmap` is unavailable (e.g. headless/Jest).
 */
export async function captureVideoFramePlanes(
  frame: VideoFrame,
): Promise<RawDecodedFramePlanes | undefined> {
  if (!canCopyVideoFrameToPlanes(frame)) {
    return undefined;
  }
  const visibleRect = frame.visibleRect;
  const codedWidth =
    visibleRect != undefined && visibleRect.width > 0 ? visibleRect.width : frame.codedWidth;
  const codedHeight =
    visibleRect != undefined && visibleRect.height > 0 ? visibleRect.height : frame.codedHeight;
  if (codedWidth <= 0 || codedHeight <= 0) {
    return undefined;
  }
  const displayWidth = frame.displayWidth > 0 ? frame.displayWidth : codedWidth;
  const displayHeight = frame.displayHeight > 0 ? frame.displayHeight : codedHeight;
  const nativeFormat = frame.format;
  const useNative =
    nativeFormat != undefined && DIRECT_RECONSTRUCTIBLE_PIXEL_FORMATS.has(nativeFormat);
  const format: VideoPixelFormat = useNative ? nativeFormat : "RGBA";
  const copyOpts: VideoFrameCopyToOptions | undefined = useNative ? undefined : { format: "RGBA" };

  try {
    const size = copyOpts != undefined ? frame.allocationSize(copyOpts) : frame.allocationSize();
    if (!Number.isFinite(size) || size <= 0) {
      return undefined;
    }
    const buffer = new Uint8Array(size);
    const layout =
      copyOpts != undefined ? await frame.copyTo(buffer, copyOpts) : await frame.copyTo(buffer);
    return {
      buffer,
      format,
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      timestamp: frame.timestamp,
      duration: frame.duration != undefined && frame.duration > 0 ? frame.duration : undefined,
      layout,
      colorSpace: useNative ? extractColorSpaceInit(frame.colorSpace) : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Reconstruct a CPU-backed VideoFrame from cached `RawDecodedFramePlanes`.
 * Does NOT detach `planes.buffer` so the cached entry serves unlimited future O(1) hits.
 */
export function reconstructVideoFrameFromPlanes(
  planes: RawDecodedFramePlanes,
): VideoFrame | undefined {
  if (typeof VideoFrame === "undefined") {
    return undefined;
  }
  try {
    const init: VideoFrameBufferInit = {
      format: planes.format,
      codedWidth: planes.codedWidth,
      codedHeight: planes.codedHeight,
      displayWidth: planes.displayWidth,
      displayHeight: planes.displayHeight,
      timestamp: planes.timestamp,
      layout: planes.layout.map((plane) => ({ offset: plane.offset, stride: plane.stride })),
    };
    if (planes.duration != undefined && planes.duration > 0) {
      init.duration = planes.duration;
    }
    if (planes.colorSpace != undefined) {
      init.colorSpace = planes.colorSpace;
    }
    return new VideoFrame(planes.buffer, init);
  } catch {
    return undefined;
  }
}

function wrapBitmapAsVideoFrame(
  entry: Extract<DecodedFrameCacheEntry, { kind: "bitmap" }>,
): VideoFrame | undefined {
  if (typeof VideoFrame === "undefined") {
    return undefined;
  }
  try {
    return new VideoFrame(entry.bitmap, {
      timestamp: entry.timestamp,
      displayWidth: entry.logicalWidth,
      displayHeight: entry.logicalHeight,
    });
  } catch {
    return undefined;
  }
}

function cacheKey(topic: string, receiveTimeNs: bigint): string {
  return `${topic}\0${receiveTimeNs.toString()}`;
}

/**
 * Paused-only on-demand backward-step micro-ring (`<= 20 MiB` global hard cap, `0 MiB` during playback).
 *
 * - **During Playback (`pausedMode === false`)**: strictly `0 MiB` — all insertions rejected and
 *   all entries immediately purged on `setPausedMode("playing")` (`startPlayback()`).
 * - **Zero L1 Cloned Surfaces**: no L1 `VideoFrame` tier (`l1Entries === 0`, `l1Bytes === 0`).
 * - **Zero Zombie `packSlab` Pinning**: stores ONLY tiny scalar metadata (`DecodedFrameCacheMetadata`),
 *   NEVER `event` or `event.message.data`.
 * - **Zero CPU D3D11 Readback**: prefers GPU-downscaled display-resolution `ImageBitmap`s
 *   (`<= 640×360` RGBA = `~0.88 MiB/frame`), falling back to compact NV12 `RawDecodedFramePlanes`
 *   only in headless/Jest environments lacking `createImageBitmap`.
 * - **Hard Immediate Purge to `0 MiB`**: purges 100% on `startPlayback()`, `document.hidden`,
 *   `15s` paused idle, `clear()`, or `dispose()`.
 */
export class DecodedFrameCache {
  private readonly maxL2Bytes: number;
  private readonly idlePurgeMs: number;
  private readonly tracker?: LiveVideoFrameTracker;
  private readonly reconstructFn: (planes: RawDecodedFramePlanes) => VideoFrame | undefined;

  /** Global LRU ordered oldest -> newest by Map insertion order. */
  private readonly l2Entries = new Map<string, DecodedFrameCacheEntry>();
  /** Per-topic index for O(1) topic eviction and membership checks. */
  private readonly l2ByTopic = new Map<string, Map<bigint, DecodedFrameCacheEntry>>();
  private readonly estimatedFrameBytesByTopic = new Map<string, number>();
  private l2Bytes = 0;

  private pausedMode = true;
  private activeCameraCount = 1;
  private disposed = false;
  private idlePurgeTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly onVisibilityChange: (() => void) | undefined;

  public constructor(options: DecodedFrameCacheOptions = {}) {
    const requestedMax = options.maxL2Bytes ?? computeDecodedFrameCacheL2BudgetBytes();
    this.maxL2Bytes = Math.max(
      1,
      Math.min(DEFAULT_DECODED_CACHE_L2_MAX_BYTES, Math.trunc(requestedMax)),
    );
    this.idlePurgeMs = Math.max(0, Math.trunc(options.idlePurgeMs ?? DEFAULT_PAUSED_IDLE_PURGE_MS));
    this.tracker = options.tracker;
    this.reconstructFn = options.reconstructVideoFrame ?? reconstructVideoFrameFromPlanes;

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      this.onVisibilityChange = () => {
        if (document.visibilityState === "hidden") {
          this.onDocumentHidden();
        }
      };
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  public getL2Bytes(): number {
    return this.l2Bytes;
  }

  public getL2Count(): number {
    return this.l2Entries.size;
  }

  public getL1Bytes(): number {
    return 0;
  }

  public getL1Count(): number {
    return 0;
  }

  public getMaxL2Bytes(): number {
    return this.maxL2Bytes;
  }

  public isPausedMode(): boolean {
    return this.pausedMode;
  }

  public getStats(): {
    l2Entries: number;
    l2Bytes: number;
    l1Entries: number;
    l1Bytes: number;
    maxL2Bytes: number;
    maxL1Bytes: number;
  } {
    return {
      l2Entries: this.l2Entries.size,
      l2Bytes: this.l2Bytes,
      l1Entries: 0,
      l1Bytes: 0,
      maxL2Bytes: this.maxL2Bytes,
      maxL1Bytes: 0,
    };
  }

  public getActiveCameraCount(): number {
    return this.activeCameraCount;
  }

  public getEstimatedFrameBytes(topic: string): number {
    const measured = this.estimatedFrameBytesByTopic.get(topic);
    if (measured != undefined) {
      return measured;
    }
    return typeof createImageBitmap === "function"
      ? DEFAULT_ESTIMATED_BITMAP_BYTES
      : DEFAULT_ESTIMATED_NV12_BYTES;
  }

  public setActiveCameraCount(count: number): void {
    this.activeCameraCount = Math.max(1, Math.trunc(count));
  }

  /**
   * Switch paused vs playing mode.
   * Entering `"playing"` (`startPlayback()`) IMMEDIATELY purges the entire micro-ring to `0 MiB`!
   */
  public setPausedMode(mode: "paused" | "playing"): void {
    this.pausedMode = mode === "paused";
    if (!this.pausedMode) {
      this.clear();
    }
  }

  /** Immediately purge the entire micro-ring to `0 MiB` when tab goes hidden. */
  public onDocumentHidden(): void {
    this.clear();
  }

  public has(topic: string, receiveTimeNs: bigint): boolean {
    if (this.disposed || !this.pausedMode) {
      return false;
    }
    return this.l2ByTopic.get(topic)?.has(receiveTimeNs) === true;
  }

  /** Returns true only if the cached entry covers native full resolution (`coded >= logical`). */
  public hasFullRes(topic: string, receiveTimeNs: bigint): boolean {
    if (this.disposed || !this.pausedMode) {
      return false;
    }
    const entry = this.l2ByTopic.get(topic)?.get(receiveTimeNs);
    if (entry == undefined) {
      return false;
    }
    return entry.codedWidth >= entry.logicalWidth && entry.codedHeight >= entry.logicalHeight;
  }

  /** Non-mutating check to verify a borrowed preview ImageBitmap is still owned and alive in cache. */
  public peekBitmap(topic: string, receiveTimeNs: bigint): ImageBitmap | undefined {
    if (this.disposed || !this.pausedMode) {
      return undefined;
    }
    const entry = this.l2ByTopic.get(topic)?.get(receiveTimeNs);
    return entry?.kind === "bitmap" ? entry.bitmap : undefined;
  }

  public getTopicCount(topic: string): number {
    return this.l2ByTopic.get(topic)?.size ?? 0;
  }

  /**
   * Insert a GPU-downscaled `ImageBitmap` into the paused-only micro-ring.
   * Transfers ownership of `bitmap` to the cache (closed automatically if rejected or evicted).
   */
  public putBitmap(args: {
    topic: string;
    receiveTimeNs: bigint;
    publishTimeNs: bigint;
    isKeyframe: boolean;
    priority?: "anchor" | "normal";
    event?: MessageEvent<CompressedVideo>;
    metadata?: Partial<DecodedFrameCacheMetadata>;
    bitmap: ImageBitmap;
    logicalWidth: number;
    logicalHeight: number;
    timestamp?: number;
    byteSize?: number;
  }): boolean {
    if (this.disposed || !this.pausedMode) {
      closeImageBitmapSafe(args.bitmap);
      return false;
    }
    const codedWidth = args.bitmap.width > 0 ? args.bitmap.width : args.logicalWidth;
    const codedHeight = args.bitmap.height > 0 ? args.bitmap.height : args.logicalHeight;
    const byteSize = args.byteSize ?? Math.max(1, codedWidth * codedHeight * 4);
    if (byteSize <= 0 || byteSize > this.maxL2Bytes) {
      closeImageBitmapSafe(args.bitmap);
      return false;
    }

    this.estimatedFrameBytesByTopic.set(args.topic, byteSize);
    const key = cacheKey(args.topic, args.receiveTimeNs);
    const existing = this.l2Entries.get(key);
    const priority: "anchor" | "normal" =
      args.priority === "anchor" || existing?.priority === "anchor" ? "anchor" : "normal";
    if (existing != undefined) {
      this.releaseEntryResources(existing);
      this.l2Bytes = Math.max(0, this.l2Bytes - existing.byteSize);
      this.l2Entries.delete(key);
    }

    const entry: DecodedFrameCacheEntry = {
      kind: "bitmap",
      topic: args.topic,
      receiveTimeNs: args.receiveTimeNs,
      publishTimeNs: args.publishTimeNs,
      isKeyframe: args.isKeyframe,
      priority,
      metadata: extractScalarMetadata({
        topic: args.topic,
        receiveTimeNs: args.receiveTimeNs,
        publishTimeNs: args.publishTimeNs,
        isKeyframe: args.isKeyframe,
        event: args.event,
        metadata: args.metadata,
      }),
      bitmap: args.bitmap,
      codedWidth,
      codedHeight,
      logicalWidth: args.logicalWidth > 0 ? args.logicalWidth : codedWidth,
      logicalHeight: args.logicalHeight > 0 ? args.logicalHeight : codedHeight,
      timestamp: args.timestamp ?? Number(args.receiveTimeNs / 1000n),
      byteSize,
    };

    this.l2Entries.set(key, entry);
    let topicMap = this.l2ByTopic.get(args.topic);
    if (topicMap == undefined) {
      topicMap = new Map();
      this.l2ByTopic.set(args.topic, topicMap);
    }
    topicMap.set(args.receiveTimeNs, entry);
    this.l2Bytes += byteSize;

    this.evictL2ToBudget(key);
    this.resetIdlePurgeTimer();
    return true;
  }

  /**
   * Insert compact off-surface planes into the paused-only micro-ring (headless/Jest fallback).
   * Extracts ONLY scalar metadata — never retains `event` or `event.message.data`!
   */
  public putPlanes(args: {
    topic: string;
    receiveTimeNs: bigint;
    publishTimeNs: bigint;
    isKeyframe: boolean;
    priority?: "anchor" | "normal";
    event?: MessageEvent<CompressedVideo>;
    metadata?: Partial<DecodedFrameCacheMetadata>;
    planes: RawDecodedFramePlanes;
  }): boolean {
    if (this.disposed || !this.pausedMode) {
      return false;
    }
    const byteSize = args.planes.buffer.byteLength;
    if (byteSize <= 0 || byteSize > this.maxL2Bytes) {
      return false;
    }
    this.estimatedFrameBytesByTopic.set(args.topic, byteSize);

    const key = cacheKey(args.topic, args.receiveTimeNs);
    const existing = this.l2Entries.get(key);
    const priority: "anchor" | "normal" =
      args.priority === "anchor" || existing?.priority === "anchor" ? "anchor" : "normal";
    if (existing != undefined) {
      this.releaseEntryResources(existing);
      this.l2Bytes = Math.max(0, this.l2Bytes - existing.byteSize);
      this.l2Entries.delete(key);
    }

    const entry: DecodedFrameCacheEntry = {
      kind: "planes",
      topic: args.topic,
      receiveTimeNs: args.receiveTimeNs,
      publishTimeNs: args.publishTimeNs,
      isKeyframe: args.isKeyframe,
      priority,
      metadata: extractScalarMetadata({
        topic: args.topic,
        receiveTimeNs: args.receiveTimeNs,
        publishTimeNs: args.publishTimeNs,
        isKeyframe: args.isKeyframe,
        event: args.event,
        metadata: args.metadata,
      }),
      planes: args.planes,
      codedWidth: args.planes.codedWidth,
      codedHeight: args.planes.codedHeight,
      logicalWidth:
        args.planes.displayWidth > 0 ? args.planes.displayWidth : args.planes.codedWidth,
      logicalHeight:
        args.planes.displayHeight > 0 ? args.planes.displayHeight : args.planes.codedHeight,
      byteSize,
    };

    this.l2Entries.set(key, entry);
    let topicMap = this.l2ByTopic.get(args.topic);
    if (topicMap == undefined) {
      topicMap = new Map();
      this.l2ByTopic.set(args.topic, topicMap);
    }
    topicMap.set(args.receiveTimeNs, entry);
    this.l2Bytes += byteSize;

    this.evictL2ToBudget(key);
    this.resetIdlePurgeTimer();
    return true;
  }

  /**
   * Check out a paused preview for `(topic, receiveTimeNs)`:
   * - For `bitmap` entries: returns borrowed `ImageBitmap` + exact `logicalWidth`/`logicalHeight`
   *   (0 copies, 0 VideoFrame allocations, 0 tracker slots!).
   * - For `planes` entries: reconstructs a `VideoFrame` (caller must close & call `onFrameClosed()`).
   */
  public checkoutPreview(
    topic: string,
    receiveTimeNs: bigint,
  ): DecodedFrameCachePreviewCheckout | undefined {
    if (this.disposed || !this.pausedMode) {
      return undefined;
    }
    const key = cacheKey(topic, receiveTimeNs);
    const entry = this.l2Entries.get(key);
    if (entry == undefined) {
      return undefined;
    }

    // Touch LRU position (O(1) delete + set).
    this.l2Entries.delete(key);
    this.l2Entries.set(key, entry);
    this.resetIdlePurgeTimer();

    const isFullRes =
      entry.codedWidth >= entry.logicalWidth && entry.codedHeight >= entry.logicalHeight;

    if (entry.kind === "bitmap") {
      return {
        kind: "bitmap",
        bitmap: entry.bitmap,
        metadata: entry.metadata,
        receiveTimeNs: entry.receiveTimeNs,
        publishTimeNs: entry.publishTimeNs,
        isKeyframe: entry.isKeyframe,
        logicalWidth: entry.logicalWidth,
        logicalHeight: entry.logicalHeight,
        isFullRes,
      };
    }

    const reconstructed = this.reconstructFn(entry.planes);
    if (reconstructed == undefined) {
      return undefined;
    }
    this.tracker?.acquired();
    return {
      kind: "video-frame",
      frame: reconstructed,
      metadata: entry.metadata,
      receiveTimeNs: entry.receiveTimeNs,
      publishTimeNs: entry.publishTimeNs,
      isKeyframe: entry.isKeyframe,
      logicalWidth: entry.logicalWidth,
      logicalHeight: entry.logicalHeight,
      isFullRes,
      onFrameClosed: this.makeOnceCloseCallback(),
    };
  }

  /**
   * Check out a `VideoFrame` for `(topic, receiveTimeNs)` (for retained 3D panels or `planes` entries).
   * Returns `undefined` on miss. Caller MUST close `frame` and invoke `onFrameClosed()`.
   */
  public checkout(topic: string, receiveTimeNs: bigint): DecodedFrameCacheCheckout | undefined {
    if (this.disposed || !this.pausedMode) {
      return undefined;
    }
    const key = cacheKey(topic, receiveTimeNs);
    const entry = this.l2Entries.get(key);
    if (entry == undefined) {
      return undefined;
    }

    // Touch LRU position (O(1) delete + set).
    this.l2Entries.delete(key);
    this.l2Entries.set(key, entry);
    this.resetIdlePurgeTimer();

    const frame =
      entry.kind === "bitmap" ? wrapBitmapAsVideoFrame(entry) : this.reconstructFn(entry.planes);
    if (frame == undefined) {
      return undefined;
    }

    const isFullRes =
      entry.codedWidth >= entry.logicalWidth && entry.codedHeight >= entry.logicalHeight;
    this.tracker?.acquired();
    return {
      frame,
      metadata: entry.metadata,
      receiveTimeNs: entry.receiveTimeNs,
      publishTimeNs: entry.publishTimeNs,
      isKeyframe: entry.isKeyframe,
      logicalWidth: entry.logicalWidth,
      logicalHeight: entry.logicalHeight,
      isFullRes,
      onFrameClosed: this.makeOnceCloseCallback(),
    };
  }

  /** Clear all cached frames for a single topic (closing any cached ImageBitmaps). */
  public clearTopic(topic: string): void {
    const topicMap = this.l2ByTopic.get(topic);
    if (topicMap != undefined) {
      for (const receiveTimeNs of topicMap.keys()) {
        const key = cacheKey(topic, receiveTimeNs);
        const entry = this.l2Entries.get(key);
        if (entry != undefined) {
          this.releaseEntryResources(entry);
          this.l2Bytes = Math.max(0, this.l2Bytes - entry.byteSize);
          this.l2Entries.delete(key);
        }
      }
      this.l2ByTopic.delete(topic);
    }
    this.estimatedFrameBytesByTopic.delete(topic);
    if (this.l2Entries.size === 0) {
      this.clearIdlePurgeTimer();
    }
  }

  /** No-op kept for API compatibility (L1 tier is permanently disabled). */
  public purgeL1(): void {
    // L1 cloned-VideoFrame tier removed in V2.
  }

  /** Clear all cached entries immediately to `0 MiB` (closing every ImageBitmap). */
  public clear(): void {
    this.clearIdlePurgeTimer();
    for (const entry of this.l2Entries.values()) {
      this.releaseEntryResources(entry);
    }
    this.l2Entries.clear();
    this.l2ByTopic.clear();
    this.l2Bytes = 0;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (
      this.onVisibilityChange != undefined &&
      typeof document !== "undefined" &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.clear();
  }

  private releaseEntryResources(entry: DecodedFrameCacheEntry): void {
    if (entry.kind === "bitmap") {
      closeImageBitmapSafe(entry.bitmap);
    }
  }

  private resetIdlePurgeTimer(): void {
    this.clearIdlePurgeTimer();
    if (this.disposed || !this.pausedMode || this.idlePurgeMs <= 0 || this.l2Entries.size === 0) {
      return;
    }
    this.idlePurgeTimer = setTimeout(() => {
      this.idlePurgeTimer = undefined;
      if (!this.disposed) {
        this.clear();
      }
    }, this.idlePurgeMs);
    (this.idlePurgeTimer as { unref?: () => void }).unref?.();
  }

  private clearIdlePurgeTimer(): void {
    if (this.idlePurgeTimer != undefined) {
      clearTimeout(this.idlePurgeTimer);
      this.idlePurgeTimer = undefined;
    }
  }

  private evictL2ToBudget(protectedKey?: string): void {
    if (this.l2Bytes <= this.maxL2Bytes) {
      return;
    }
    // Two-pass LRU eviction: evict "normal" frames BEFORE "anchor" frames.
    for (const targetPriority of ["normal", "anchor"] as const) {
      if (this.l2Bytes <= this.maxL2Bytes) {
        break;
      }
      for (const [key, entry] of this.l2Entries) {
        if (this.l2Bytes <= this.maxL2Bytes) {
          break;
        }
        if (key === protectedKey || entry.priority !== targetPriority) {
          continue;
        }
        this.releaseEntryResources(entry);
        this.l2Entries.delete(key);
        this.l2Bytes = Math.max(0, this.l2Bytes - entry.byteSize);
        const topicMap = this.l2ByTopic.get(entry.topic);
        if (topicMap != undefined) {
          topicMap.delete(entry.receiveTimeNs);
          if (topicMap.size === 0) {
            this.l2ByTopic.delete(entry.topic);
          }
        }
      }
    }
  }

  private makeOnceCloseCallback(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.tracker?.closed();
    };
  }
}

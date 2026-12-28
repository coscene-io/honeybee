// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

/* eslint-disable @coscene-io/prefer-hash-private -- SWC lowers #private to WeakMap lookups; TS private compiles to direct V8 IC slots on hot video paths. */

import type { MessageEvent } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import type { RawDecodedFramePlanes } from "@foxglove/studio-base/services/videoDecode";

import { closeVideoFrameSafe, type LiveVideoFrameTracker } from "./types";

const MIB = 1024 * 1024;
export const DEFAULT_DECODED_CACHE_L2_MAX_BYTES = 512 * MIB;
export const MIN_DECODED_CACHE_L2_MAX_BYTES = 128 * MIB;
export const DEFAULT_DECODED_CACHE_L1_MAX_BYTES = 64 * MIB;
const MAX_L1_ENTRIES_PER_TOPIC = 6;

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

const DEFAULT_ESTIMATED_FRAME_BYTES = 1920 * 1080 * 1.5; // 1080p NV12 (~3.11 MB)

export type DecodedFrameCacheEntry = Readonly<{
  topic: string;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  priority: "anchor" | "normal";
  event: MessageEvent<CompressedVideo>;
  planes: RawDecodedFramePlanes;
  byteSize: number;
}>;

export type DecodedFrameCacheCheckout = Readonly<{
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  onFrameClosed: () => void;
}>;

export type DecodedFrameCacheOptions = {
  /** Override L2 system RAM decoded plane budget in bytes (default dynamic 128–512 MiB). */
  maxL2Bytes?: number;
  /** Override L1 paused hot-frame cache budget in bytes (default dynamic <= 64 MiB). */
  maxL1Bytes?: number;
  /** Optional LiveVideoFrameTracker to account for checked-out VideoFrames. */
  tracker?: LiveVideoFrameTracker;
  /** Optional custom reconstructor for tests without native WebCodecs VideoFrame(buffer, init). */
  reconstructVideoFrame?: (planes: RawDecodedFramePlanes) => VideoFrame | undefined;
};

/**
 * Compute dynamic L2 RAM budget scaled by `navigator.deviceMemory` and JS heap headroom:
 * - >= 8 GiB RAM -> 512 MiB (holds ~160 full-res 1080p NV12 or ~370 720p NV12 frames across 5 cams)
 * - 4 GiB RAM -> 256 MiB
 * - <= 2 GiB RAM -> 128 MiB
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
      budget = 256 * MIB;
    } else if (deviceMemGb < 8) {
      budget = 384 * MIB;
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
    // Keep L2 array buffers well below free heap pressure on 32-bit / constrained renderers.
    budget = Math.min(
      budget,
      Math.max(MIN_DECODED_CACHE_L2_MAX_BYTES, Math.floor(freeHeap * 0.25)),
    );
  }

  return Math.max(MIN_DECODED_CACHE_L2_MAX_BYTES, budget);
}

export function canCopyVideoFrameToPlanes(frame: VideoFrame): boolean {
  return (
    typeof (frame as { copyTo?: unknown }).copyTo === "function" &&
    typeof (frame as { allocationSize?: unknown }).allocationSize === "function"
  );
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

/**
 * Copy a WebCodecs VideoFrame off its hardware decoder surface into a standalone CPU RAM buffer.
 * Preserves exact visible pixels, display aspect ratio, color space, and timestamp so reconstructed
 * VideoFrames render pixel-identically without pinning scarce VideoToolbox/NVDEC/VAAPI surfaces.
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
 * Reconstruct an exact full-resolution CPU-backed VideoFrame from cached `RawDecodedFramePlanes`.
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

type L1HotEntry = {
  key: string;
  topic: string;
  receiveTimeNs: bigint;
  frame: VideoFrame;
  byteSize: number;
};

function cacheKey(topic: string, receiveTimeNs: bigint): string {
  return `${topic}\0${receiveTimeNs.toString()}`;
}

/**
 * Two-tier bounded decoded frame cache shared across all active camera tracks.
 *
 * - **L2 (System RAM, 128–512 MiB LRU)**: Holds off-surface `RawDecodedFramePlanes` (NV12/I420/RGBA)
 *   copied via `VideoFrame.copyTo()`. Holds **0** live `VideoFrame`s and **0** HW decoder surfaces.
 *   Reconstructs pixel-identical full-res `VideoFrame`s in <0.5ms for O(1) backward stepping (`-1`),
 *   forward stepping (`+1`), timeline scrubbing, and Moment re-watch loops.
 * - **L1 (Paused Hot Tier, <= 64 MiB)**: Optional hot CPU-backed reconstructed `VideoFrame` cache
 *   active ONLY when paused, auto-purged immediately on `document.hidden`, resume (`setPausedMode(false)`),
 *   or `dispose()`. Always guarantees 0 live `VideoFrame`s on dispose.
 */
export class DecodedFrameCache {
  private readonly maxL2Bytes: number;
  private maxL1Bytes: number;
  private readonly tracker?: LiveVideoFrameTracker;
  private readonly reconstructFn: (planes: RawDecodedFramePlanes) => VideoFrame | undefined;

  /** Global L2 LRU ordered oldest -> newest by Map insertion order. */
  private readonly l2Entries = new Map<string, DecodedFrameCacheEntry>();
  /** Per-topic index for O(1) topic eviction and nearest-frame queries. */
  private readonly l2ByTopic = new Map<string, Map<bigint, DecodedFrameCacheEntry>>();
  private readonly estimatedFrameBytesByTopic = new Map<string, number>();
  private l2Bytes = 0;

  /** Paused-only L1 hot reconstructed VideoFrames (never HW surfaces!), ordered oldest -> newest. */
  private readonly l1Entries = new Map<string, L1HotEntry>();
  private l1Bytes = 0;
  private pausedMode = false;
  private activeCameraCount = 1;
  private disposed = false;

  private readonly onVisibilityChange: (() => void) | undefined;

  public constructor(options: DecodedFrameCacheOptions = {}) {
    this.maxL2Bytes = Math.max(
      1,
      Math.trunc(options.maxL2Bytes ?? computeDecodedFrameCacheL2BudgetBytes()),
    );
    this.maxL1Bytes = Math.max(
      0,
      Math.trunc(
        options.maxL1Bytes ??
          Math.min(DEFAULT_DECODED_CACHE_L1_MAX_BYTES, Math.floor(this.maxL2Bytes / 8)),
      ),
    );
    this.tracker = options.tracker;
    this.reconstructFn = options.reconstructVideoFrame ?? reconstructVideoFrameFromPlanes;

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      this.onVisibilityChange = () => {
        if (document.visibilityState === "hidden") {
          this.purgeL1();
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
    return this.l1Bytes;
  }

  public getL1Count(): number {
    return this.l1Entries.size;
  }

  public getMaxL2Bytes(): number {
    return this.maxL2Bytes;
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
      l1Entries: this.l1Entries.size,
      l1Bytes: this.l1Bytes,
      maxL2Bytes: this.maxL2Bytes,
      maxL1Bytes: this.maxL1Bytes,
    };
  }

  public getActiveCameraCount(): number {
    return this.activeCameraCount;
  }

  public getEstimatedFrameBytes(topic: string): number {
    return this.estimatedFrameBytesByTopic.get(topic) ?? DEFAULT_ESTIMATED_FRAME_BYTES;
  }

  public setActiveCameraCount(count: number): void {
    this.activeCameraCount = Math.max(1, Math.trunc(count));
    this.evictL1ToBudget();
  }

  public setPausedMode(mode: "paused" | "playing"): void {
    this.pausedMode = mode === "paused";
    if (!this.pausedMode) {
      this.purgeL1();
    }
  }

  public onDocumentHidden(): void {
    this.purgeL1();
  }

  public has(topic: string, receiveTimeNs: bigint): boolean {
    if (this.disposed) {
      return false;
    }
    return this.l2ByTopic.get(topic)?.has(receiveTimeNs) === true;
  }

  public getTopicCount(topic: string): number {
    return this.l2ByTopic.get(topic)?.size ?? 0;
  }

  /** Insert an off-surface decoded frame into the L2 RAM LRU. */
  public putPlanes(args: {
    topic: string;
    receiveTimeNs: bigint;
    publishTimeNs: bigint;
    isKeyframe: boolean;
    priority?: "anchor" | "normal";
    event: MessageEvent<CompressedVideo>;
    planes: RawDecodedFramePlanes;
  }): boolean {
    if (this.disposed) {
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
      this.l2Bytes = Math.max(0, this.l2Bytes - existing.byteSize);
      this.l2Entries.delete(key);
    }

    const entry: DecodedFrameCacheEntry = {
      topic: args.topic,
      receiveTimeNs: args.receiveTimeNs,
      publishTimeNs: args.publishTimeNs,
      isKeyframe: args.isKeyframe,
      priority,
      event: args.event,
      planes: args.planes,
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
    return true;
  }

  /**
   * Check out an exact full-resolution VideoFrame for `(topic, receiveTimeNs)`.
   * Returns `undefined` on miss. Caller MUST close `frame` and invoke `onFrameClosed()`.
   */
  public checkout(topic: string, receiveTimeNs: bigint): DecodedFrameCacheCheckout | undefined {
    if (this.disposed) {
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

    // Try L1 hot clone first when in paused interactive stepping mode.
    const l1 = this.l1Entries.get(key);
    if (l1 != undefined) {
      this.l1Entries.delete(key);
      this.l1Entries.set(key, l1);
      try {
        const cloned = l1.frame.clone();
        this.tracker?.acquired();
        return {
          frame: cloned,
          event: entry.event,
          receiveTimeNs: entry.receiveTimeNs,
          publishTimeNs: entry.publishTimeNs,
          isKeyframe: entry.isKeyframe,
          onFrameClosed: this.makeOnceCloseCallback(),
        };
      } catch {
        this.deleteL1Key(key);
      }
    }

    const reconstructed = this.reconstructFn(entry.planes);
    if (reconstructed == undefined) {
      return undefined;
    }

    // Populate L1 hot clone ONLY while paused and tab is visible so rapid ±1 scrubbing is <0.1ms.
    if (
      this.pausedMode &&
      this.maxL1Bytes > 0 &&
      (typeof document === "undefined" || document.visibilityState !== "hidden") &&
      typeof reconstructed.clone === "function"
    ) {
      try {
        const hotClone = reconstructed.clone();
        this.insertL1({
          key,
          topic,
          receiveTimeNs,
          frame: hotClone,
          byteSize: entry.byteSize,
        });
      } catch {
        // Ignore L1 clone failure; L2 reconstructed frame is still valid.
      }
    }

    this.tracker?.acquired();
    return {
      frame: reconstructed,
      event: entry.event,
      receiveTimeNs: entry.receiveTimeNs,
      publishTimeNs: entry.publishTimeNs,
      isKeyframe: entry.isKeyframe,
      onFrameClosed: this.makeOnceCloseCallback(),
    };
  }

  /** Clear all cached frames for a single topic (e.g. timestamp regression or track disposal). */
  public clearTopic(topic: string): void {
    const topicMap = this.l2ByTopic.get(topic);
    if (topicMap != undefined) {
      for (const receiveTimeNs of topicMap.keys()) {
        const key = cacheKey(topic, receiveTimeNs);
        const entry = this.l2Entries.get(key);
        if (entry != undefined) {
          this.l2Bytes = Math.max(0, this.l2Bytes - entry.byteSize);
          this.l2Entries.delete(key);
        }
        this.deleteL1Key(key);
      }
      this.l2ByTopic.delete(topic);
    }
    this.estimatedFrameBytesByTopic.delete(topic);
  }

  /** Immediately close and release every L1 VideoFrame (called on resume, hidden tab, dispose). */
  public purgeL1(): void {
    if (this.l1Entries.size === 0) {
      return;
    }
    for (const entry of this.l1Entries.values()) {
      closeVideoFrameSafe(entry.frame);
      this.tracker?.closed();
    }
    this.l1Entries.clear();
    this.l1Bytes = 0;
  }

  /** Clear both L1 and L2 tiers completely. */
  public clear(): void {
    this.purgeL1();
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

  private evictL2ToBudget(protectedKey?: string): void {
    if (this.l2Bytes <= this.maxL2Bytes) {
      return;
    }
    // Two-pass LRU eviction: evict "normal" streaming/tail frames BEFORE "anchor" frames
    // (seek targets, loop-start rewind anchors, IDR keyframes) so streaming never wipes warm seeks!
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
        this.l2Entries.delete(key);
        this.l2Bytes = Math.max(0, this.l2Bytes - entry.byteSize);
        const topicMap = this.l2ByTopic.get(entry.topic);
        if (topicMap != undefined) {
          topicMap.delete(entry.receiveTimeNs);
          if (topicMap.size === 0) {
            this.l2ByTopic.delete(entry.topic);
          }
        }
        this.deleteL1Key(key);
      }
    }
  }

  private insertL1(entry: L1HotEntry): void {
    if (entry.byteSize > this.maxL1Bytes) {
      closeVideoFrameSafe(entry.frame);
      return;
    }
    this.deleteL1Key(entry.key);
    this.l1Entries.set(entry.key, entry);
    this.l1Bytes += entry.byteSize;
    this.tracker?.acquired();
    this.evictL1ToBudget();
  }

  private evictL1ToBudget(): void {
    const maxEntries = Math.max(1, Math.min(MAX_L1_ENTRIES_PER_TOPIC * this.activeCameraCount, 32));
    for (const [key, entry] of this.l1Entries) {
      if (this.l1Bytes <= this.maxL1Bytes && this.l1Entries.size <= maxEntries) {
        break;
      }
      this.l1Entries.delete(key);
      this.l1Bytes = Math.max(0, this.l1Bytes - entry.byteSize);
      closeVideoFrameSafe(entry.frame);
      this.tracker?.closed();
    }
  }

  private deleteL1Key(key: string): void {
    const existing = this.l1Entries.get(key);
    if (existing == undefined) {
      return;
    }
    this.l1Entries.delete(key);
    this.l1Bytes = Math.max(0, this.l1Bytes - existing.byteSize);
    closeVideoFrameSafe(existing.frame);
    this.tracker?.closed();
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

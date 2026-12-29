// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import { CustomSource, EncodedPacketSink, Input, MP4, VideoSampleSink } from "mediabunny";
import type { EncodedPacket, VideoSample } from "mediabunny";

import { toNanoSec, type Time } from "@foxglove/rostime";

import {
  REMOTE_MP4_CACHE_SIZE_IN_BYTES,
  createMediabunnyMp4SourceOptions,
} from "./MediabunnyMp4Source";
import { RemoteMp4Readable } from "./RemoteMp4Readable";
import type { RemoteVideoFrameProvider } from "./RemoteVideoFrameRegistry";

const MAX_SEQUENTIAL_FRAME_GAP_NS = 2_000_000_000n;
/** Keep at most 2 live HW VideoFrames cached per MP4 track to avoid exhausting GPU surface pools. */
const MAX_LIVE_VIDEO_FRAMES = 2;
/**
 * Paused-only off-surface RAM decoded pixel cache budget per MP4 track (<= 16 MiB).
 * Active forward playback uses 0 MiB and 0 VideoFrame.copyTo() readbacks.
 */
const MAX_PAUSED_OFFSURFACE_CACHE_BYTES = 16 * 1024 * 1024;
/** Number of upcoming frames opportunistically prefetched after sequential forward reads. */
const PREFETCH_AHEAD_FRAMES = 1;
/** Window for auto-detecting resumed sequential forward playback when setPlaybackActive is unused. */
const PLAYBACK_FORWARD_RESUME_WINDOW_MS = 2_500;
/** Idle TTL to purge paused off-surface RAM in worker contexts where document.hidden is unavailable. */
const PAUSED_OFFSURFACE_IDLE_TTL_MS = 15_000;

export type Mp4FrameIndexEntry = {
  timestampNs: bigint;
  durationNs: bigint;
};

export type Mp4MediabunnyInfo = {
  codec: string;
  codecFamily: "avc" | "hevc";
  width: number;
  height: number;
  rotation: number;
  startTimestampSeconds: number;
  durationSeconds: number;
  endTimeNs: bigint;
  frames: readonly Mp4FrameIndexEntry[];
};

type OffSurfacePixelSnapshot = {
  buffer: Uint8Array<ArrayBuffer>;
  format: VideoPixelFormat;
  codedWidth: number;
  codedHeight: number;
  timestamp: number;
  duration?: number;
  displayWidth: number;
  displayHeight: number;
  visibleRect?: { x: number; y: number; width: number; height: number };
  colorSpace?: VideoColorSpaceInit;
  layout?: PlaneLayout[];
  byteSize: number;
};

type CachedDecodedEntry = {
  timestampNs: bigint;
  durationNs: bigint;
  /** Hot live VideoFrame (bounded <= MAX_LIVE_VIDEO_FRAMES total across cache). */
  liveFrame?: VideoFrame;
  /** Decoder-independent RAM snapshot for O(1) backward stepping & re-watch without HW surface pinning. */
  offSurface?: OffSurfacePixelSnapshot;
};

type PendingFrameRequest = {
  timestampNs: bigint;
  resolve: (frame: VideoFrame) => void;
  reject: (error: unknown) => void;
};

function secondsToNanoseconds(seconds: number): bigint {
  if (!Number.isFinite(seconds)) {
    throw new Error(`Invalid MP4 timestamp: ${seconds}`);
  }
  return BigInt(Math.round(seconds * 1e9));
}

function closeVideoFrameSafe(frame: VideoFrame | undefined): void {
  if (frame == undefined) {
    return;
  }
  try {
    frame.close();
  } catch {
    // Ignore double-close errors.
  }
}

function findFrameIndexCovering(
  frames: readonly Mp4FrameIndexEntry[],
  timestampNs: bigint,
): number {
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid]!.timestampNs <= timestampNs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo - 1;
}

async function copyFrameOffSurface(
  frame: VideoFrame,
): Promise<OffSurfacePixelSnapshot | undefined> {
  const format = frame.format;
  if (
    format == undefined ||
    typeof frame.allocationSize !== "function" ||
    typeof frame.copyTo !== "function" ||
    typeof VideoFrame === "undefined"
  ) {
    return undefined;
  }
  try {
    const byteSize = frame.allocationSize();
    if (
      !Number.isFinite(byteSize) ||
      byteSize <= 0 ||
      byteSize > MAX_PAUSED_OFFSURFACE_CACHE_BYTES
    ) {
      return undefined;
    }
    const buffer = new Uint8Array(new ArrayBuffer(byteSize));
    const layout = await frame.copyTo(buffer);
    const vr = frame.visibleRect;
    const cs = frame.colorSpace;
    return {
      buffer,
      format,
      codedWidth: frame.codedWidth,
      codedHeight: frame.codedHeight,
      timestamp: frame.timestamp,
      duration: frame.duration ?? undefined,
      displayWidth: frame.displayWidth > 0 ? frame.displayWidth : frame.codedWidth,
      displayHeight: frame.displayHeight > 0 ? frame.displayHeight : frame.codedHeight,
      visibleRect:
        vr != undefined ? { x: vr.x, y: vr.y, width: vr.width, height: vr.height } : undefined,
      colorSpace: {
        primaries: cs.primaries ?? undefined,
        transfer: cs.transfer ?? undefined,
        matrix: cs.matrix ?? undefined,
        fullRange: cs.fullRange ?? undefined,
      },
      layout,
      byteSize,
    };
  } catch {
    return undefined;
  }
}

function reconstructVideoFrame(snapshot: OffSurfacePixelSnapshot): VideoFrame | undefined {
  if (typeof VideoFrame === "undefined") {
    return undefined;
  }
  try {
    const init: VideoFrameBufferInit = {
      format: snapshot.format,
      codedWidth: snapshot.codedWidth,
      codedHeight: snapshot.codedHeight,
      timestamp: snapshot.timestamp,
      duration: snapshot.duration,
      displayWidth: snapshot.displayWidth,
      displayHeight: snapshot.displayHeight,
      visibleRect: snapshot.visibleRect,
      colorSpace: snapshot.colorSpace,
      layout: snapshot.layout,
    };
    return new VideoFrame(snapshot.buffer, init);
  } catch {
    return undefined;
  }
}

/**
 * Range-backed MP4 index and frame provider. Mediabunny owns random-access-point selection,
 * decode-order submission, presentation-order output, B-frame reordering, and VFR timestamps.
 *
 * Uses a single-decode streaming `VideoSampleSink.samples()` path (avoiding double-GOP decodes
 * from `getSample()` followed by `samples()`), a bounded decoded frame cache (live GPU LRU +
 * off-surface RAM pixel cache for O(1) backward stepping & re-watch), and cancellable forward
 * lookahead prefetch.
 */
export class Mp4MediabunnyController implements RemoteVideoFrameProvider {
  readonly #readable: RemoteMp4Readable;
  #input?: Input;
  #sink?: VideoSampleSink;
  #info?: Mp4MediabunnyInfo;
  #timelineStartTimestamp = 0;

  /** LRU-ordered decoded frame cache keyed by presentation timestampNs. */
  readonly #cache = new Map<bigint, CachedDecodedEntry>();
  /** Timestamp of the most recently decoded sample yielded by #frameIterator (iterator frontier). */
  #iteratorFrontierNs?: bigint;
  #liveFrameCount = 0;
  #offSurfaceBytes = 0;

  #frameIterator?: AsyncGenerator<VideoSample>;
  #pendingFrameRequests: PendingFrameRequest[] = [];
  #processingFrameRequests?: Promise<void>;
  #prefetchToken = 0;
  #prefetchPromise?: Promise<void>;
  #lastRequestedTimestampNs?: bigint;
  #explicitPlaybackActive?: boolean;
  #consecutiveForwardSteps = 0;
  #lastForwardStepWallMs = 0;
  #offSurfaceEpoch = 0;
  #cacheClearEpoch = 0;
  #offSurfaceIdleTimer?: ReturnType<typeof setTimeout>;
  #visibilityHandler?: () => void;
  #disposed = false;

  public constructor(url: string) {
    this.#readable = new RemoteMp4Readable(url, {
      cacheSizeInBytes: REMOTE_MP4_CACHE_SIZE_IN_BYTES,
    });
    if (typeof document !== "undefined") {
      this.#visibilityHandler = () => {
        if (document.hidden || document.visibilityState === "hidden") {
          this.#prefetchToken++;
          this.#clearCache();
        }
      };
      document.addEventListener("visibilitychange", this.#visibilityHandler);
    }
  }

  public async initialize(): Promise<Mp4MediabunnyInfo> {
    if (this.#info) {
      return this.#info;
    }
    if (this.#disposed) {
      throw new Error("The remote MP4 decoder has been disposed");
    }

    const source = new CustomSource(createMediabunnyMp4SourceOptions(this.#readable));
    const input = new Input({ source, formats: [MP4] });
    this.#input = input;

    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track) {
        throw new Error("The MP4 does not contain a video track");
      }

      const [decoderConfig, codecFamily] = await Promise.all([
        track.getDecoderConfig(),
        track.getCodec(),
      ]);
      if (!decoderConfig || (codecFamily !== "avc" && codecFamily !== "hevc")) {
        throw new Error("Only H.264 and H.265 MP4 video tracks are supported");
      }
      if (!(await track.canDecode())) {
        throw new Error(
          `This browser's WebCodecs implementation cannot decode ${decoderConfig.codec}`,
        );
      }

      const [firstTimestamp, metadataDuration, width, height, rotation] = await Promise.all([
        track.getFirstTimestamp(),
        track.getDurationFromMetadata(),
        track.getDisplayWidth(),
        track.getDisplayHeight(),
        track.getRotation(),
      ]);
      const timelineStartTimestamp = Math.max(0, firstTimestamp);
      const packetSink = new EncodedPacketSink(track);
      const packets: EncodedPacket[] = [];
      for await (const packet of packetSink.packets(undefined, undefined, {
        metadataOnly: true,
      })) {
        if (packet.timestamp + packet.duration >= timelineStartTimestamp) {
          packets.push(packet);
        }
      }
      if (packets.length === 0) {
        throw new Error("The MP4 video track contains no frames");
      }

      const frames = packets
        .map((packet) => ({
          timestampNs: secondsToNanoseconds(packet.timestamp - timelineStartTimestamp),
          durationNs: secondsToNanoseconds(packet.duration),
          sequenceNumber: packet.sequenceNumber,
        }))
        .filter((frame) => frame.timestampNs + frame.durationNs > 0n)
        .sort((left, right) => {
          if (left.timestampNs !== right.timestampNs) {
            return left.timestampNs < right.timestampNs ? -1 : 1;
          }
          return left.sequenceNumber - right.sequenceNumber;
        })
        // Pre-roll samples (edit-list trims) can start before the timeline while remaining visible
        // at the start. Clamp them to 0 so backfill never emits negative receive times, which
        // getFrame() would reject as outside the timeline.
        .map(({ timestampNs, durationNs }) =>
          timestampNs < 0n
            ? { timestampNs: 0n, durationNs: timestampNs + durationNs }
            : { timestampNs, durationNs },
        );

      const lastFrame = frames[frames.length - 1]!;
      const frameEndNs = lastFrame.timestampNs + lastFrame.durationNs;
      const metadataEndNs =
        metadataDuration == undefined
          ? 0n
          : secondsToNanoseconds(metadataDuration - timelineStartTimestamp);
      const endTimeNs = frameEndNs > metadataEndNs ? frameEndNs : metadataEndNs;
      if (endTimeNs <= 0n) {
        throw new Error(`The MP4 has an invalid video duration: ${metadataDuration}`);
      }

      this.#timelineStartTimestamp = timelineStartTimestamp;
      this.#sink = new VideoSampleSink(track);
      this.#info = {
        codec: decoderConfig.codec,
        codecFamily,
        width,
        height,
        rotation,
        startTimestampSeconds: timelineStartTimestamp,
        durationSeconds: Number(endTimeNs) / 1e9,
        endTimeNs,
        frames,
      };
      return this.#info;
    } catch (error) {
      input.dispose();
      this.#input = undefined;
      throw error;
    }
  }

  public async getFrame(timestamp: Time): Promise<VideoFrame> {
    if (this.#disposed) {
      throw new Error("The remote MP4 decoder has been disposed");
    }
    this.#prefetchToken++;
    const timestampNs = toNanoSec(timestamp);
    return await new Promise<VideoFrame>((resolve, reject) => {
      this.#pendingFrameRequests.push({ timestampNs, resolve, reject });
      this.#startProcessingFrameRequests();
    });
  }

  /**
   * Explicitly switches playback mode: active playback enforces 0 MiB / 0 copyTo() off-surface
   * caching and immediately purges any paused off-surface cache; paused mode enables up to
   * 16 MiB/track of off-surface caching for interactive stepping.
   */
  // eslint-disable-next-line @coscene-io/no-boolean-parameters
  public setPlaybackActive(isPlaying: boolean): void {
    this.#explicitPlaybackActive = isPlaying;
    if (isPlaying) {
      this.#clearOffSurfaceCache();
    }
  }

  /** Number of cached decoded frames currently held (live + off-surface). */
  public getCachedFrameCount(): number {
    return this.#cache.size;
  }

  /** Number of live hardware VideoFrame surfaces currently retained in the cache. */
  public getLiveFrameCount(): number {
    return this.#liveFrameCount;
  }

  /** Current bytes held in the paused-only off-surface RAM cache (0 during playback). */
  public getOffSurfaceCacheBytes(): number {
    return this.#offSurfaceBytes;
  }

  #isDisposed(): boolean {
    return this.#disposed;
  }

  public async dispose(): Promise<void> {
    this.#disposed = true;
    this.#prefetchToken++;
    this.#cancelOffSurfaceIdleTimer();
    if (this.#visibilityHandler != undefined && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.#visibilityHandler);
      this.#visibilityHandler = undefined;
    }
    const error = new Error("The remote MP4 decoder has been disposed");
    for (const request of this.#pendingFrameRequests.splice(0)) {
      request.reject(error);
    }
    // Dispose the input before waiting on frame work: Mediabunny cancels in-flight reads and sink
    // operations on dispose, so a frame request blocked on a slow range request cannot stall
    // teardown until the network settles.
    this.#input?.dispose();
    this.#input = undefined;
    await this.#processingFrameRequests;
    await this.#prefetchPromise;
    await this.#stopFrameIterator();
    this.#clearCache();
    this.#iteratorFrontierNs = undefined;
    this.#lastRequestedTimestampNs = undefined;
    this.#sink = undefined;
    this.#info = undefined;
  }

  async #getFrameInternal(
    timestampNs: bigint,
    options: { allowOffSurface: boolean },
  ): Promise<VideoFrame> {
    if (this.#disposed) {
      throw new Error("The remote MP4 decoder has been disposed");
    }
    const info = await this.initialize();
    if (timestampNs < 0n || timestampNs > info.endTimeNs) {
      throw new Error(`MP4 frame time ${timestampNs}ns is outside the video timeline`);
    }

    // 1. O(1) cache hit (instant backward stepping, scrubbing, and re-watch loops — 0 decodes!).
    const cachedHit = await this.#checkoutFromCache(timestampNs, options);
    if (cachedHit != undefined) {
      return cachedHit;
    }

    // 2. Continue active sequential stream without re-seeking if within MAX_SEQUENTIAL_FRAME_GAP_NS.
    const canContinueSequentially =
      this.#frameIterator != undefined &&
      this.#iteratorFrontierNs != undefined &&
      timestampNs >= this.#iteratorFrontierNs &&
      timestampNs - this.#iteratorFrontierNs <= MAX_SEQUENTIAL_FRAME_GAP_NS;
    if (canContinueSequentially) {
      const streamed = await this.#advanceIteratorTo(timestampNs, options);
      if (streamed != undefined) {
        return streamed;
      }
    }

    // 3. Single-pass streaming seek via `samples()` starting at the target frame's exact start
    // timestamp (decodes the GOP ONCE instead of `getSample()` + `samples()` double-decoding!).
    await this.#stopFrameIterator();
    const frameIdx = findFrameIndexCovering(info.frames, timestampNs);
    const frameEntry = frameIdx >= 0 ? info.frames[frameIdx] : undefined;
    const seekStartNs =
      frameEntry != undefined &&
      timestampNs >= frameEntry.timestampNs &&
      timestampNs < frameEntry.timestampNs + frameEntry.durationNs
        ? frameEntry.timestampNs
        : timestampNs;
    const startSec = this.#timelineStartTimestamp + Math.max(0, Number(seekStartNs) / 1e9 - 1e-6);
    const endSec = this.#timelineStartTimestamp + info.durationSeconds;

    this.#frameIterator = this.#requireSink().samples(startSec, endSec);
    this.#iteratorFrontierNs = undefined;

    const directHit = await this.#advanceIteratorTo(timestampNs, options);
    if (directHit != undefined) {
      return directHit;
    }

    // 4. Fallback to `getSample()` when `samples()` yields no sample covering `timestampNs`
    // (e.g. edit-list boundaries or mock sinks in unit tests). Do NOT re-open `samples()` at the
    // same timestamp immediately — wait until a subsequent sequential read actually needs it.
    await this.#stopFrameIterator();
    const sample = await this.#requireSink().getSample(
      this.#timelineStartTimestamp + Number(timestampNs) / 1e9,
    );
    if (!sample) {
      throw new Error(`No decoded MP4 frame is available at ${timestampNs}ns`);
    }
    const sampleTsNs = secondsToNanoseconds(sample.timestamp - this.#timelineStartTimestamp);
    const sampleDurNs = secondsToNanoseconds(sample.duration);
    const decodedFrame = sample.toVideoFrame();
    sample.close();

    const stored = await this.#storeInCache(sampleTsNs, sampleDurNs, decodedFrame, options);
    const out = this.#cloneFromEntry(stored);
    if (out != undefined) {
      return out;
    }
    throw new Error(`Failed to clone decoded MP4 frame at ${timestampNs}ns`);
  }

  async #advanceIteratorTo(
    targetTimestampNs: bigint,
    options: { allowOffSurface: boolean },
  ): Promise<VideoFrame | undefined> {
    const iterator = this.#frameIterator;
    if (!iterator) {
      return undefined;
    }

    let matchedEntry: CachedDecodedEntry | undefined;
    while (!this.#disposed && this.#frameIterator === iterator) {
      const result = await iterator.next();
      if (result.done === true) {
        if (this.#frameIterator === iterator) {
          this.#frameIterator = undefined;
          this.#iteratorFrontierNs = undefined;
        }
        break;
      }
      const sample = result.value;
      const sampleTsNs = secondsToNanoseconds(sample.timestamp - this.#timelineStartTimestamp);
      const sampleDurNs = secondsToNanoseconds(sample.duration);
      const videoFrame = sample.toVideoFrame();
      sample.close();

      if (this.#iteratorFrontierNs != undefined && sampleTsNs <= this.#iteratorFrontierNs) {
        closeVideoFrameSafe(videoFrame);
        continue;
      }
      this.#iteratorFrontierNs = sampleTsNs;

      const entry = await this.#storeInCache(sampleTsNs, sampleDurNs, videoFrame, options);
      if (
        targetTimestampNs >= entry.timestampNs &&
        targetTimestampNs < entry.timestampNs + entry.durationNs
      ) {
        matchedEntry = entry;
        break;
      }
      if (entry.timestampNs > targetTimestampNs) {
        // Overshot target (e.g. gap or edit list); leave sample cached and let caller fallback.
        break;
      }
    }

    if (matchedEntry != undefined) {
      return this.#cloneFromEntry(matchedEntry);
    }
    return await this.#checkoutFromCache(targetTimestampNs, options);
  }

  #scheduleForwardPrefetch(currentTimestampNs: bigint): void {
    if (
      this.#disposed ||
      this.#explicitPlaybackActive === false ||
      (typeof document !== "undefined" &&
        (document.hidden || document.visibilityState === "hidden")) ||
      this.#frameIterator == undefined ||
      this.#pendingFrameRequests.length > 0 ||
      this.#prefetchPromise != undefined
    ) {
      return;
    }
    const info = this.#info;
    if (!info) {
      return;
    }
    // Never prefetch if the iterator frontier is already >= PREFETCH_AHEAD_FRAMES ahead
    // of currentTimestampNs (prevents wasted decodes and cache eviction on cache hits).
    const currentIdx = findFrameIndexCovering(info.frames, currentTimestampNs);
    const targetAheadIdx = Math.min(
      info.frames.length - 1,
      Math.max(0, currentIdx) + PREFETCH_AHEAD_FRAMES,
    );
    const targetAheadNs = info.frames[targetAheadIdx]?.timestampNs ?? currentTimestampNs;
    if (this.#iteratorFrontierNs != undefined && this.#iteratorFrontierNs >= targetAheadNs) {
      return;
    }

    const token = ++this.#prefetchToken;
    const clearEpoch = this.#cacheClearEpoch;
    const iterator = this.#frameIterator;
    const maxPrefetchNs = currentTimestampNs + MAX_SEQUENTIAL_FRAME_GAP_NS;
    this.#prefetchPromise = (async () => {
      try {
        // Yield once so caller/new requests always take priority over speculative prefetch.
        await Promise.resolve();
        let prefetched = 0;
        while (
          !this.#disposed &&
          token === this.#prefetchToken &&
          clearEpoch === this.#cacheClearEpoch &&
          this.#pendingFrameRequests.length === 0 &&
          this.#frameIterator === iterator &&
          prefetched < PREFETCH_AHEAD_FRAMES
        ) {
          if (
            this.#iteratorFrontierNs != undefined &&
            (this.#iteratorFrontierNs >= targetAheadNs || this.#iteratorFrontierNs >= maxPrefetchNs)
          ) {
            break;
          }
          const result = await iterator.next();
          if (result.done === true) {
            if (this.#frameIterator === iterator) {
              this.#frameIterator = undefined;
              this.#iteratorFrontierNs = undefined;
            }
            break;
          }
          const sample = result.value;
          const sampleTsNs = secondsToNanoseconds(sample.timestamp - this.#timelineStartTimestamp);
          const sampleDurNs = secondsToNanoseconds(sample.duration);
          const videoFrame = sample.toVideoFrame();
          sample.close();
          const hidden =
            typeof document !== "undefined" &&
            (document.hidden || document.visibilityState === "hidden");
          if (this.#isDisposed() || clearEpoch !== this.#cacheClearEpoch || hidden) {
            closeVideoFrameSafe(videoFrame);
            if (this.#frameIterator === iterator) {
              await this.#stopFrameIterator();
            }
            break;
          }
          if (this.#iteratorFrontierNs != undefined && sampleTsNs <= this.#iteratorFrontierNs) {
            closeVideoFrameSafe(videoFrame);
            continue;
          }
          this.#iteratorFrontierNs = sampleTsNs;
          await this.#storeInCache(sampleTsNs, sampleDurNs, videoFrame, {
            allowOffSurface: false,
          });
          prefetched++;
        }
      } catch {
        // Ignore speculative prefetch cancellation / dispose errors.
      } finally {
        this.#prefetchPromise = undefined;
      }
    })();
  }

  async #checkoutFromCache(
    timestampNs: bigint,
    options: { allowOffSurface: boolean },
  ): Promise<VideoFrame | undefined> {
    let matched = this.#cache.get(timestampNs);
    if (matched == undefined) {
      // Check covering interval [entry.timestampNs, entry.timestampNs + entry.durationNs).
      for (const entry of this.#cache.values()) {
        if (
          timestampNs >= entry.timestampNs &&
          timestampNs < entry.timestampNs + entry.durationNs
        ) {
          matched = entry;
          break;
        }
      }
    }
    if (matched == undefined) {
      return undefined;
    }
    // If a playback-prefetched live frame is accessed while paused, capture its off-surface
    // snapshot lazily (<= 16 MiB/track) so stepping past it still keeps it available for -1 step.
    if (
      options.allowOffSurface &&
      matched.liveFrame != undefined &&
      matched.offSurface == undefined
    ) {
      const offSurfaceEpoch = this.#offSurfaceEpoch;
      const offSurface = await copyFrameOffSurface(matched.liveFrame);
      if (
        !this.#isDisposed() &&
        offSurface != undefined &&
        this.#explicitPlaybackActive !== true &&
        offSurfaceEpoch === this.#offSurfaceEpoch &&
        this.#cache.get(matched.timestampNs) === matched
      ) {
        matched.offSurface = offSurface;
        this.#offSurfaceBytes += offSurface.byteSize;
        this.#evictCacheIfNeeded(matched.timestampNs);
        this.#refreshOffSurfaceIdleTimer();
      }
    }
    if (this.#isDisposed()) {
      return undefined;
    }
    const frame = this.#cloneFromEntry(matched);
    if (frame != undefined) {
      this.#touchCacheEntry(matched);
      if (matched.offSurface != undefined) {
        this.#refreshOffSurfaceIdleTimer();
      }
      return frame;
    }
    return undefined;
  }

  #cloneFromEntry(entry: CachedDecodedEntry): VideoFrame | undefined {
    if (entry.liveFrame != undefined) {
      try {
        return entry.liveFrame.clone();
      } catch {
        // Live handle was detached/closed; fall through to off-surface snapshot if present.
        this.#dropLiveFrame(entry);
      }
    }
    if (entry.offSurface != undefined) {
      return reconstructVideoFrame(entry.offSurface);
    }
    return undefined;
  }

  async #storeInCache(
    timestampNs: bigint,
    durationNs: bigint,
    frame: VideoFrame,
    options: { allowOffSurface: boolean },
  ): Promise<CachedDecodedEntry> {
    const existing = this.#cache.get(timestampNs);
    if (existing != undefined) {
      this.#removeCacheEntry(existing);
    }

    // Only copy off-surface when paused/stepping backward (0 copyTo() readbacks during playback!).
    const offSurfaceEpoch = this.#offSurfaceEpoch;
    const rawOffSurface = options.allowOffSurface ? await copyFrameOffSurface(frame) : undefined;
    if (this.#isDisposed()) {
      closeVideoFrameSafe(frame);
      return {
        timestampNs,
        durationNs: durationNs > 0n ? durationNs : 1n,
        liveFrame: undefined,
        offSurface: undefined,
      };
    }
    const offSurface =
      rawOffSurface != undefined &&
      this.#explicitPlaybackActive !== true &&
      offSurfaceEpoch === this.#offSurfaceEpoch
        ? rawOffSurface
        : undefined;

    const entry: CachedDecodedEntry = {
      timestampNs,
      durationNs: durationNs > 0n ? durationNs : 1n,
      liveFrame: frame,
      offSurface,
    };
    this.#cache.set(timestampNs, entry);
    this.#liveFrameCount++;
    if (offSurface != undefined) {
      this.#offSurfaceBytes += offSurface.byteSize;
      this.#refreshOffSurfaceIdleTimer();
    }

    this.#evictCacheIfNeeded(timestampNs);
    return entry;
  }

  #touchCacheEntry(entry: CachedDecodedEntry): void {
    this.#cache.delete(entry.timestampNs);
    this.#cache.set(entry.timestampNs, entry);
  }

  #dropLiveFrame(entry: CachedDecodedEntry): void {
    if (entry.liveFrame != undefined) {
      closeVideoFrameSafe(entry.liveFrame);
      entry.liveFrame = undefined;
      this.#liveFrameCount = Math.max(0, this.#liveFrameCount - 1);
    }
  }

  #removeCacheEntry(entry: CachedDecodedEntry): void {
    this.#cache.delete(entry.timestampNs);
    this.#dropLiveFrame(entry);
    if (entry.offSurface != undefined) {
      this.#offSurfaceBytes = Math.max(0, this.#offSurfaceBytes - entry.offSurface.byteSize);
      entry.offSurface = undefined;
    }
  }

  #evictCacheIfNeeded(keepTimestampNs: bigint): void {
    // 1. Demote oldest live HW VideoFrames once live count exceeds MAX_LIVE_VIDEO_FRAMES.
    // Entries with an off-surface snapshot stay cached in RAM (0 pinned HW surfaces!).
    if (this.#liveFrameCount > MAX_LIVE_VIDEO_FRAMES) {
      for (const entry of [...this.#cache.values()]) {
        if (this.#liveFrameCount <= MAX_LIVE_VIDEO_FRAMES) {
          break;
        }
        if (entry.timestampNs === keepTimestampNs || entry.liveFrame == undefined) {
          continue;
        }
        this.#dropLiveFrame(entry);
        if (entry.offSurface == undefined) {
          this.#cache.delete(entry.timestampNs);
        }
      }
    }

    // 2. Enforce paused-only off-surface system RAM byte budget (<= 16 MiB/track LRU eviction).
    if (this.#offSurfaceBytes > MAX_PAUSED_OFFSURFACE_CACHE_BYTES) {
      for (const entry of [...this.#cache.values()]) {
        if (this.#offSurfaceBytes <= MAX_PAUSED_OFFSURFACE_CACHE_BYTES) {
          break;
        }
        if (entry.timestampNs === keepTimestampNs || entry.offSurface == undefined) {
          continue;
        }
        this.#removeCacheEntry(entry);
      }
    }
  }

  #cancelOffSurfaceIdleTimer(): void {
    if (this.#offSurfaceIdleTimer != undefined) {
      clearTimeout(this.#offSurfaceIdleTimer);
      this.#offSurfaceIdleTimer = undefined;
    }
  }

  #refreshOffSurfaceIdleTimer(): void {
    this.#cancelOffSurfaceIdleTimer();
    if (this.#disposed || this.#offSurfaceBytes <= 0) {
      return;
    }
    this.#offSurfaceIdleTimer = setTimeout(() => {
      this.#offSurfaceIdleTimer = undefined;
      if (!this.#disposed) {
        this.#clearOffSurfaceCache();
      }
    }, PAUSED_OFFSURFACE_IDLE_TTL_MS);
    const timerWithUnref = this.#offSurfaceIdleTimer as unknown as { unref?: () => void };
    if (typeof timerWithUnref.unref === "function") {
      timerWithUnref.unref();
    }
  }

  #clearOffSurfaceCache(): void {
    this.#offSurfaceEpoch++;
    this.#cancelOffSurfaceIdleTimer();
    for (const [key, entry] of [...this.#cache.entries()]) {
      if (entry.offSurface != undefined) {
        this.#offSurfaceBytes = Math.max(0, this.#offSurfaceBytes - entry.offSurface.byteSize);
        entry.offSurface = undefined;
        if (entry.liveFrame == undefined) {
          this.#cache.delete(key);
        }
      }
    }
    this.#offSurfaceBytes = 0;
  }

  #clearCache(): void {
    this.#offSurfaceEpoch++;
    this.#cacheClearEpoch++;
    this.#cancelOffSurfaceIdleTimer();
    for (const entry of this.#cache.values()) {
      closeVideoFrameSafe(entry.liveFrame);
      entry.liveFrame = undefined;
      entry.offSurface = undefined;
    }
    this.#cache.clear();
    this.#liveFrameCount = 0;
    this.#offSurfaceBytes = 0;
  }

  #startProcessingFrameRequests(): void {
    this.#processingFrameRequests ??= this.#processFrameRequests().finally(() => {
      this.#processingFrameRequests = undefined;
      if (!this.#disposed && this.#pendingFrameRequests.length > 0) {
        this.#startProcessingFrameRequests();
      }
    });
  }

  async #processFrameRequests(): Promise<void> {
    let lastProcessedTimestampNs: bigint | undefined;
    let shouldPrefetchAfterIdle = false;

    while (!this.#disposed && this.#pendingFrameRequests.length > 0) {
      // Requests from different renderables can be pending at the same time, and each can still be
      // current for its own consumer. Only coalesce requests for the exact same presentation time.
      const requestsByTimestamp = new Map<bigint, PendingFrameRequest[]>();
      for (const request of this.#pendingFrameRequests.splice(0)) {
        const requests = requestsByTimestamp.get(request.timestampNs);
        if (requests) {
          requests.push(request);
        } else {
          requestsByTimestamp.set(request.timestampNs, [request]);
        }
      }

      for (const [timestampNs, requests] of requestsByTimestamp) {
        // Ensure any speculative prefetch step has fully yielded before touching #frameIterator.
        if (this.#prefetchPromise != undefined) {
          this.#prefetchToken++;
          await this.#prefetchPromise;
        }
        const isBackwardStep =
          this.#lastRequestedTimestampNs != undefined &&
          timestampNs < this.#lastRequestedTimestampNs;
        const isForwardStep =
          this.#lastRequestedTimestampNs != undefined &&
          timestampNs > this.#lastRequestedTimestampNs;
        this.#lastRequestedTimestampNs = timestampNs;

        if (isForwardStep) {
          const nowMs = performance.now();
          if (nowMs - this.#lastForwardStepWallMs <= PLAYBACK_FORWARD_RESUME_WINDOW_MS) {
            this.#consecutiveForwardSteps++;
          } else {
            this.#consecutiveForwardSteps = 1;
          }
          this.#lastForwardStepWallMs = nowMs;
          if (
            this.#explicitPlaybackActive === true ||
            (this.#explicitPlaybackActive == undefined && this.#consecutiveForwardSteps >= 2)
          ) {
            this.#clearOffSurfaceCache();
          }
        } else if (isBackwardStep) {
          this.#consecutiveForwardSteps = 0;
        }

        const allowOffSurface =
          this.#explicitPlaybackActive === false ||
          (this.#explicitPlaybackActive == undefined && isBackwardStep);

        try {
          const frame = await this.#getFrameInternal(timestampNs, { allowOffSurface });
          lastProcessedTimestampNs = timestampNs;
          shouldPrefetchAfterIdle = !isBackwardStep;
          for (let index = 0; index < requests.length; index++) {
            requests[index]!.resolve(index === requests.length - 1 ? frame : frame.clone());
          }
        } catch (error) {
          shouldPrefetchAfterIdle = false;
          for (const request of requests) {
            request.reject(error);
          }
        }
      }
    }

    // Launch speculative forward lookahead ONLY once completely idle and not stepping backward.
    if (
      !this.#disposed &&
      this.#pendingFrameRequests.length === 0 &&
      shouldPrefetchAfterIdle &&
      lastProcessedTimestampNs != undefined
    ) {
      this.#scheduleForwardPrefetch(lastProcessedTimestampNs);
    }
  }

  async #stopFrameIterator(): Promise<void> {
    const iterator = this.#frameIterator;
    this.#frameIterator = undefined;
    this.#iteratorFrontierNs = undefined;
    try {
      await iterator?.return(undefined);
    } catch {
      // The iterator may reject while tearing down a disposed input; stopping must not throw.
    }
  }

  #requireSink(): VideoSampleSink {
    if (!this.#sink) {
      throw new Error("The remote MP4 decoder is not initialized");
    }
    return this.#sink;
  }
}

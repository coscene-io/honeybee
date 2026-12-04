// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264, H265 } from "@foxglove/den/video";
import { Time, compare, fromNanoSec, toNanoSec } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";
import { playbackPerformanceMetrics } from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import { hasIntegerTime } from "@foxglove/studio-base/util/time";

const VIDEO_FORMATS = new Set(["h264", "h265"]);
export const DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const MIN_VIDEO_GOP_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_KEYFRAME_INDEX_MAX_ENTRIES_PER_TOPIC = 20_000;

type PerformanceWithMemory = Performance & {
  memory?: {
    jsHeapSizeLimit?: number;
    usedJSHeapSize?: number;
  };
};

/**
 * Compute a heap-aware per-track GOP cache byte budget:
 * `clamp(16 MiB, min(64 MiB, 10% free JS heap), 64 MiB)` when `performance.memory` is exposed,
 * falling back to `DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES` (64 MiB).
 */
export function computeVideoGopCacheMaxBytes(
  perf: PerformanceWithMemory | undefined = typeof performance !== "undefined"
    ? performance
    : undefined,
): number {
  const limit = perf?.memory?.jsHeapSizeLimit;
  const used = perf?.memory?.usedJSHeapSize;
  if (
    typeof limit !== "number" ||
    !Number.isFinite(limit) ||
    limit <= 0 ||
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0
  ) {
    return DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES;
  }
  const freeHeapBytes = Math.max(0, limit - used);
  const tenPercentFree = Math.floor(freeHeapBytes * 0.1);
  return Math.max(
    MIN_VIDEO_GOP_CACHE_MAX_BYTES,
    Math.min(DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES, tenPercentFree),
  );
}

type CompressedVideoLike = {
  timestamp: Time;
  frame_id: string;
  format: string;
  data: Uint8Array | readonly number[];
};

type CachedVideoFrame = {
  messageEvent: MessageEvent;
  receiveTimeNs: bigint;
  publishTimeNs: bigint;
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
  byteLength: number;
  insertionOrder: number;
};

function recordCacheLookup(frames: MessageEvent[] | undefined): MessageEvent[] | undefined {
  playbackPerformanceMetrics.recordGopCacheLookup(frames != undefined ? "hit" : "miss");
  return frames;
}

export type VideoFrameInfo = {
  frame: CompressedVideoLike;
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
  byteLength: number;
};

export type PreParsedVideoFrameInfo = {
  isKeyframe: boolean;
  mayNeedRewrite: boolean;
  byteLength?: number;
};

export type VideoFrameInfoLookup = (
  msg: MessageEvent,
) => VideoFrameInfo | PreParsedVideoFrameInfo | undefined;

export function parseVideoFrameInfo(msg: MessageEvent): VideoFrameInfo | undefined {
  const message = msg.message as Partial<CompressedVideoLike> | undefined;
  if (
    message == undefined ||
    !hasIntegerTime(message.timestamp) ||
    typeof message.frame_id !== "string" ||
    typeof message.format !== "string" ||
    !VIDEO_FORMATS.has(message.format) ||
    (!(message.data instanceof Uint8Array) && !Array.isArray(message.data)) ||
    message.data.length === 0
  ) {
    return undefined;
  }

  try {
    switch (message.format) {
      case "h264": {
        if (!H264.IsAnnexB(message.data)) {
          return undefined;
        }
        const h264Info = H264.GetFrameInfo(message.data);
        return {
          frame: message as CompressedVideoLike,
          isKeyframe: h264Info.isKeyFrame,
          mayNeedRewrite: h264Info.mayNeedRewrite,
          byteLength: message.data.length,
        };
      }
      case "h265": {
        if (!H265.IsAnnexB(message.data)) {
          return undefined;
        }
        const h265Info = H265.GetFrameInfo(message.data);
        return {
          frame: message as CompressedVideoLike,
          isKeyframe: h265Info.isKeyFrame,
          mayNeedRewrite: h265Info.mayNeedRewrite,
          byteLength: message.data.length,
        };
      }
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

/** Compare validated video messages without conflating distinct frames with equal timestamps. */
export function sameVideoFrameMessage(left: MessageEvent, right: MessageEvent): boolean {
  if (
    left.topic !== right.topic ||
    left.schemaName !== right.schemaName ||
    compare(left.receiveTime, right.receiveTime) !== 0
  ) {
    return false;
  }
  const leftMessage = left.message as CompressedVideoLike;
  const rightMessage = right.message as CompressedVideoLike;
  if (
    compare(leftMessage.timestamp, rightMessage.timestamp) !== 0 ||
    leftMessage.frame_id !== rightMessage.frame_id ||
    leftMessage.format !== rightMessage.format
  ) {
    return false;
  }
  if (leftMessage.data === rightMessage.data) {
    return true;
  }
  if (leftMessage.data.length !== rightMessage.data.length) {
    return false;
  }
  for (let index = 0; index < leftMessage.data.length; index++) {
    if (leftMessage.data[index] !== rightMessage.data[index]) {
      return false;
    }
  }
  return true;
}

export class VideoGopCache {
  readonly #rangesByTopic = new Map<string, CachedVideoRange[]>();
  /**
   * framesForTopic's last listing per topic. Every mutation drops them all, so a listing never
   * outlives (or keeps alive) frames the cache evicted.
   */
  readonly #topicListings = new Map<string, MessageEvent[]>();
  readonly #activeRangeByTopic = new Map<string, CachedVideoRange>();
  readonly #topicsAwaitingPostSeekFrame = new Set<string>();
  // Sorted keyframe receive times per topic. Kept independent of the frame LRU so it survives
  // #pruneToBudget eviction: even after a region's frame data is evicted we still know where the
  // keyframes are, so a later seek can read exactly [keyframe, target] instead of guessing windows.
  readonly #keyframeReceiveTimesByTopic = new Map<string, bigint[]>();
  /** Per-cache parsed metadata for cached immutable MessageEvent wrappers (zero re-scan on lookup). */
  readonly #frameMetaByMessage = new WeakMap<
    MessageEvent,
    { isKeyframe: boolean; mayNeedRewrite: boolean }
  >();
  readonly #maxBytes: number;
  readonly #maxKeyframeIndexEntriesPerTopic: number;
  #byteSize = 0;
  #nextFrameInsertionOrder = 0;
  #targetReceiveTimeNs = 0n;

  public constructor(
    options: { maxBytes?: number; maxKeyframeIndexEntriesPerTopic?: number } = {},
  ) {
    this.#maxBytes = options.maxBytes ?? DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES;
    this.#maxKeyframeIndexEntriesPerTopic =
      options.maxKeyframeIndexEntriesPerTopic ?? DEFAULT_KEYFRAME_INDEX_MAX_ENTRIES_PER_TOPIC;
  }

  /** Retrieve cached parse metadata for a MessageEvent previously added to this cache. */
  public getFrameInfo(
    msg: MessageEvent,
  ): { isKeyframe: boolean; mayNeedRewrite: boolean } | undefined {
    return this.#frameMetaByMessage.get(msg);
  }

  public addFrame(
    msg: MessageEvent,
    preParsed?: VideoFrameInfo | PreParsedVideoFrameInfo,
  ): boolean {
    this.#changed();
    const cachedFrame = cachedVideoFrame(msg, this.#nextFrameInsertionOrder, preParsed);
    if (cachedFrame == undefined) {
      return false;
    }
    this.#frameMetaByMessage.set(msg, {
      isKeyframe: cachedFrame.isKeyframe,
      mayNeedRewrite: cachedFrame.mayNeedRewrite,
    });
    this.#nextFrameInsertionOrder++;

    this.#targetReceiveTimeNs = cachedFrame.receiveTimeNs;
    this.#recordKeyframe(cachedFrame);

    const ranges = this.#rangesByTopic.get(msg.topic) ?? [];
    let range = this.#activeRangeByTopic.get(msg.topic);
    range ??= ranges.find((entry) => entry.overlapsPublishTime(cachedFrame.publishTimeNs));
    const isPostSeekFrame = this.#topicsAwaitingPostSeekFrame.delete(msg.topic);
    if (isPostSeekFrame && range != undefined) {
      // If the first post-seek frame lands inside an already-cached GOP, discard that range's
      // later frames before appending it. Otherwise a backward seek could produce
      // key...future...target in one physical decode batch.
      this.#byteSize -= range.truncateAfterFrame(cachedFrame);
    }
    if (range == undefined || !ranges.includes(range)) {
      range = new CachedVideoRange();
      ranges.push(range);
      this.#rangesByTopic.set(msg.topic, ranges);
    }

    // A seek backfill can wrap the already-cached boundary frame in a new message/payload object.
    // Deduplicate only this boundary; ordinary playback may contain genuinely repeated messages.
    const previousFrame = range.frames.at(-1);
    if (
      !isPostSeekFrame ||
      previousFrame == undefined ||
      !sameVideoFrameMessage(previousFrame.messageEvent, msg)
    ) {
      this.#byteSize += range.addFrame(cachedFrame);
    }
    this.#activeRangeByTopic.set(msg.topic, range);
    this.#mergeOverlappingRanges(msg.topic);
    this.#pruneToBudget();
    return true;
  }

  public addKnownKeyframeReceiveTime(topic: string, receiveTime: Time): void {
    this.#recordKeyframeReceiveTime(topic, toNanoSec(receiveTime));
  }

  public handleSeek(targetTime: Time): void {
    this.#changed();
    this.#targetReceiveTimeNs = toNanoSec(targetTime);
    this.#topicsAwaitingPostSeekFrame.clear();
    for (const topic of this.#rangesByTopic.keys()) {
      this.#topicsAwaitingPostSeekFrame.add(topic);
    }
    this.#activeRangeByTopic.clear();
  }

  public addFrameRange(
    messages: readonly MessageEvent[],
    frameInfoLookup?: VideoFrameInfoLookup,
  ): void {
    this.#changed();
    if (messages.length === 0) {
      return;
    }

    const framesByTopic = new Map<string, CachedVideoFrame[]>();
    for (const msg of messages) {
      const frame = cachedVideoFrame(msg, this.#nextFrameInsertionOrder, frameInfoLookup?.(msg));
      if (frame == undefined) {
        continue;
      }
      this.#frameMetaByMessage.set(msg, {
        isKeyframe: frame.isKeyframe,
        mayNeedRewrite: frame.mayNeedRewrite,
      });
      this.#nextFrameInsertionOrder++;
      this.#recordKeyframe(frame);
      const frames = framesByTopic.get(msg.topic) ?? [];
      frames.push(frame);
      framesByTopic.set(msg.topic, frames);
    }

    for (const [topic, frames] of framesByTopic) {
      if (frames.length === 0) {
        continue;
      }
      let ranges = this.#rangesByTopic.get(topic);
      if (ranges == undefined) {
        ranges = [];
        this.#rangesByTopic.set(topic, ranges);
      }

      const range = new CachedVideoRange();
      this.#topicsAwaitingPostSeekFrame.delete(topic);
      for (const frame of frames) {
        this.#byteSize += range.addFrame(frame);
      }
      ranges.push(range);
      this.#activeRangeByTopic.set(topic, range);
      this.#targetReceiveTimeNs = range.lastReceiveTime();
      this.#mergeOverlappingRanges(topic);
      this.#pruneToBudget();
    }
  }

  public addFrames(
    messages: readonly MessageEvent[],
    frameInfoLookup?: VideoFrameInfoLookup,
  ): void {
    for (const msg of messages) {
      this.addFrame(msg, frameInfoLookup?.(msg));
    }
  }

  /**
   * Every frame currently held for a topic, in receive order. Unlike the replay lookups this is
   * not bounded to one GOP, so callers that need the frames around the playhead (the annotation
   * frame window) can read them without decoding. Eviction still applies: the list is only what
   * the cache has kept. The array is reused until the cache changes: callers must not mutate it.
   */
  public framesForTopic(topic: string): MessageEvent[] {
    const listed = this.#topicListings.get(topic);
    if (listed) {
      return listed;
    }
    const ranges = this.#rangesByTopic.get(topic);
    const frames =
      ranges == undefined || ranges.length === 0
        ? []
        : ranges
            .flatMap((range) => range.frames)
            .sort((left, right) =>
              left.receiveTimeNs < right.receiveTimeNs
                ? -1
                : left.receiveTimeNs > right.receiveTimeNs
                  ? 1
                  : 0,
            )
            .map((frame) => frame.messageEvent);
    this.#topicListings.set(topic, frames);
    return frames;
  }

  #changed(): void {
    if (this.#topicListings.size > 0) {
      this.#topicListings.clear();
    }
  }

  public framesForReceiveTime(topic: string, targetTime: Time): MessageEvent[] | undefined {
    const targetNs = toNanoSec(targetTime);
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined || ranges.length === 0) {
      return recordCacheLookup(undefined);
    }

    const range = ranges.find((entry) => entry.overlapsReceiveTime(targetNs));
    if (range == undefined) {
      return recordCacheLookup(undefined);
    }

    const replayableFrames = range.framesForReceiveTime(targetNs);
    return recordCacheLookup(replayableFrames.length > 0 ? replayableFrames : undefined);
  }

  public seekAndReturnFramesForReceiveTime(
    topic: string,
    targetTime: Time,
  ): MessageEvent[] | undefined {
    this.#changed();
    const targetNs = toNanoSec(targetTime);
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined || ranges.length === 0) {
      return recordCacheLookup(undefined);
    }

    const range = ranges.find((entry) => entry.overlapsReceiveTime(targetNs));
    if (range == undefined) {
      return recordCacheLookup(undefined);
    }

    const replayableFrames = range.framesForReceiveTime(targetNs);
    if (replayableFrames.length === 0) {
      return recordCacheLookup(undefined);
    }
    this.#activeRangeByTopic.set(topic, range);
    return recordCacheLookup(replayableFrames);
  }

  public framesForPublishTime(
    topic: string,
    targetTime: Time,
    afterTime?: Time,
  ): MessageEvent[] | undefined {
    const targetNs = toNanoSec(targetTime);
    const afterNs = afterTime != undefined ? toNanoSec(afterTime) : undefined;
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined || ranges.length === 0) {
      return recordCacheLookup(undefined);
    }

    const range = ranges.find((entry) => entry.overlapsPublishTime(targetNs));
    if (range == undefined) {
      return recordCacheLookup(undefined);
    }

    const replayableFrames = range.framesForPublishTime(targetNs, afterNs);
    return recordCacheLookup(replayableFrames.length > 0 ? replayableFrames : undefined);
  }

  public seekAndReturnFramesForPublishTime(
    topic: string,
    targetTime: Time,
  ): MessageEvent[] | undefined {
    this.#changed();
    const targetNs = toNanoSec(targetTime);
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined || ranges.length === 0) {
      return recordCacheLookup(undefined);
    }

    const range = ranges.find((entry) => entry.overlapsPublishTime(targetNs));
    if (range == undefined) {
      return recordCacheLookup(undefined);
    }

    const replayableFrames = range.framesForPublishTime(targetNs);
    if (replayableFrames.length === 0) {
      return recordCacheLookup(undefined);
    }
    this.#activeRangeByTopic.set(topic, range);
    return recordCacheLookup(replayableFrames);
  }

  /**
   * Largest known keyframe receive time at or before `target`, or undefined if none is known.
   * Backed by {@link #keyframeReceiveTimesByTopic}, which outlives frame eviction, so this can
   * point a cold seek at the exact GOP start even when the frame data is no longer cached.
   */
  public nearestKeyframeReceiveTimeAtOrBefore(topic: string, target: Time): Time | undefined {
    const times = this.#keyframeReceiveTimesByTopic.get(topic);
    if (times == undefined || times.length === 0) {
      return undefined;
    }
    const found = largestAtOrBefore(times, toNanoSec(target));
    return found != undefined ? fromNanoSec(found) : undefined;
  }

  public clear(): void {
    this.#changed();
    this.#rangesByTopic.clear();
    this.#activeRangeByTopic.clear();
    this.#topicsAwaitingPostSeekFrame.clear();
    this.#keyframeReceiveTimesByTopic.clear();
    this.#byteSize = 0;
    this.#nextFrameInsertionOrder = 0;
  }

  public clearTopic(topic: string): void {
    this.#changed();
    this.#keyframeReceiveTimesByTopic.delete(topic);
    this.#topicsAwaitingPostSeekFrame.delete(topic);
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined) {
      return;
    }
    for (const range of ranges) {
      this.#byteSize -= range.size;
    }
    this.#rangesByTopic.delete(topic);
    this.#activeRangeByTopic.delete(topic);
  }

  #recordKeyframe(frame: CachedVideoFrame): void {
    if (!frame.isKeyframe) {
      return;
    }
    this.#recordKeyframeReceiveTime(frame.messageEvent.topic, frame.receiveTimeNs);
  }

  #recordKeyframeReceiveTime(topic: string, receiveTimeNs: bigint): void {
    let times = this.#keyframeReceiveTimesByTopic.get(topic);
    if (times == undefined) {
      times = [];
      this.#keyframeReceiveTimesByTopic.set(topic, times);
    }
    sortedInsertUnique(times, receiveTimeNs);
    if (times.length > this.#maxKeyframeIndexEntriesPerTopic) {
      times.splice(0, times.length - this.#maxKeyframeIndexEntriesPerTopic);
    }
  }

  public byteSize(): number {
    return this.#byteSize;
  }

  #mergeOverlappingRanges(topic: string): void {
    this.#changed();
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined || ranges.length <= 1) {
      return;
    }

    let merged = false;
    ranges.sort(compareRangesByPublishTime);
    for (let i = 0; i < ranges.length - 1;) {
      const current = ranges[i]!;
      const next = ranges[i + 1]!;
      if (current.overlapsRange(next)) {
        current.merge(next);
        ranges.splice(i + 1, 1);
        if (this.#activeRangeByTopic.get(topic) === next) {
          this.#activeRangeByTopic.set(topic, current);
        }
        merged = true;
      } else {
        i++;
      }
    }
    if (merged) {
      this.#recomputeByteSize();
    }
  }

  #recomputeByteSize(): void {
    let byteSize = 0;
    for (const ranges of this.#rangesByTopic.values()) {
      for (const range of ranges) {
        byteSize += range.size;
      }
    }
    this.#byteSize = byteSize;
  }

  #pruneToBudget(): void {
    this.#changed();
    while (this.#byteSize > this.#maxBytes) {
      const candidate = this.#rangeFurthestFromTarget();
      if (candidate == undefined) {
        return;
      }

      const removedBytes = candidate.range.trimFurthestFromReceiveTime(this.#targetReceiveTimeNs);
      if (removedBytes > 0) {
        this.#byteSize -= removedBytes;
        if (candidate.range.isEmpty()) {
          this.#removeRange(candidate.topic, candidate.range);
        }
        continue;
      }

      const removedBytesForRange = candidate.range.size;
      this.#byteSize -= removedBytesForRange;
      this.#removeRange(candidate.topic, candidate.range);
    }
  }

  #rangeFurthestFromTarget(): { topic: string; range: CachedVideoRange } | undefined {
    let result: { topic: string; range: CachedVideoRange } | undefined;
    let resultDistance = -1n;

    for (const [topic, ranges] of this.#rangesByTopic) {
      for (const range of ranges) {
        const distance = range.distanceFromReceiveTime(this.#targetReceiveTimeNs);
        if (result == undefined || distance > resultDistance) {
          result = { topic, range };
          resultDistance = distance;
        }
      }
    }

    return result;
  }

  #removeRange(topic: string, range: CachedVideoRange): void {
    this.#changed();
    const ranges = this.#rangesByTopic.get(topic);
    if (ranges == undefined) {
      return;
    }
    const index = ranges.indexOf(range);
    if (index >= 0) {
      ranges.splice(index, 1);
    }
    if (this.#activeRangeByTopic.get(topic) === range) {
      this.#activeRangeByTopic.delete(topic);
    }
    if (ranges.length === 0) {
      this.#rangesByTopic.delete(topic);
    }
  }
}

class CachedVideoRange {
  public readonly frames: CachedVideoFrame[] = [];
  public size = 0;
  #minPublishTimeNs: bigint | undefined;
  #maxPublishTimeNs: bigint | undefined;
  #minReceiveTimeNs: bigint | undefined;
  #maxReceiveTimeNs: bigint | undefined;

  public addFrame(frame: CachedVideoFrame): number {
    this.frames.push(frame);
    this.size += frame.byteLength;
    this.#includeInBounds(frame);
    return frame.byteLength;
  }

  public merge(other: CachedVideoRange): void {
    // Prefer receive time, but a monotonic decoder clock can align rereads when receive
    // times regress. Never reorder a source whose publish clock already regresses.
    const timeKey =
      (hasFrameTimeRegression(this.frames, "receiveTimeNs") ||
        hasFrameTimeRegression(other.frames, "receiveTimeNs")) &&
      !hasFrameTimeRegression(this.frames, "publishTimeNs") &&
      !hasFrameTimeRegression(other.frames, "publishTimeNs")
        ? "publishTimeNs"
        : "receiveTimeNs";
    const maxCopies = frameCopyCounts(this.frames);
    const sharedMessages = new Set<MessageEvent>();
    for (const [message, count] of frameCopyCounts(other.frames)) {
      if (maxCopies.has(message)) {
        sharedMessages.add(message);
      }
      maxCopies.set(message, Math.max(maxCopies.get(message) ?? 0, count));
    }
    // Shared identities can occur later when receive times regress. Do not pair them
    // with a different copied message before reaching that physical overlap.
    const matches = (a: CachedVideoFrame, b: CachedVideoFrame): boolean =>
      a.messageEvent === b.messageEvent ||
      (!sharedMessages.has(a.messageEvent) &&
        !sharedMessages.has(b.messageEvent) &&
        sameVideoFrameMessage(a.messageEvent, b.messageEvent));
    const merged: CachedVideoFrame[] = [];
    let left = 0;
    let right = 0;
    while (left < this.frames.length && right < other.frames.length) {
      const a = this.frames[left]!;
      const b = other.frames[right]!;
      const aTime = a[timeKey];
      const bTime = b[timeKey];
      if (
        aTime === bTime &&
        this.frames[left + 1]?.[timeKey] !== aTime &&
        other.frames[right + 1]?.[timeKey] !== bTime &&
        matches(a, b)
      ) {
        // A range reread deserializes the same message into a new object. Match one copy
        // from each range, preserving repeated messages within either individual range.
        merged.push(a);
        left++;
        right++;
      } else if (aTime === bTime) {
        let leftEnd = left + 1;
        let rightEnd = right + 1;
        while (this.frames[leftEnd]?.[timeKey] === aTime) {
          leftEnd++;
        }
        while (other.frames[rightEnd]?.[timeKey] === bTime) {
          rightEnd++;
        }
        // A read can start earlier within an equal-time group. Align the overlapping
        // sequence before falling back to insertion order for unrelated messages.
        for (const frame of mergeSameTimeFrames(
          this.frames.slice(left, leftEnd),
          other.frames.slice(right, rightEnd),
          matches,
        )) {
          merged.push(frame);
        }
        left = leftEnd;
        right = rightEnd;
      } else if (aTime < bTime) {
        merged.push(a);
        left++;
      } else {
        merged.push(b);
        right++;
      }
    }
    while (left < this.frames.length) {
      merged.push(this.frames[left++]!);
    }
    while (right < other.frames.length) {
      merged.push(other.frames[right++]!);
    }
    this.frames.length = 0;
    // Nonmonotonic receive times can hide shared messages from cursor-local matching.
    // Keep the last copies as before, without collapsing repeats within either source.
    for (let i = merged.length - 1; i >= 0; i--) {
      const frame = merged[i]!;
      const remaining = maxCopies.get(frame.messageEvent)!;
      if (remaining > 0) {
        this.frames.push(frame);
        maxCopies.set(frame.messageEvent, remaining - 1);
      }
    }
    this.frames.reverse();
    this.#recomputeSizeAndBounds();
  }

  public framesForReceiveTime(targetNs: bigint): MessageEvent[] {
    const keyframeIndex = findLastIndex(
      this.frames,
      (frame) => frame.isKeyframe && frame.receiveTimeNs <= targetNs,
    );
    if (keyframeIndex < 0) {
      return [];
    }

    const replayableFrames: MessageEvent[] = [];
    for (let i = keyframeIndex; i < this.frames.length; i++) {
      const frame = this.frames[i]!;
      if (frame.receiveTimeNs > targetNs) {
        break;
      }
      replayableFrames.push(frame.messageEvent);
    }
    return replayableFrames;
  }

  public framesForPublishTime(targetNs: bigint, afterNs?: bigint): MessageEvent[] {
    return framesForPublishTime(this.frames, targetNs, afterNs);
  }

  public truncateAfterFrame(target: CachedVideoFrame): number {
    // Equal publish timestamps can belong to later physical frames. Prefer the actual
    // backfill boundary so resuming playback cannot append duplicates behind those futures.
    let targetIndex = findLastIndex(this.frames, (frame) =>
      sameVideoFrameMessage(frame.messageEvent, target.messageEvent),
    );
    if (targetIndex < 0) {
      targetIndex = findLastIndex(
        this.frames,
        (frame) => frame.publishTimeNs <= target.publishTimeNs,
      );
    }
    if (targetIndex < 0 || targetIndex === this.frames.length - 1) {
      return 0;
    }

    const removed = this.frames.splice(targetIndex + 1);
    const removedBytes = sumByteLength(removed);
    this.size -= removedBytes;
    this.#recomputeBounds();
    return removedBytes;
  }

  public trimFurthestFromReceiveTime(targetNs: bigint): number {
    if (this.frames.length === 0) {
      return 0;
    }

    const distanceFromStart = absBigInt(targetNs - this.firstReceiveTime());
    const distanceFromEnd = absBigInt(targetNs - this.lastReceiveTime());
    let removed: CachedVideoFrame[];

    if (distanceFromStart > distanceFromEnd) {
      const secondKeyframeIndex = this.frames.findIndex(
        (frame, index) => index > 0 && frame.isKeyframe,
      );
      if (secondKeyframeIndex <= 0) {
        return 0;
      }
      removed = this.frames.splice(0, secondKeyframeIndex);
    } else {
      const lastKeyframeIndex = findLastIndex(this.frames, (frame) => frame.isKeyframe);
      if (lastKeyframeIndex < 0) {
        return 0;
      }
      removed = this.frames.splice(lastKeyframeIndex);
    }

    const removedBytes = sumByteLength(removed);
    this.size -= removedBytes;
    this.#recomputeBounds();
    return removedBytes;
  }

  public overlapsReceiveTime(timeNs: bigint): boolean {
    return (
      this.frames.length > 0 &&
      this.firstReceiveTime() <= timeNs &&
      this.lastReceiveTime() >= timeNs
    );
  }

  public overlapsPublishTime(timeNs: bigint): boolean {
    return (
      this.frames.length > 0 &&
      this.firstPublishTime() <= timeNs &&
      this.lastPublishTime() >= timeNs
    );
  }

  public overlapsRange(other: CachedVideoRange): boolean {
    if (this.frames.length === 0 || other.frames.length === 0) {
      return false;
    }
    return (
      this.firstPublishTime() <= other.lastPublishTime() &&
      other.firstPublishTime() <= this.lastPublishTime()
    );
  }

  public distanceFromReceiveTime(timeNs: bigint): bigint {
    if (this.frames.length === 0) {
      return 0n;
    }
    const fromStart = absBigInt(timeNs - this.firstReceiveTime());
    const fromEnd = absBigInt(timeNs - this.lastReceiveTime());
    return fromStart < fromEnd ? fromStart : fromEnd;
  }

  public isEmpty(): boolean {
    return this.frames.length === 0;
  }

  public firstPublishTime(): bigint {
    return this.#minPublishTimeNs ?? 0n;
  }

  public lastPublishTime(): bigint {
    return this.#maxPublishTimeNs ?? 0n;
  }

  public firstReceiveTime(): bigint {
    return this.#minReceiveTimeNs ?? 0n;
  }

  public lastReceiveTime(): bigint {
    return this.#maxReceiveTimeNs ?? 0n;
  }

  #includeInBounds(frame: CachedVideoFrame): void {
    this.#minPublishTimeNs = minDefinedBigInt(this.#minPublishTimeNs, frame.publishTimeNs);
    this.#maxPublishTimeNs = maxDefinedBigInt(this.#maxPublishTimeNs, frame.publishTimeNs);
    this.#minReceiveTimeNs = minDefinedBigInt(this.#minReceiveTimeNs, frame.receiveTimeNs);
    this.#maxReceiveTimeNs = maxDefinedBigInt(this.#maxReceiveTimeNs, frame.receiveTimeNs);
  }

  #recomputeSizeAndBounds(): void {
    this.size = sumByteLength(this.frames);
    this.#recomputeBounds();
  }

  #recomputeBounds(): void {
    this.#minPublishTimeNs = undefined;
    this.#maxPublishTimeNs = undefined;
    this.#minReceiveTimeNs = undefined;
    this.#maxReceiveTimeNs = undefined;
    for (const frame of this.frames) {
      this.#includeInBounds(frame);
    }
  }
}

function hasFrameTimeRegression(
  frames: readonly CachedVideoFrame[],
  key: "receiveTimeNs" | "publishTimeNs",
): boolean {
  return frames.some((frame, i) => i > 0 && frame[key] < frames[i - 1]![key]);
}

function frameCopyCounts(frames: readonly CachedVideoFrame[]): Map<MessageEvent, number> {
  const copies = new Map<MessageEvent, number>();
  for (const frame of frames) {
    copies.set(frame.messageEvent, (copies.get(frame.messageEvent) ?? 0) + 1);
  }
  return copies;
}

function containsFrameSubsequence(
  frames: readonly CachedVideoFrame[],
  pattern: readonly CachedVideoFrame[],
  matches: (a: CachedVideoFrame, b: CachedVideoFrame) => boolean,
): boolean {
  let matched = 0;
  for (const frame of frames) {
    if (matched < pattern.length && matches(frame, pattern[matched]!)) {
      matched++;
    }
  }
  return matched === pattern.length;
}

/** Match a contained sequence or the longest suffix/prefix overlap in linear comparisons. */
function frameSequenceOverlap(
  frames: readonly CachedVideoFrame[],
  pattern: readonly CachedVideoFrame[],
  matches: (a: CachedVideoFrame, b: CachedVideoFrame) => boolean,
): number {
  const prefixLengths = new Array<number>(pattern.length).fill(0);
  let matched = 0;
  for (let i = 1; i < pattern.length; i++) {
    while (matched > 0 && !matches(pattern[i]!, pattern[matched]!)) {
      matched = prefixLengths[matched - 1]!;
    }
    if (matches(pattern[i]!, pattern[matched]!)) {
      matched++;
    }
    prefixLengths[i] = matched;
  }
  matched = 0;
  for (const frame of frames) {
    while (matched > 0 && !matches(frame, pattern[matched]!)) {
      matched = prefixLengths[matched - 1]!;
    }
    if (matches(frame, pattern[matched]!)) {
      matched++;
    }
    if (matched === pattern.length) {
      return matched;
    }
  }
  return matched;
}

function mergeSameTimeFrames(
  a: readonly CachedVideoFrame[],
  b: readonly CachedVideoFrame[],
  matches: (a: CachedVideoFrame, b: CachedVideoFrame) => boolean,
): readonly CachedVideoFrame[] {
  // A complete reread can fill holes in an older cached group. Retain its physical
  // sequence instead of appending copies of the sparse group's messages again.
  if (containsFrameSubsequence(a, b, matches)) {
    return a;
  }
  if (containsFrameSubsequence(b, a, matches)) {
    return b;
  }
  const messagesInA = new Set(a.map((frame) => frame.messageEvent));
  const sharedMessages = new Set(
    b.map((frame) => frame.messageEvent).filter((message) => messagesInA.has(message)),
  );
  let forward = frameSequenceOverlap(a, b, matches);
  let backward = frameSequenceOverlap(b, a, matches);
  const coversSharedMessages = (frames: readonly CachedVideoFrame[]): boolean => {
    const covered = new Set(frames.map((frame) => frame.messageEvent));
    return Array.from(sharedMessages).every((message) => covered.has(message));
  };
  // Repeated contents can suggest a longer overlap in the wrong direction. A real
  // overlap must include every shared physical message, not bypass those anchors.
  if (!coversSharedMessages(b.slice(0, forward))) {
    forward = 0;
  }
  if (!coversSharedMessages(a.slice(0, backward))) {
    backward = 0;
  }
  if (forward > 0 || backward > 0) {
    return forward >= backward ? [...a, ...b.slice(forward)] : [...b, ...a.slice(backward)];
  }

  const merged: CachedVideoFrame[] = [];
  let left = 0;
  let right = 0;
  while (left < a.length || right < b.length) {
    if (
      right === b.length ||
      (left < a.length && a[left]!.insertionOrder < b[right]!.insertionOrder)
    ) {
      merged.push(a[left++]!);
    } else {
      merged.push(b[right++]!);
    }
  }
  return merged;
}

function compareRangesByPublishTime(a: CachedVideoRange, b: CachedVideoRange): number {
  if (a.firstPublishTime() < b.firstPublishTime()) {
    return -1;
  }
  if (a.firstPublishTime() > b.firstPublishTime()) {
    return 1;
  }
  return 0;
}

/** Insert `value` into the ascending array `arr`, skipping it if already present. */
function sortedInsertUnique(arr: bigint[], value: bigint): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const current = arr[mid]!;
    if (current === value) {
      return;
    }
    if (current < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  arr.splice(lo, 0, value);
}

/** Largest entry of the ascending array `arr` that is `<= value`, or undefined if none. */
function largestAtOrBefore(arr: readonly bigint[], value: bigint): bigint | undefined {
  let lo = 0;
  let hi = arr.length;
  let result: bigint | undefined;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const current = arr[mid]!;
    if (current <= value) {
      result = current;
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return result;
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) {
      return i;
    }
  }
  return -1;
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function sumByteLength(frames: readonly CachedVideoFrame[]): number {
  return frames.reduce((sum, frame) => sum + frame.byteLength, 0);
}

function resolvePreParsedVideoFrameInfo(
  msg: MessageEvent,
  preParsed: VideoFrameInfo | PreParsedVideoFrameInfo,
): VideoFrameInfo | undefined {
  if ("frame" in preParsed) {
    return preParsed;
  }
  const message = msg.message as Partial<CompressedVideoLike> | undefined;
  if (
    message == undefined ||
    !hasIntegerTime(message.timestamp) ||
    typeof message.frame_id !== "string" ||
    typeof message.format !== "string" ||
    !VIDEO_FORMATS.has(message.format) ||
    (!(message.data instanceof Uint8Array) && !Array.isArray(message.data)) ||
    message.data.length === 0
  ) {
    return undefined;
  }
  return {
    frame: message as CompressedVideoLike,
    isKeyframe: preParsed.isKeyframe,
    mayNeedRewrite: preParsed.mayNeedRewrite,
    byteLength: preParsed.byteLength ?? message.data.length,
  };
}

function cachedVideoFrame(
  msg: MessageEvent,
  insertionOrder: number,
  preParsed?: VideoFrameInfo | PreParsedVideoFrameInfo,
): CachedVideoFrame | undefined {
  const frameInfo =
    preParsed != undefined
      ? resolvePreParsedVideoFrameInfo(msg, preParsed)
      : parseVideoFrameInfo(msg);
  if (frameInfo == undefined) {
    return undefined;
  }
  return {
    messageEvent: msg,
    receiveTimeNs: toNanoSec(msg.receiveTime),
    publishTimeNs: toNanoSec(frameInfo.frame.timestamp),
    isKeyframe: frameInfo.isKeyframe,
    mayNeedRewrite: frameInfo.mayNeedRewrite,
    byteLength: frameInfo.byteLength,
    insertionOrder,
  };
}

function framesForPublishTime(
  frames: readonly CachedVideoFrame[],
  targetNs: bigint,
  afterNs?: bigint,
): MessageEvent[] {
  let targetIndex = -1;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (frame.publishTimeNs <= targetNs) {
      targetIndex = i;
    }
  }
  if (targetIndex < 0) {
    return [];
  }

  const framesThroughTarget = frames.slice(0, targetIndex + 1);
  const keyframeIndex = findLastIndex(framesThroughTarget, (frame) => frame.isKeyframe);

  if (afterNs != undefined) {
    const afterIndex = findLastIndex(
      framesThroughTarget,
      (frame) => frame.publishTimeNs <= afterNs,
    );
    if (afterIndex >= 0) {
      const startIndex =
        keyframeIndex >= 0 ? Math.max(afterIndex + 1, keyframeIndex) : afterIndex + 1;
      return frames.slice(startIndex, targetIndex + 1).map((frame) => frame.messageEvent);
    }

    if (keyframeIndex >= 0) {
      return frames.slice(keyframeIndex, targetIndex + 1).map((frame) => frame.messageEvent);
    }
    return [];
  }

  if (keyframeIndex < 0) {
    return [];
  }

  return frames.slice(keyframeIndex, targetIndex + 1).map((frame) => frame.messageEvent);
}

function minDefinedBigInt(current: bigint | undefined, value: bigint): bigint {
  return current == undefined || value < current ? value : current;
}

function maxDefinedBigInt(current: bigint | undefined, value: bigint): bigint {
  return current == undefined || value > current ? value : current;
}

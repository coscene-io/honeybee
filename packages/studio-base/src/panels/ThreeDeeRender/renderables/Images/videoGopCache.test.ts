// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264 } from "@foxglove/den/video";
import { Time } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";

import { CompressedVideo } from "./ImageTypes";
import {
  DEFAULT_VIDEO_GOP_CACHE_GLOBAL_BUDGET_BYTES,
  DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES,
  MIN_VIDEO_GOP_CACHE_MAX_BYTES,
  VideoGopCache,
  buildVideoLookbackStarts,
  computeSharedVideoGopCacheTrackBytes,
  computeVideoGopCacheMaxBytes,
} from "./videoGopCache";

const TOPIC = "/camera";

function t(sec: number, nsec = 0): Time {
  return { sec, nsec };
}

function h264Frame(
  receiveSec: number,
  publishSec: number,
  kind: "key" | "delta",
  size = 8,
  topic = TOPIC,
): MessageEvent {
  const data = new Uint8Array(Math.max(size, 5));
  data.set([0, 0, 0, 1, kind === "key" ? 0x65 : 0x41]);
  return {
    topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: t(receiveSec),
    message: { timestamp: t(publishSec), frame_id: "camera", data, format: "h264" },
    sizeInBytes: 1024 * 1024,
  };
}

describe("VideoGopCache", () => {
  it("lists every cached frame of a topic in receive order", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const delta1 = h264Frame(11, 101, "delta");
    const delta2 = h264Frame(12, 102, "delta");
    cache.addFrames([key, delta2, delta1]);
    cache.addFrames([h264Frame(13, 103, "key", 8, "/other")]);

    expect(cache.framesForTopic(TOPIC)).toEqual([key, delta1, delta2]);
    expect(cache.framesForTopic("/missing")).toEqual([]);
  });

  it("reuses the topic listing until the cache changes", () => {
    const cache = new VideoGopCache();
    cache.addFrames([h264Frame(10, 100, "key"), h264Frame(11, 101, "delta")]);
    const first = cache.framesForTopic(TOPIC);
    expect(cache.framesForTopic(TOPIC)).toBe(first);

    const later = h264Frame(12, 102, "delta");
    cache.addFrames([later]);
    const second = cache.framesForTopic(TOPIC);
    expect(second).not.toBe(first);
    expect(second.at(-1)).toBe(later);

    cache.clearTopic(TOPIC);
    expect(cache.framesForTopic(TOPIC)).toEqual([]);
  });

  it("replays the GOP covering a receiveTime seek in physical insertion order", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const delta1 = h264Frame(11, 101, "delta");
    const delta2 = h264Frame(12, 102, "delta");
    cache.addFrames([key, delta2, delta1]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, delta2, delta1]);
  });

  it("deduplicates shared overlap outside the merge cursors when receive times decrease", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const later = h264Frame(3, 101, "delta");
    const target = h264Frame(2, 102, "delta");
    cache.addFrames([key, later, target]);
    cache.addFrameRange([key, target]);

    expect(cache.framesForPublishTime(TOPIC, t(102))).toEqual([key, later, target]);
    expect(cache.framesForReceiveTime(TOPIC, t(3))).toEqual([key, later, target]);
    expect(cache.byteSize()).toBe(24);
  });

  it("deduplicates copied overlap when receive times decrease", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const later = h264Frame(3, 101, "delta");
    const target = h264Frame(2, 102, "delta");
    cache.addFrames([key, later, target]);
    cache.addFrameRange([h264Frame(1, 100, "key"), h264Frame(2, 102, "delta")]);

    expect(cache.framesForPublishTime(TOPIC, t(102))).toEqual([key, later, target]);
    expect(cache.framesForReceiveTime(TOPIC, t(3))).toEqual([key, later, target]);
    expect(cache.byteSize()).toBe(24);
  });

  it.each(["forward", "historical"])(
    "merges %s copied overlap with a new tail when receive times decrease",
    (direction) => {
      const cache = new VideoGopCache();
      const original = [
        h264Frame(1, 100, "key"),
        h264Frame(3, 101, "delta"),
        h264Frame(2, 102, "delta"),
      ];
      const reread = [
        h264Frame(1, 100, "key"),
        h264Frame(2, 102, "delta"),
        h264Frame(4, 103, "delta"),
      ];
      const expected = [...original, reread[2]!];
      cache.addFrameRange(direction === "forward" ? original : reread);
      cache.addFrameRange(direction === "forward" ? reread : original);

      expect(cache.framesForReceiveTime(TOPIC, t(4))).toEqual(expected);
      expect(cache.framesForPublishTime(TOPIC, t(103))).toEqual(expected);
      expect(cache.byteSize()).toBe(32);
    },
  );

  it("retains distinct frames in an equal-publish-time group when receive times decrease", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const first = h264Frame(3, 101, "delta");
    const target = h264Frame(2, 101, "delta");
    const end = h264Frame(4, 102, "delta");
    cache.addFrameRange([key, first, target]);
    cache.addFrameRange([h264Frame(1, 100, "key"), h264Frame(2, 101, "delta"), end]);

    expect(cache.framesForPublishTime(TOPIC, t(102))).toEqual([key, first, target, end]);
    expect(cache.byteSize()).toBe(32);
  });

  it("does not conflate equal receive times at different publish times on the fallback clock", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const first = h264Frame(3, 101, "delta");
    const target = h264Frame(2, 102, "delta");
    const sameReceive = h264Frame(2, 103, "delta");
    const end = h264Frame(4, 104, "delta");
    cache.addFrameRange([key, first, target]);
    cache.addFrameRange([h264Frame(2, 102, "delta"), sameReceive, end]);

    expect(cache.framesForPublishTime(TOPIC, t(104))).toEqual([
      key,
      first,
      target,
      sameReceive,
      end,
    ]);
    expect(cache.byteSize()).toBe(40);
  });

  it("does not hide publish-time regression when both clocks decrease", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const later = h264Frame(3, 102, "delta");
    const target = h264Frame(2, 101, "delta");
    cache.addFrameRange([key, later, target]);
    cache.addFrameRange([key, target]);

    expect(cache.framesForPublishTime(TOPIC, t(101))).toEqual([key, later, target]);
    expect(cache.byteSize()).toBe(24);
  });

  it("does not match a copy across a shared identity later in a nonmonotonic range", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const shared = h264Frame(2, 101, "delta");
    const copy = h264Frame(2, 101, "delta");
    const later = h264Frame(3, 102, "delta");
    cache.addFrames([key, shared]);
    cache.addFrameRange([copy, later, shared]);

    const replay = cache.framesForReceiveTime(TOPIC, t(3));
    expect(replay).toEqual([key, copy, later, shared]);
    expect(replay?.[1]).toBe(copy);
    expect(replay?.[3]).toBe(shared);
    expect(cache.byteSize()).toBe(32);
  });

  it("preserves same-source repeats across a nonmonotonic overlap", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const repeated = h264Frame(2, 101, "delta");
    const later = h264Frame(3, 102, "delta");
    cache.addFrames([key, repeated, later, repeated]);
    cache.addFrameRange([key, repeated]);

    expect(cache.framesForReceiveTime(TOPIC, t(3))).toEqual([key, repeated, later, repeated]);
    expect(cache.byteSize()).toBe(32);
  });

  it("preserves a decreasing publish timestamp for the decoder to reject", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const laterTimestamp = h264Frame(11, 102, "delta");
    const decreasingTimestamp = h264Frame(12, 101, "delta");
    cache.addFrames([key, laterTimestamp, decreasingTimestamp]);

    expect(cache.framesForPublishTime(TOPIC, t(101))).toEqual([
      key,
      laterTimestamp,
      decreasingTimestamp,
    ]);
  });

  it("does not skip a future-received delta when replaying by receiveTime", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(1, 100, "key");
    const futureReceivedDelta = h264Frame(20, 101, "delta");
    const laterPublishDelta = h264Frame(3, 102, "delta");
    cache.addFrames([key, futureReceivedDelta, laterPublishDelta]);

    expect(cache.framesForReceiveTime(TOPIC, t(3))).toEqual([key]);
  });

  it("replays the GOP covering a publishTime seek", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const middle = h264Frame(11, 101, "delta");
    const delta = h264Frame(12, 102, "delta");
    cache.addFrames([key, middle, delta]);

    expect(cache.framesForPublishTime(TOPIC, t(102))).toEqual([key, middle, delta]);
  });

  it("replays only frames after the previous publishTime when requested", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const middle = h264Frame(11, 101, "delta");
    const delta = h264Frame(12, 102, "delta");
    cache.addFrames([key, middle, delta]);

    expect(cache.framesForPublishTime(TOPIC, t(102), t(100))).toEqual([middle, delta]);
  });

  it("keeps every frame with a duplicate publish timestamp", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const first = h264Frame(11, 101, "delta", 8);
    const duplicate = h264Frame(12, 101, "delta", 16);
    cache.addFrames([key, first, duplicate]);

    expect(cache.framesForPublishTime(TOPIC, t(101))).toEqual([key, first, duplicate]);
    expect(cache.byteSize()).toBe(32);
  });

  it("does not reorder or replace out-of-order duplicate publish timestamps", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key", 8);
    const later = h264Frame(12, 102, "delta", 8);
    const first = h264Frame(11, 101, "delta", 8);
    const duplicate = h264Frame(13, 101, "delta", 16);

    cache.addFrames([key, later, first]);
    cache.addFrame(duplicate);

    expect(cache.framesForReceiveTime(TOPIC, t(13))).toEqual([key, later, first, duplicate]);
    expect(cache.byteSize()).toBe(40);
  });

  it("does not stitch a post-seek delta onto an older cached range", () => {
    const cache = new VideoGopCache();
    const oldKey = h264Frame(10, 100, "key");
    const oldDelta = h264Frame(11, 101, "delta");
    const targetDelta = h264Frame(50, 150, "delta");
    cache.addFrames([oldKey, oldDelta]);

    cache.handleSeek(t(50));
    cache.addFrame(targetDelta);

    expect(cache.framesForReceiveTime(TOPIC, t(50))).toBeUndefined();
  });

  it("does not stitch a post-seek publish-time delta onto an older cached range", () => {
    const cache = new VideoGopCache();
    const oldKey = h264Frame(10, 100, "key");
    const oldDelta = h264Frame(11, 101, "delta");
    const targetDelta = h264Frame(50, 150, "delta");
    cache.addFrames([oldKey, oldDelta]);

    cache.handleSeek(t(50));
    cache.addFrame(targetDelta);

    expect(cache.framesForPublishTime(TOPIC, t(150))).toBeUndefined();
  });

  it("truncates cached future frames before appending a backward-seek target", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const originalTarget = h264Frame(11, 101, "delta");
    const future1 = h264Frame(12, 102, "delta");
    const future2 = h264Frame(13, 103, "delta");
    const newTarget = h264Frame(11, 101, "delta", 16);
    cache.addFrames([key, originalTarget, future1, future2]);

    cache.handleSeek(t(11));
    cache.addFrame(newTarget);

    expect(cache.framesForPublishTime(TOPIC, t(101))).toEqual([key, originalTarget, newTarget]);
    expect(cache.framesForPublishTime(TOPIC, t(103))).toBeUndefined();
    expect(cache.byteSize()).toBe(32);
  });

  it("truncates cached future frames even after the seek range was selected", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const originalTarget = h264Frame(11, 101, "delta");
    const future = h264Frame(12, 102, "delta");
    const newTarget = h264Frame(11, 101, "delta", 16);
    cache.addFrames([key, originalTarget, future]);

    cache.handleSeek(t(11));
    expect(cache.seekAndReturnFramesForPublishTime(TOPIC, t(101))).toEqual([key, originalTarget]);
    cache.addFrame(newTarget);

    expect(cache.framesForPublishTime(TOPIC, t(101))).toEqual([key, originalTarget, newTarget]);
    expect(cache.framesForPublishTime(TOPIC, t(102))).toBeUndefined();
  });

  it("deduplicates copied seek backfills after truncation and resumes appending", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    const future = h264Frame(12, 102, "delta");
    cache.addFrames([key, target, future]);

    for (let i = 0; i < 10; i++) {
      cache.handleSeek(t(11, 500_000_000));
      expect(cache.addFrame(h264Frame(11, 101, "delta"))).toBe(true);
      expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target]);
      expect(cache.byteSize()).toBe(16);
    }
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toBeUndefined();
    cache.addFrame(future);
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, target, future]);
    expect(cache.byteSize()).toBe(24);
  });

  it("truncates at the copied backfill boundary when future publish timestamps are equal", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    const future = h264Frame(12, 101, "delta");
    cache.addFrames([key, target, future]);
    cache.handleSeek(t(11, 500_000_000));
    cache.addFrame(h264Frame(11, 101, "delta"));

    expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target]);
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toBeUndefined();
    expect(cache.byteSize()).toBe(16);
    cache.addFrame(future);
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, target, future]);
    expect(cache.byteSize()).toBe(24);
  });

  it("deduplicates only the first valid post-seek frame", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    cache.addFrames([key, target]);
    cache.handleSeek(t(11));
    expect(cache.addFrame({ ...target, message: {} })).toBe(false);
    cache.addFrame(h264Frame(11, 101, "delta"));
    expect(cache.byteSize()).toBe(16);

    const repeated = h264Frame(11, 101, "delta");
    cache.addFrame(repeated);
    expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target, repeated]);
    expect(cache.byteSize()).toBe(24);
  });

  it("retains distinct same-size payloads with identical timestamps after seeking", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    const different = h264Frame(11, 101, "delta");
    (different.message as { data: Uint8Array }).data[7] = 1;
    cache.addFrames([key, target]);
    cache.handleSeek(t(11));
    cache.addFrame(different);

    expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target, different]);
    expect(cache.byteSize()).toBe(24);
  });

  it("deduplicates a legacy array backfill against the same typed-array payload", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    const message = target.message as CompressedVideo;
    cache.addFrames([key, target]);
    cache.handleSeek(t(11));
    cache.addFrame({ ...target, message: { ...message, data: Array.from(message.data) } });

    expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target]);
    expect(cache.byteSize()).toBe(16);
  });

  it("retains changed frame metadata even when the payload object is shared", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const target = h264Frame(11, 101, "delta");
    const changed = {
      ...target,
      message: { ...(target.message as CompressedVideo), frame_id: "other-camera" },
    };
    cache.addFrames([key, target]);
    cache.handleSeek(t(11));
    cache.addFrame(changed);

    expect(cache.framesForReceiveTime(TOPIC, t(11))).toEqual([key, target, changed]);
    expect(cache.byteSize()).toBe(24);
  });

  it("continues appending deltas to the GOP selected by a cached receive-time seek", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const seekDelta = h264Frame(11, 101, "delta");
    const nextDelta = h264Frame(12, 102, "delta");
    cache.addFrames([key, seekDelta]);

    cache.handleSeek(t(11));
    expect(cache.seekAndReturnFramesForReceiveTime(TOPIC, t(11))).toEqual([key, seekDelta]);
    cache.addFrame(nextDelta);

    expect(cache.framesForPublishTime(TOPIC, t(102))).toEqual([key, seekDelta, nextDelta]);
  });

  it("replaces a target-only delta range when adding a lookback GOP range", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const middle = h264Frame(11, 101, "delta");
    const targetDelta = h264Frame(50, 150, "delta");

    cache.handleSeek(t(50));
    cache.addFrame(targetDelta);
    expect(cache.framesForPublishTime(TOPIC, t(150))).toBeUndefined();

    cache.addFrameRange([key, middle, targetDelta]);

    expect(cache.framesForPublishTime(TOPIC, t(150))).toEqual([key, middle, targetDelta]);
  });

  it("replays from a keyframe when afterTime is outside the publish-time range", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const delta = h264Frame(11, 101, "delta");
    cache.addFrames([key, delta]);

    expect(cache.framesForPublishTime(TOPIC, t(101), t(50))).toEqual([key, delta]);
  });

  it("does not return a delta-only publish-time sequence when afterTime is outside the range", () => {
    const cache = new VideoGopCache();
    const delta = h264Frame(10, 100, "delta");
    cache.addFrame(delta);

    expect(cache.framesForPublishTime(TOPIC, t(100), t(50))).toBeUndefined();
  });

  it("retains distinct frames with equal receive times when merging ranges", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const first = h264Frame(11, 101, "delta");
    const second = h264Frame(11, 101, "delta", 16);
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, first]);
    cache.addFrameRange([second, end]);
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, first, second, end]);
  });

  it("does not replay copied overlap frames after a cold seek followed by a warm seek", () => {
    const cache = new VideoGopCache();
    const frames = [0, 1, 2, 3, 4].map((i) => h264Frame(i, i, i === 0 ? "key" : "delta"));
    cache.addFrames(frames.slice(0, 3));
    cache.handleSeek(t(4));

    for (let read = 0; read < 3; read++) {
      cache.addFrameRange([0, 1, 2, 3, 4].map((i) => h264Frame(i, i, i === 0 ? "key" : "delta")));
      cache.handleSeek(t(2));
      expect(cache.seekAndReturnFramesForReceiveTime(TOPIC, t(2))).toEqual(frames.slice(0, 3));
      expect(cache.byteSize()).toBe(40);
    }
  });

  it("merges separately deserialized historical overlap frames", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const middle = h264Frame(11, 101, "delta");
    const target = h264Frame(12, 102, "delta");
    cache.addFrameRange([middle, target]);
    cache.handleSeek(t(10));
    cache.addFrameRange([key, h264Frame(11, 101, "delta")]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, middle, target]);
    expect(cache.byteSize()).toBe(24);
  });

  it("preserves repeated messages within a range when deduplicating copied overlap", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const repeated = h264Frame(11, 101, "delta");
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, repeated, repeated]);
    cache.addFrameRange([
      h264Frame(10, 100, "key"),
      h264Frame(11, 101, "delta"),
      h264Frame(11, 101, "delta"),
      end,
    ]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, repeated, repeated, end]);
    expect(cache.byteSize()).toBe(32);
  });

  it("retains different same-size payloads at the same timestamps when merging", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const first = h264Frame(11, 101, "delta");
    const second = h264Frame(11, 101, "delta");
    (second.message as CompressedVideo).data[7] = 1;
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, first]);
    cache.addFrameRange([second, end]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, first, second, end]);
    expect(cache.byteSize()).toBe(32);
  });

  it.each(["shared", "copied"])(
    "aligns a %s overlap after a different frame with the same timestamp",
    (identity) => {
      const cache = new VideoGopCache();
      const key = h264Frame(10, 100, "key");
      const first = h264Frame(11, 101, "delta");
      const second = h264Frame(11, 101, "delta");
      (second.message as CompressedVideo).data[7] = 1;
      const secondCopy = h264Frame(11, 101, "delta");
      (secondCopy.message as CompressedVideo).data[7] = 1;
      const end = h264Frame(12, 102, "delta");
      cache.addFrameRange([key, second]);
      cache.addFrameRange([first, identity === "shared" ? second : secondCopy, end]);

      expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, first, second, end]);
      expect(cache.byteSize()).toBe(32);
    },
  );

  it("preserves repeated messages around an overlapping same-time sequence", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const repeated = h264Frame(11, 101, "delta");
    const middle = h264Frame(11, 101, "delta");
    (middle.message as CompressedVideo).data[7] = 1;
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, repeated, middle, repeated]);
    cache.addFrameRange([middle, repeated, end]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([
      key,
      repeated,
      middle,
      repeated,
      end,
    ]);
    expect(cache.byteSize()).toBe(40);
  });

  it("uses a shared message to align otherwise identical same-time messages", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const first = h264Frame(11, 101, "delta");
    const shared = h264Frame(11, 101, "delta");
    const last = h264Frame(11, 101, "delta");
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, first, shared]);
    cache.addFrameRange([shared, last, end]);

    const replay = cache.framesForReceiveTime(TOPIC, t(12));
    expect(replay).toEqual([key, first, shared, last, end]);
    expect(replay?.[1]).toBe(first);
    expect(replay?.[2]).toBe(shared);
    expect(replay?.[3]).toBe(last);
    expect(cache.byteSize()).toBe(40);
  });

  it("does not choose a longer content overlap that bypasses a shared message", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const frames = [1, 1, 2, 1, 1].map((value) => {
      const event = h264Frame(11, 101, "delta");
      (event.message as CompressedVideo).data[7] = value;
      return event;
    });
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, ...frames.slice(0, 3)]);
    cache.addFrameRange([...frames.slice(2), end]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, ...frames, end]);
    expect(cache.byteSize()).toBe(56);
  });

  it("retains shared messages once when neither equal-time range is contiguous", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const frames = [1, 2, 3].map((value) => {
      const event = h264Frame(11, 101, "delta");
      (event.message as CompressedVideo).data[7] = value;
      return event;
    });
    const end = h264Frame(12, 102, "delta");
    cache.addFrameRange([key, frames[0]!, frames[2]!]);
    cache.addFrameRange([...frames, end]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, ...frames, end]);
    expect(cache.byteSize()).toBe(40);
  });

  it.each([
    ["forward", "equal"],
    ["historical", "equal"],
    ["forward", "increasing"],
    ["historical", "increasing"],
  ])(
    "fills a sparse same-receive-time range from a %s reread with %s publish times",
    (direction, clock) => {
      const cache = new VideoGopCache();
      const key = h264Frame(10, 100, "key");
      const frame = (value: number): MessageEvent => {
        const event = h264Frame(11, clock === "equal" ? 101 : 100 + value, "delta");
        (event.message as CompressedVideo).data[7] = value;
        return event;
      };
      const incomplete = [key, frame(1), frame(3)];
      const end = h264Frame(12, 104, "delta");
      const complete = [frame(1), frame(2), frame(3), end];
      cache.addFrameRange(direction === "forward" ? incomplete : complete);
      cache.addFrameRange(direction === "forward" ? complete : incomplete);

      const expected = [key, ...complete];
      expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual(expected);
      expect(cache.framesForPublishTime(TOPIC, t(104))).toEqual(expected);
      expect(cache.byteSize()).toBe(40);
    },
  );

  it.each(["forward", "backward"])("joins %s overlaps within an equal-time group", (direction) => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const frames = [1, 2, 3, 4].map((value) => {
      const message = h264Frame(11, 101, "delta");
      (message.message as CompressedVideo).data[7] = value;
      return message;
    });
    const end = h264Frame(12, 102, "delta");
    const early = frames.slice(0, 3);
    const late = frames.slice(1);
    cache.addFrameRange([key, ...(direction === "forward" ? early : late)]);
    cache.addFrameRange([...(direction === "forward" ? late : early), end]);

    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, ...frames, end]);
    expect(cache.byteSize()).toBe(48);
  });

  it("merges a historical range fetched later in stream chronology", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const middle = h264Frame(11, 101, "delta");
    const target = h264Frame(12, 102, "delta");
    cache.addFrameRange([middle, target]);
    cache.handleSeek(t(10));
    cache.addFrameRange([key, middle]);
    expect(cache.framesForReceiveTime(TOPIC, t(12))).toEqual([key, middle, target]);
    expect(cache.byteSize()).toBe(24);
  });

  it("merges overlapping cached ranges and replays from the nearest keyframe", () => {
    const cache = new VideoGopCache();
    const oldKey = h264Frame(10, 100, "key");
    const oldDelta = h264Frame(11, 101, "delta");
    const newKey = h264Frame(12, 102, "key");
    const newDelta = h264Frame(13, 103, "delta");
    cache.addFrames([oldKey, oldDelta]);
    cache.handleSeek(t(12));
    cache.addFrames([newKey, newDelta]);

    expect(cache.framesForReceiveTime(TOPIC, t(13))).toEqual([newKey, newDelta]);
  });

  it("ignores incomplete or invalid compressed video payloads", () => {
    const cache = new VideoGopCache();
    const key = h264Frame(10, 100, "key");
    const sliced = {
      ...h264Frame(11, 101, "delta"),
      message: { timestamp: t(101), frame_id: "camera", format: "h264" },
    } as MessageEvent;
    const nonAnnexB = {
      ...h264Frame(12, 102, "delta"),
      message: {
        timestamp: t(102),
        frame_id: "camera",
        format: "h264",
        data: new Uint8Array([0x41]),
      },
    } as MessageEvent;

    expect(cache.addFrame(sliced)).toBe(false);
    expect(cache.addFrame(nonAnnexB)).toBe(false);
    expect(cache.addFrame(key)).toBe(true);
    expect(cache.framesForReceiveTime(TOPIC, t(10))).toEqual([key]);
  });

  it("uses compressed payload byteLength for memory budget and preserves decodable GOPs", () => {
    const cache = new VideoGopCache({ maxBytes: 18 });
    const oldKey = h264Frame(1, 1, "key", 8);
    const oldDelta = h264Frame(2, 2, "delta", 8);
    const newKey = h264Frame(3, 3, "key", 8);
    const newDelta = h264Frame(4, 4, "delta", 8);

    cache.addFrames([oldKey, oldDelta, newKey, newDelta]);

    expect(cache.framesForReceiveTime(TOPIC, t(2))).toBeUndefined();
    expect(cache.framesForReceiveTime(TOPIC, t(4))).toEqual([newKey, newDelta]);
    expect(cache.byteSize()).toBe(16);
  });

  it("keeps byteSize accurate after merging overlapping ranges", () => {
    const cache = new VideoGopCache();
    cache.addFrame(h264Frame(1, 1, "key", 8));
    cache.handleSeek(t(10));
    cache.addFrame(h264Frame(10, 10, "key", 8));
    cache.addFrame(h264Frame(2, 1, "key", 16));
    cache.addFrame(h264Frame(11, 11, "delta", 8));

    expect(cache.byteSize()).toBe(40);
    expect(cache.framesForPublishTime(TOPIC, t(11))).toEqual([
      h264Frame(2, 1, "key", 16),
      h264Frame(11, 11, "delta", 8),
    ]);
  });

  it("indexes keyframe receive times and finds the nearest at or before a target", () => {
    const cache = new VideoGopCache();
    cache.addFrames([
      h264Frame(10, 100, "key"),
      h264Frame(11, 101, "delta"),
      h264Frame(20, 200, "key"),
      h264Frame(21, 201, "delta"),
    ]);

    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(15))).toEqual(t(10));
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(20))).toEqual(t(20));
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(25))).toEqual(t(20));
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(5))).toBeUndefined();
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore("/other", t(15))).toBeUndefined();
  });

  it("records keyframes added via addFrameRange and clears them with the topic", () => {
    const cache = new VideoGopCache();
    cache.addFrameRange([h264Frame(10, 100, "key"), h264Frame(11, 101, "delta")]);

    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(11))).toEqual(t(10));

    cache.clearTopic(TOPIC);
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(11))).toBeUndefined();
  });

  it("indexes a known keyframe receive time without caching GOP frame data", () => {
    const cache = new VideoGopCache();

    cache.addKnownKeyframeReceiveTime(TOPIC, t(10));

    expect(cache.byteSize()).toBe(0);
    expect(cache.framesForReceiveTime(TOPIC, t(10))).toBeUndefined();
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(12))).toEqual(t(10));
  });

  it("caps known keyframe receive time indexes without affecting cached GOP data", () => {
    const cache = new VideoGopCache({ maxKeyframeIndexEntriesPerTopic: 2 });

    cache.addKnownKeyframeReceiveTime(TOPIC, t(1));
    cache.addKnownKeyframeReceiveTime(TOPIC, t(2));
    cache.addKnownKeyframeReceiveTime(TOPIC, t(3));

    expect(cache.byteSize()).toBe(0);
    expect(cache.framesForReceiveTime(TOPIC, t(3))).toBeUndefined();
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(1))).toBeUndefined();
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(2))).toEqual(t(2));
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(4))).toEqual(t(3));
  });

  it("retains keyframe times in the index after frame data is evicted", () => {
    const cache = new VideoGopCache({ maxBytes: 18 });
    const oldKey = h264Frame(1, 1, "key", 8);
    const oldDelta = h264Frame(2, 2, "delta", 8);
    const newKey = h264Frame(3, 3, "key", 8);
    const newDelta = h264Frame(4, 4, "delta", 8);

    cache.addFrames([oldKey, oldDelta, newKey, newDelta]);

    // The old GOP's frame data has been evicted by the byte budget...
    expect(cache.framesForReceiveTime(TOPIC, t(2))).toBeUndefined();
    // ...but its keyframe location and observed coverage survive, so a later seek can read that GOP.
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(2))).toEqual(t(1));
    expect(cache.isKeyframeKnownToCover(TOPIC, t(1), t(2))).toBe(true);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(1), t(3))).toBe(false);
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(4))).toEqual(t(3));
    expect(cache.isKeyframeKnownToCover(TOPIC, t(3), t(4))).toBe(true);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(3), t(25))).toBe(false);
  });

  it("does not extend stale keyframe coverage across a seek discontinuity and clamps coverage when a newer keyframe is indexed", () => {
    const cache = new VideoGopCache();
    cache.addFrames([h264Frame(69, 69, "key"), h264Frame(70, 70, "delta")]);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(69), t(70))).toBe(true);

    // Seeking forward to 95s and receiving a delta frame at 95s must NOT claim 69s covers 95s!
    cache.handleSeek(t(95));
    cache.addFrame(h264Frame(95, 95, "delta"));
    expect(cache.isKeyframeKnownToCover(TOPIC, t(69), t(95))).toBe(false);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(69), t(70))).toBe(true);

    // Discovering a newer keyframe inside a previously observed span clamps the older keyframe.
    cache.handleSeek(t(10));
    cache.addFrames([h264Frame(10, 10, "key"), h264Frame(20, 20, "delta")]);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(10), t(20))).toBe(true);
    cache.addKnownKeyframeReceiveTime(TOPIC, t(15));
    expect(cache.isKeyframeKnownToCover(TOPIC, t(10), t(15))).toBe(false);
    expect(cache.isKeyframeKnownToCover(TOPIC, t(10), t(14))).toBe(true);
  });

  it("orders lookback starts so distant unverified keyframes never preempt short windows", () => {
    // 1. Unseen forward jump (70s -> 95s, stale keyframe 69.5s): short windows first, 69.5s in order.
    expect(
      buildVideoLookbackStarts({
        targetTime: { sec: 95, nsec: 0 },
        knownKeyframe: { sec: 69, nsec: 500_000_000 },
        knownKeyframeCoversTarget: false,
      }),
    ).toEqual([
      { sec: 94, nsec: 0 },
      { sec: 93, nsec: 0 },
      { sec: 90, nsec: 0 },
      { sec: 85, nsec: 0 },
      { sec: 75, nsec: 0 },
      { sec: 69, nsec: 500_000_000 },
      { sec: 55, nsec: 0 },
      { sec: 35, nsec: 0 },
    ]);

    // 2. Verified evicted GOP (1s covers 120s): knownKeyframe prioritized first.
    expect(
      buildVideoLookbackStarts({
        targetTime: { sec: 120, nsec: 0 },
        knownKeyframe: { sec: 1, nsec: 0 },
        knownKeyframeCoversTarget: true,
      })[0],
    ).toEqual({ sec: 1, nsec: 0 });

    // 3. Unverified nearby keyframe (<= 2s): knownKeyframe prioritized first.
    expect(
      buildVideoLookbackStarts({
        targetTime: { sec: 10, nsec: 0 },
        knownKeyframe: { sec: 8, nsec: 0 },
        knownKeyframeCoversTarget: false,
      })[0],
    ).toEqual({ sec: 8, nsec: 0 });

    // 4. Unverified >60s keyframe: appended after 60s window as final fallback.
    expect(
      buildVideoLookbackStarts({
        targetTime: { sec: 120, nsec: 0 },
        knownKeyframe: { sec: 1, nsec: 0 },
        knownKeyframeCoversTarget: false,
      }).at(-1),
    ).toEqual({ sec: 1, nsec: 0 });
  });

  it("reuses pre-parsed frameInfo across addFrame, addFrames, and addFrameRange and exposes getFrameInfo", () => {
    const getFrameInfoSpy = jest.spyOn(H264, "GetFrameInfo");
    const isAnnexBSpy = jest.spyOn(H264, "IsAnnexB");
    try {
      const cache = new VideoGopCache();
      const key1 = h264Frame(1, 10, "key");
      const delta1 = h264Frame(2, 11, "delta");
      const key2 = h264Frame(3, 12, "key");
      const delta2 = h264Frame(4, 13, "delta");

      const metaMap = new Map<MessageEvent, { isKeyframe: boolean; mayNeedRewrite: boolean }>([
        [key1, { isKeyframe: true, mayNeedRewrite: true }],
        [delta1, { isKeyframe: false, mayNeedRewrite: false }],
        [key2, { isKeyframe: true, mayNeedRewrite: false }],
        [delta2, { isKeyframe: false, mayNeedRewrite: false }],
      ]);

      expect(cache.addFrame(key1, metaMap.get(key1))).toBe(true);
      cache.addFrames([delta1], (msg) => metaMap.get(msg));
      cache.addFrameRange([key2, delta2], (msg) => metaMap.get(msg));

      expect(getFrameInfoSpy).not.toHaveBeenCalled();
      expect(isAnnexBSpy).not.toHaveBeenCalled();

      expect(cache.getFrameInfo(key1)).toEqual({ isKeyframe: true, mayNeedRewrite: true });
      expect(cache.getFrameInfo(delta1)).toEqual({ isKeyframe: false, mayNeedRewrite: false });
      expect(cache.getFrameInfo(key2)).toEqual({ isKeyframe: true, mayNeedRewrite: false });
      expect(cache.getFrameInfo(delta2)).toEqual({ isKeyframe: false, mayNeedRewrite: false });
      expect(cache.framesForReceiveTime(TOPIC, t(4))).toEqual([key2, delta2]);
    } finally {
      getFrameInfoSpy.mockRestore();
      isAnnexBSpy.mockRestore();
    }
  });

  it("computes heap-aware GOP cache byte budgets clamped to [4 MiB, 32 MiB] and partitions shared 32 MiB global budget", () => {
    const MiB = 1024 * 1024;
    expect(DEFAULT_VIDEO_GOP_CACHE_GLOBAL_BUDGET_BYTES).toBe(32 * MiB);
    expect(DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES).toBe(32 * MiB);
    expect(MIN_VIDEO_GOP_CACHE_MAX_BYTES).toBe(4 * MiB);
    expect(computeVideoGopCacheMaxBytes(undefined)).toBe(DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES);
    expect(computeVideoGopCacheMaxBytes({} as Performance)).toBe(DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES);
    // Very low free heap (20 MiB free -> 10% = 2 MiB -> clamped up to 4 MiB).
    expect(
      computeVideoGopCacheMaxBytes({
        memory: { jsHeapSizeLimit: 200 * MiB, usedJSHeapSize: 180 * MiB },
      } as unknown as Performance),
    ).toBe(MIN_VIDEO_GOP_CACHE_MAX_BYTES);
    // Mid free heap (160 MiB free -> 10% = 16 MiB).
    expect(
      computeVideoGopCacheMaxBytes({
        memory: { jsHeapSizeLimit: 360 * MiB, usedJSHeapSize: 200 * MiB },
      } as unknown as Performance),
    ).toBe(16 * MiB);
    // High free heap (2048 MiB free -> 10% = 204.8 MiB -> clamped down to 32 MiB).
    expect(
      computeVideoGopCacheMaxBytes({
        memory: { jsHeapSizeLimit: 4096 * MiB, usedJSHeapSize: 2048 * MiB },
      } as unknown as Performance),
    ).toBe(DEFAULT_VIDEO_GOP_CACHE_MAX_BYTES);

    // Shared 32 MiB global budget across active tracks: max(4 MiB, floor(32 MiB / N))
    expect(computeSharedVideoGopCacheTrackBytes(1)).toBe(32 * MiB);
    expect(computeSharedVideoGopCacheTrackBytes(5)).toBe(Math.floor((32 * MiB) / 5));
    expect(computeSharedVideoGopCacheTrackBytes(12)).toBe(4 * MiB);
  });

  it("detaches oversized packSlab Uint8Array views on retention and dynamically prunes on setMaxBytes while keeping KeyframeTimeIndex", () => {
    const cache = new VideoGopCache({ maxBytes: 1024 });
    // Simulate a 16-byte frame sliced from a 4 MiB shared multi-topic packSlab!
    const hugeSlab = new Uint8Array(4 * 1024 * 1024);
    hugeSlab.set(
      [0, 0, 0, 1, 0x65, 0x88, 0x84, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09],
      1024,
    );
    const slabBackedEvent: MessageEvent = {
      topic: TOPIC,
      schemaName: "foxglove.CompressedVideo",
      receiveTime: t(10),
      message: {
        timestamp: t(100),
        frame_id: "camera",
        data: hugeSlab.subarray(1024, 1040),
        format: "h264",
      },
      sizeInBytes: 16,
    };
    const nalMetaSymbol = Symbol.for("honeybee.nalScanMeta");
    const nalMetaValue = { nalFlags: 3, isKeyframe: true, format: "h264" };
    Object.defineProperty(slabBackedEvent, nalMetaSymbol, {
      value: nalMetaValue,
      enumerable: false,
    });

    expect(cache.addFrame(slabBackedEvent)).toBe(true);
    const retained = cache.framesForTopic(TOPIC)[0]!;
    const retainedData = (retained.message as CompressedVideo).data;
    // Backing buffer MUST be detached from the 4 MiB slab (exact 16-byte standalone buffer)!
    expect(retainedData.buffer).not.toBe(hugeSlab.buffer);
    expect(retainedData.buffer.byteLength).toBe(16);
    expect(Array.from(retainedData)).toEqual(Array.from(hugeSlab.subarray(1024, 1040)));
    // Non-enumerable off-main-thread NAL metadata symbol MUST survive detachment!
    expect((retained as unknown as Record<symbol, unknown>)[nalMetaSymbol]).toBe(nalMetaValue);

    // Add a second GOP and verify setMaxBytes dynamically prunes frames while keeping KeyframeTimeIndex!
    cache.addFrame(h264Frame(20, 200, "key", 512));
    cache.addFrame(h264Frame(30, 300, "key", 512));
    cache.setMaxBytes(512);
    expect(cache.getMaxBytes()).toBe(512);
    expect(cache.byteSize()).toBeLessThanOrEqual(512);
    // Lightweight KeyframeTimeIndex survives byte eviction!
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(15))).toEqual(t(10));
    expect(cache.nearestKeyframeReceiveTimeAtOrBefore(TOPIC, t(25))).toEqual(t(20));
  });
});

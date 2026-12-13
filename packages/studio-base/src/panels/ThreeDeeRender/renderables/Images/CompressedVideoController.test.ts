/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { H264 } from "@foxglove/den/video";
import { fromNanoSec, toNanoSec } from "@foxglove/rostime";
import { MessageEvent } from "@foxglove/studio";
import type { SubscribeMessageRange } from "@foxglove/studio-base/players/types";
import { createPlaybackInteractionStateStore } from "@foxglove/studio-base/providers/PlaybackInteractionStateProvider";
import {
  PlaybackDiagnostics,
  type PanelDiagnostics,
} from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  PlaybackPerformanceMetrics,
  playbackPerformanceMetrics,
} from "@foxglove/studio-base/services/playbackPerformanceTelemetry";
import { VideoRun } from "@foxglove/studio-base/services/videoDiagnostics";

import {
  CompressedVideoController,
  CompressedVideoDisplayFrames,
} from "./CompressedVideoController";
import { ImageSetImageResult } from "./ImageRenderable";
import { CompressedVideo } from "./ImageTypes";
import { VideoGopCache } from "./videoGopCache";

function frame(time: number, kind: "key" | "delta" = "delta"): MessageEvent<CompressedVideo> {
  return {
    topic: "/camera",
    schemaName: "foxglove.CompressedVideo",
    receiveTime: fromNanoSec(BigInt(time)),
    sizeInBytes: 1,
    message: {
      timestamp: fromNanoSec(BigInt(time)),
      frame_id: "camera",
      format: "h264",
      data: new Uint8Array([kind === "key" ? 0x65 : 0x41]),
    },
  };
}
function hevc(time: number, hex: string): MessageEvent<CompressedVideo> {
  const event = frame(time);
  event.message.format = "h265";
  event.message.data = Uint8Array.from(Buffer.from(hex, "hex"));
  return event;
}

function setup(diagnostics?: PanelDiagnostics) {
  const renderer = {
    diagnostics,
    currentTime: 1000n,
    startTime: 0n,
    stopped: false,
    isPlaybackStopped: () => renderer.stopped,
    subscribeMessageRange: undefined as SubscribeMessageRange | undefined,
    acquireKeyframeSearchLock: undefined as (() => () => void) | undefined,
  };
  const display = jest.fn<
    ReturnType<CompressedVideoDisplayFrames>,
    Parameters<CompressedVideoDisplayFrames>
  >(async () => ({ ok: true }));
  const reset = jest.fn();
  const controller = new CompressedVideoController({
    topic: "/camera",
    renderer,
    displayFrames: display,
    resetDecoder: reset,
  });
  return { renderer, display, reset, controller };
}
async function flush() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}
function deferred() {
  let resolve!: (result: ImageSetImageResult) => void;
  const promise = new Promise<ImageSetImageResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mockMessageRange(frames: readonly MessageEvent<CompressedVideo>[]) {
  return jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>((args) => {
    void args.onNewRangeIterator(
      (async function* () {
        yield frames;
      })(),
    );
    return jest.fn();
  });
}

it("inspects shared video once per delivery, retains replay history, and hands off when a panel closes", async () => {
  const session = new PlaybackDiagnostics();
  const inspect = jest.spyOn(session, "inspect");
  const left = setup({ session, panelId: "left" });
  const right = setup({ session, panelId: "right" });
  const event = frame(18_000_000_000);
  event.message.data = Uint8Array.of(0, 0, 1, 0x41, 0xa0);
  for (const panel of [left, right]) {
    await panel.controller.enqueueVideoFrames([event]);
  }
  expect(inspect).toHaveBeenCalledTimes(1);
  left.controller.dispose();
  await right.controller.enqueueVideoFrames([event]);
  expect(inspect).toHaveBeenCalledTimes(2);
  const history = session.topic("/camera").slices!;
  expect(history.size).toBe(1);
  expect([...history][0]?.[1].start).toBe(18_000_000_000n);
  right.controller.dispose();
  expect(session.topic("/camera").slices?.size).toBe(1);
});

it("hands off HEVC playback to a panel that never inspected the earlier PPS", async () => {
  const session = new PlaybackDiagnostics();
  const left = setup({ session, panelId: "left" });
  const right = setup({ session, panelId: "right" });
  const key = hevc(10, "0000014401c172b422400000012801af26fa5585fffc939ffd6a121e216529f9e0");
  await left.controller.enqueueVideoFrames([key]);
  await right.controller.enqueueVideoFrames([key]);
  left.controller.dispose();
  await right.controller.enqueueVideoFrames([hevc(20, "0000010201e04497e199bea0")]);
  expect(session.topic("/camera").slices).toMatchObject({ size: 1, unknownCount: 0 });
  right.controller.dispose();
});

it("restores HEVC slice context across lookback windows and subsequent playback", async () => {
  const session = new PlaybackDiagnostics();
  const { renderer, controller } = setup({ session, panelId: "image" });
  const other = setup({ session, panelId: "3d" });
  const inspect = jest.spyOn(session, "inspect");
  // PPS and an IDR in the earlier window, followed by a P and two B pictures.
  const key = hevc(800000000, "0000014401c172b422400000012801af26fa5585fffc939ffd6a121e216529f9e0");
  const p = hevc(2000000000, "0000010201d0195f843191f902");
  const b = hevc(2300000000, "0000010201e04497e199bea0");
  const next = hevc(2600000000, "0000010201e04497e199bea0");
  renderer.currentTime = 2500000000n;
  const badTime = hevc(900000000, "0000010201d0195f843191f902");
  badTime.message.timestamp = { sec: NaN, nsec: 0 };
  renderer.subscribeMessageRange = mockMessageRange([key, badTime, p, b]);
  other.renderer.currentTime = renderer.currentTime;
  other.renderer.subscribeMessageRange = renderer.subscribeMessageRange;
  controller.handleSeek();
  other.controller.handleSeek();
  await Promise.all([controller.enqueueVideoFrames([b]), other.controller.enqueueVideoFrames([b])]);
  // One backfill plus one complete chronological inspection shared by both panels.
  expect(inspect).toHaveBeenCalledTimes(5);
  const slices = session.topic("/camera").slices!;
  expect(slices.unknownCount).toBe(0);
  expect(slices.size).toBe(1);
  renderer.currentTime = 2600000000n;
  await controller.enqueueVideoFrames([next]);
  expect(slices.size).toBe(2);
  other.renderer.currentTime = renderer.currentTime;
  await other.controller.enqueueVideoFrames([next]);
  controller.dispose();
  const afterHandoff = hevc(2700000000, "0000010201e04497e199bea0");
  other.renderer.currentTime = 2700000000n;
  await other.controller.enqueueVideoFrames([afterHandoff]);
  expect(slices.size).toBe(3);
  other.controller.dispose();
  // A fresh, context-free observation must not downgrade the previously classified P frame.
  session.inspect("/camera", p, new VideoRun());
  expect(slices.unknownCount).toBe(0);
});

describe("awaited video tick scheduling", () => {
  beforeEach(() => {
    jest.spyOn(H264, "IsAnnexB").mockReturnValue(true);
    jest.spyOn(H264, "IsKeyframe").mockImplementation((data) => data[0] === 0x65);
    jest.spyOn(H264, "GetFrameInfo").mockImplementation((data) => ({
      isKeyFrame: data[0] === 0x65,
      mayNeedRewrite: false,
    }));
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("holds the playback controls until every panel finishes its seek decode", async () => {
    const store = createPlaybackInteractionStateStore();
    const first = setup();
    const second = setup();
    const firstDecode = deferred();
    const secondDecode = deferred();
    const acquireKeyframeSearchLock = () => store.getState().acquireKeyframeSearchLock();
    for (const panel of [first, second]) {
      panel.renderer.acquireKeyframeSearchLock = acquireKeyframeSearchLock;
      panel.renderer.subscribeMessageRange = mockMessageRange([frame(0, "key"), frame(1000)]);
    }
    first.display.mockReturnValueOnce(firstDecode.promise);
    second.display.mockReturnValueOnce(secondDecode.promise);

    first.controller.handleSeek();
    second.controller.handleSeek();

    expect(store.getState().keyframeSearchLockCount).toBe(2);
    await flush();
    expect(first.display).toHaveBeenCalledTimes(1);
    expect(second.display).toHaveBeenCalledTimes(1);

    firstDecode.resolve({ ok: true });
    await flush();
    expect(store.getState().keyframeSearchLockCount).toBe(1);

    secondDecode.resolve({ ok: true });
    await flush();
    expect(store.getState().keyframeSearchLockCount).toBe(0);
    first.controller.dispose();
    second.controller.dispose();
  });

  it("keeps controls blocked during cached GOP replay and a superseding seek", async () => {
    const { controller, renderer, display } = setup();
    const store = createPlaybackInteractionStateStore();
    const observedCounts: number[] = [];
    const unsubscribe = store.subscribe((state) => {
      observedCounts.push(state.keyframeSearchLockCount);
    });
    renderer.acquireKeyframeSearchLock = () => store.getState().acquireKeyframeSearchLock();
    await controller.enqueueVideoFrames([frame(0, "key"), frame(1000)]);
    const oldDecode = deferred();
    const newDecode = deferred();
    display.mockReturnValueOnce(oldDecode.promise).mockReturnValueOnce(newDecode.promise);
    controller.handleSeek();
    await flush();
    expect(store.getState().keyframeSearchLockCount).toBe(1);

    renderer.currentTime = 500n;
    controller.handleSeek();
    expect(observedCounts).not.toContain(0);
    oldDecode.resolve({ ok: true });
    await flush();
    expect(store.getState().keyframeSearchLockCount).toBe(1);

    newDecode.resolve({ ok: true });
    await flush();
    expect(store.getState().keyframeSearchLockCount).toBe(0);
    unsubscribe();
    controller.dispose();
  });

  it.each(["clear", "handleTimestampRegression", "dispose"] as const)(
    "releases only its own pending seek lock on %s",
    async (reset) => {
      const { controller, renderer } = setup();
      const store = createPlaybackInteractionStateStore();
      renderer.acquireKeyframeSearchLock = () => store.getState().acquireKeyframeSearchLock();
      renderer.subscribeMessageRange = jest.fn(() => jest.fn());
      const releaseOtherPanel = store.getState().acquireKeyframeSearchLock();
      controller.handleSeek();
      await flush();
      expect(store.getState().keyframeSearchLockCount).toBe(2);

      controller[reset]();
      await flush();
      expect(store.getState().keyframeSearchLockCount).toBe(1);
      controller.dispose();
      expect(store.getState().keyframeSearchLockCount).toBe(1);
      releaseOtherPanel();
      expect(store.getState().keyframeSearchLockCount).toBe(0);
    },
  );

  it("releases the seek lock when no keyframe can be recovered", async () => {
    const { controller, renderer } = setup();
    const release = jest.fn();
    renderer.acquireKeyframeSearchLock = jest.fn(() => release);
    renderer.subscribeMessageRange = mockMessageRange([]);
    controller.handleSeek();
    await flush();
    expect(renderer.acquireKeyframeSearchLock).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    controller.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not acquire a new seek lock after disposal", () => {
    const { controller, renderer } = setup();
    renderer.acquireKeyframeSearchLock = jest.fn(() => jest.fn());
    controller.dispose();
    controller.handleSeek();
    expect(renderer.acquireKeyframeSearchLock).not.toHaveBeenCalled();
  });

  it("returns a decode promise and clips only the last keyframe suffix", async () => {
    const { controller, display } = setup();
    const tick = [frame(1), frame(2, "key"), frame(3), frame(4, "key"), frame(5), frame(6)];
    const completion = controller.enqueueVideoFrames(tick);
    expect(completion).toBeInstanceOf(Promise);
    expect(display).not.toHaveBeenCalled();
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual(tick.slice(3));
    expect(display.mock.calls[0]![0][0]!.message.data).toBe(tick[3]!.message.data);
    expect(display.mock.calls[0]![2]).toMatchObject({
      retainLateTarget: true,
      targetFrameTimeoutMs: 30,
      anyFrameTimeoutMs: 100,
    });
  });

  it("submits each consecutive tick independently without reading or replaying cache", async () => {
    const receive = jest.spyOn(VideoGopCache.prototype, "framesForReceiveTime");
    const publish = jest.spyOn(VideoGopCache.prototype, "framesForPublishTime");
    const { controller, display } = setup();
    const first = [frame(1, "key"), frame(2)];
    const second = [frame(3), frame(4)];
    void controller.enqueueVideoFrames(first);
    await flush();
    void controller.enqueueVideoFrames(second);
    await flush();
    expect(display.mock.calls.map(([frames]) => frames)).toEqual([first, second]);
    expect(display.mock.calls[1]![2]).toMatchObject({
      targetFrameTimeoutMs: 30,
      anyFrameTimeoutMs: undefined,
    });
    expect(receive).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps one active and one pending, and empty ticks do not replace or gap pending", async () => {
    const { controller, display } = setup();
    const active = deferred();
    display.mockReturnValueOnce(active.promise);
    void controller.enqueueVideoFrames([frame(1, "key")]);
    await flush();
    const next = [frame(2), frame(3)];
    void controller.enqueueVideoFrames(next);
    void controller.enqueueVideoFrames([]);
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
    active.resolve({ ok: true });
    await flush();
    expect(
      display.mock.calls.map(([frames]) => frames.map((event) => toNanoSec(event.receiveTime))),
    ).toEqual([[1n], [2n, 3n]]);
  });

  it("serializes every tick including a queued keyframe and its dependent deltas", async () => {
    const { controller, display } = setup();
    const active = deferred();
    display.mockReturnValueOnce(active.promise);
    const first = controller.enqueueVideoFrames([frame(1, "key")]);
    await flush();
    const key = controller.enqueueVideoFrames([frame(2, "key")]);
    const p1 = controller.enqueueVideoFrames([frame(3)]);
    const p2 = controller.enqueueVideoFrames([frame(4)]);
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
    active.resolve({ ok: true });
    await Promise.all([first, key, p1, p2]);
    expect(
      display.mock.calls.map(([frames]) => frames.map((event) => toNanoSec(event.receiveTime))),
    ).toEqual([[1n], [2n], [3n], [4n]]);
  });

  it.each([12, 13, 120])("submits the full %i-frame suffix in one batch", async (count) => {
    const { controller, display } = setup();
    const frames = Array.from({ length: count }, (_, index) =>
      frame(index, index === 0 ? "key" : "delta"),
    );
    await controller.enqueueVideoFrames(frames);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual(frames);
  });

  it("does not resume deltas across an input discarded while stopped", async () => {
    const { controller, renderer, display } = setup();
    await controller.enqueueVideoFrames([frame(1, "key")]);
    renderer.stopped = true;
    await controller.enqueueVideoFrames([frame(2)]);
    renderer.stopped = false;
    await controller.enqueueVideoFrames([frame(3)]);
    expect(display).toHaveBeenCalledTimes(1);
    await controller.enqueueVideoFrames([frame(4, "key")]);
    expect(display).toHaveBeenCalledTimes(2);
  });

  it("awaits the final EOF batch once and leaves empty stopped ticks idle", async () => {
    const { controller, renderer, display } = setup();
    renderer.stopped = true;
    await controller.enqueueVideoFrames([frame(1, "key"), frame(2)], {}, "end");
    await controller.enqueueVideoFrames([]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![2]!.isVideoFrameRequestCurrent!()).toBe(true);
  });

  it("keeps decoding consecutive ticks when presentation rejects a candidate", async () => {
    const { controller, display } = setup();
    const canDisplayFrame = jest.fn(() => false);
    const first = [frame(1, "key"), frame(2), frame(3)];
    void controller.enqueueVideoFrames(first, { canDisplayFrame });
    await flush();
    void controller.enqueueVideoFrames([frame(4)], { canDisplayFrame });
    await flush();
    expect(display.mock.calls.map(([frames]) => frames)).toEqual([first, [frame(4)]]);
    expect(display.mock.calls[0]![2]!.canDisplayFrame).toBe(canDisplayFrame);
    expect(canDisplayFrame).not.toHaveBeenCalled();
  });

  it("does not look back on playback cache misses or after a decoder reset", async () => {
    const { controller, display, renderer } = setup();
    renderer.subscribeMessageRange = jest.fn();
    void controller.enqueueVideoFrames([frame(1)]);
    await flush();
    void controller.enqueueVideoFrames([frame(2, "key")]);
    await flush();
    controller.resetPlaybackState();
    await flush();
    void controller.enqueueVideoFrames([frame(3)]);
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
    expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
  });

  it("cache eviction alone does not break live decoder continuity", async () => {
    const { controller, display, reset } = setup();
    void controller.enqueueVideoFrames([frame(1, "key")]);
    await flush();
    // Evict cached references without touching the decoder.
    jest.spyOn(VideoGopCache.prototype, "addFrames").mockImplementation(function (
      this: VideoGopCache,
    ) {
      this.clearTopic("/camera");
    });
    void controller.enqueueVideoFrames([frame(2)]);
    await flush();
    expect(display).toHaveBeenCalledTimes(2);
    expect(reset).not.toHaveBeenCalled();
  });

  it.each(["timeout", "failed"] as const)(
    "handles worker %s without replaying a historical target",
    async (reason) => {
      const { controller, display } = setup();
      display.mockResolvedValueOnce({ ok: false, reason });
      void controller.enqueueVideoFrames([frame(1, "key")]);
      await flush();
      void controller.enqueueVideoFrames([frame(2)]);
      await flush();
      expect(display).toHaveBeenCalledTimes(reason === "timeout" ? 2 : 1);
    },
  );

  it("invalidates active generations on backwards timestamps but not duplicate timestamps", async () => {
    const { controller, display } = setup();
    const active = deferred();
    display.mockReturnValueOnce(active.promise);
    void controller.enqueueVideoFrames([frame(10, "key")]);
    await flush();
    const guard = display.mock.calls[0]![2]!.isVideoFrameRequestCurrent!;
    void controller.enqueueVideoFrames([frame(10)]);
    expect(guard()).toBe(true);
    void controller.enqueueVideoFrames([frame(1, "key")]);
    expect(guard()).toBe(false);
    active.resolve({ ok: true });
    await flush();
    expect(display.mock.calls.at(-1)![0]).toEqual([frame(1, "key")]);
  });

  it("drops stopped pending, allows only the latest active target, and never drains at EOF", async () => {
    const { controller, display, renderer } = setup();
    const active = deferred();
    display.mockReturnValueOnce(active.promise);
    void controller.enqueueVideoFrames([frame(1, "key")]);
    await flush();
    void controller.enqueueVideoFrames([frame(2)]);
    renderer.stopped = true;
    controller.updatePlaybackState();
    void controller.enqueueVideoFrames([]);
    expect(display.mock.calls[0]![2]!.isVideoFrameRequestCurrent!()).toBe(false);
    active.resolve({ ok: true });
    await flush();
    void controller.enqueueVideoFrames([frame(3, "key")]);
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
  });

  it("an explicit stopped seek awaits a full cached GOP", async () => {
    const { controller, display, renderer } = setup();
    const frames = Array.from({ length: 20 }, (_, index) =>
      frame(index, index === 0 ? "key" : "delta"),
    );
    void controller.enqueueVideoFrames(frames);
    await flush();
    renderer.currentTime = 19n;
    renderer.stopped = true;
    display.mockClear();
    controller.handleSeek();
    await controller.enqueueVideoFrames([]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual(frames);
    expect(display.mock.calls[0]![1]).toBe("seek");
    expect(display.mock.calls[0]![2]).toMatchObject({
      retainLateTarget: true,
      targetFrameTimeoutMs: 200,
      anyFrameTimeoutMs: 2000,
    });
  });

  it.each([
    [250, 150, 50],
    [150, 150, 149, 120, 101],
  ])("reuses warm GOPs for between-frame backward seeks at %j ms", async (...seekTimes) => {
    const { controller, renderer, display } = setup();
    const frames = [0, 100, 200, 300].map((ms) =>
      frame(ms * 1_000_000, ms === 0 ? "key" : "delta"),
    );
    const request = mockMessageRange(frames);
    const search = jest.fn();
    renderer.subscribeMessageRange = request;
    controller.updateOptions({ onSeekKeyframeSearchChange: search });
    await controller.enqueueVideoFrames(frames);
    renderer.stopped = true;

    for (const seekMs of seekTimes) {
      const targetIndex = Math.floor(seekMs / 100);
      renderer.currentTime = BigInt(seekMs) * 1_000_000n;
      display.mockClear();
      controller.handleSeek();
      // Match Renderer: ingest the backfill before the queued recovery starts.
      await controller.enqueueVideoFrames([
        frame(targetIndex * 100_000_000, targetIndex === 0 ? "key" : "delta"),
      ]);

      expect(request).not.toHaveBeenCalled();
      expect(display).toHaveBeenCalledTimes(1);
      expect(display.mock.calls[0]![0]).toEqual(frames.slice(0, targetIndex + 1));
      expect(display.mock.calls[0]![1]).toBe("seek");
      expect(search).not.toHaveBeenCalledWith({ active: true });
    }
    controller.dispose();
  });

  it("selects the nearest cached keyframe when stepping backwards across GOPs", async () => {
    const { controller, renderer, display } = setup();
    const frames = [0, 100, 200, 300, 400, 500].map((ms) =>
      frame(ms * 1_000_000, ms % 200 === 0 ? "key" : "delta"),
    );
    renderer.subscribeMessageRange = mockMessageRange(frames);
    await controller.enqueueVideoFrames(frames);
    renderer.stopped = true;
    for (const [seekMs, firstIndex, lastIndex] of [
      [450, 4, 4],
      [350, 2, 3],
      [150, 0, 1],
    ] as const) {
      renderer.currentTime = BigInt(seekMs) * 1_000_000n;
      controller.handleSeek();
      await controller.enqueueVideoFrames([frames[lastIndex]!]);
      expect(display.mock.calls.at(-1)![0]).toEqual(frames.slice(firstIndex, lastIndex + 1));
    }
    expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("locates the backfilled GOP by receive time when the publish clock differs", async () => {
    const { controller, renderer, display } = setup();
    const frames = [0, 100, 200].map((ms) => ({
      ...frame((ms + 10_000) * 1_000_000, ms === 0 ? "key" : "delta"),
      receiveTime: fromNanoSec(BigInt(ms) * 1_000_000n),
    }));
    await controller.enqueueVideoFrames(frames);
    renderer.subscribeMessageRange = mockMessageRange(frames);
    renderer.stopped = true;
    renderer.currentTime = 150_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([frames[1]!]);

    expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
    expect(display.mock.calls.at(-1)![0]).toEqual(frames.slice(0, 2));
    controller.dispose();
  });

  it.each(["future", "invalid"])(
    "ignores a %s backfill as the cache lookup target",
    async (kind) => {
      const { controller, renderer, display } = setup();
      const frames = [frame(0, "key"), frame(100_000_000), frame(200_000_000)];
      await controller.enqueueVideoFrames(frames);
      renderer.subscribeMessageRange = mockMessageRange(frames);
      renderer.stopped = true;
      renderer.currentTime = 150_000_000n;
      const backfill = frame(kind === "future" ? 200_000_000 : 100_000_000);
      if (kind === "invalid") {
        backfill.message.data = new Uint8Array();
      }
      controller.handleSeek();
      await controller.enqueueVideoFrames([backfill]);

      expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
      expect(display.mock.calls.at(-1)![0]).toEqual(frames.slice(0, 2));
      controller.dispose();
    },
  );

  it("rejects a cached target with matching timestamps but different content", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const target = frame(100_000_000);
    const wrongTarget = frame(100_000_000);
    wrongTarget.message.data = new Uint8Array([0x41, 1]);
    jest
      .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
      .mockReturnValueOnce([key, wrongTarget]);
    renderer.subscribeMessageRange = mockMessageRange([key, target]);
    renderer.stopped = true;
    renderer.currentTime = 100_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([target]);

    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([key, target]);
    controller.dispose();
  });

  it("replaces stale overlapping GOP frames before a later warm seek", async () => {
    const { controller, renderer, display } = setup();
    const oldKey = frame(0, "key");
    const oldDelta = frame(100_000_000);
    const newKey = frame(0, "key");
    newKey.message.data = new Uint8Array([0x65, 1]);
    const newDelta = frame(100_000_000);
    newDelta.message.data = new Uint8Array([0x41, 1]);
    await controller.enqueueVideoFrames([oldKey, oldDelta]);
    renderer.stopped = true;

    renderer.currentTime = 150_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([newKey, newDelta]);
    expect(display.mock.calls.at(-1)![0]).toEqual([newKey, newDelta]);

    display.mockClear();
    renderer.currentTime = 175_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([newDelta]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([newKey, newDelta]);
    controller.dispose();
  });

  it("does not decode copied overlap frames again on a warm seek after lookback", async () => {
    const { controller, renderer, display } = setup();
    const frames = [0, 100, 200, 300].map((ms) =>
      frame(ms * 1_000_000, ms === 0 ? "key" : "delta"),
    );
    await controller.enqueueVideoFrames(frames.slice(0, 3));
    renderer.subscribeMessageRange = mockMessageRange(
      [0, 100, 200, 300].map((ms) => frame(ms * 1_000_000, ms === 0 ? "key" : "delta")),
    );
    renderer.stopped = true;
    renderer.currentTime = 350_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([frame(300_000_000)]);
    expect(display.mock.calls.at(-1)![0]).toEqual(frames);
    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);

    for (const seekTime of [250_000_000n, 275_000_000n]) {
      renderer.currentTime = seekTime;
      controller.handleSeek();
      await controller.enqueueVideoFrames([frame(200_000_000)]);
      expect(display.mock.calls.at(-1)![0]).toEqual(frames.slice(0, 3));
    }
    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("looks back when cached physical order cannot reach the backfilled target", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const futureReceived = { ...frame(100_000_000), receiveTime: fromNanoSec(400_000_000n) };
    const target = { ...frame(200_000_000), receiveTime: fromNanoSec(100_000_000n) };
    await controller.enqueueVideoFrames([key, futureReceived, target]);
    const request = mockMessageRange([key, target]);
    renderer.subscribeMessageRange = request;
    renderer.currentTime = 150_000_000n;
    renderer.stopped = true;
    display.mockClear();
    controller.handleSeek();
    await controller.enqueueVideoFrames([target]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0].timeRange?.end).toEqual(fromNanoSec(150_000_000n));
    expect(display.mock.calls[0]![0]).toEqual([key, target]);
    controller.dispose();
  });

  it("does not treat a newly appended backfill as proof of a complete cached GOP", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const deltas = [100, 200, 300].map((ms) => ({
      ...frame(100_000_000),
      receiveTime: fromNanoSec(BigInt(ms) * 1_000_000n),
    }));
    await controller.enqueueVideoFrames([key, deltas[0]!]);
    renderer.subscribeMessageRange = mockMessageRange([key, ...deltas]);
    renderer.stopped = true;
    renderer.currentTime = 350_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[2]!]);

    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    expect(display.mock.calls.at(-1)![0]).toEqual([key, ...deltas]);
    controller.dispose();
  });

  it("does not poison later seeks when an uncached delta cannot be recovered", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const deltas = [100, 200, 300].map((ms) => ({
      ...frame(100_000_000),
      receiveTime: fromNanoSec(BigInt(ms) * 1_000_000n),
    }));
    await controller.enqueueVideoFrames([key, deltas[0]!]);
    display.mockClear();
    renderer.stopped = true;
    renderer.currentTime = 350_000_000n;
    for (let index = 0; index < 2; index++) {
      controller.handleSeek();
      await controller.enqueueVideoFrames([deltas[2]!]);
      expect(display).not.toHaveBeenCalled();
    }

    renderer.subscribeMessageRange = mockMessageRange([key, ...deltas]);
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[2]!]);
    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    expect(display.mock.calls.at(-1)![0]).toEqual([key, ...deltas]);
    controller.dispose();
  });

  it("recovers a self-contained keyframe backfill batch without a range service", async () => {
    const { controller, renderer, display } = setup();
    const frames = [frame(0, "key"), frame(100_000_000)];
    renderer.stopped = true;
    renderer.currentTime = 150_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames(frames);
    expect(display.mock.calls.at(-1)![0]).toEqual(frames);

    renderer.stopped = false;
    renderer.currentTime = 200_000_000n;
    const next = frame(200_000_000);
    await controller.enqueueVideoFrames([next]);
    expect(display.mock.calls.at(-1)![0]).toEqual([next]);
    renderer.stopped = true;
    renderer.currentTime = 250_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([next]);
    expect(display.mock.calls.at(-1)![0]).toEqual([...frames, next]);
    controller.dispose();
  });

  it("truncates same-publish-time futures before resuming a warm seek", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const deltas = [100, 200, 300, 400].map((ms) => ({
      ...frame(100_000_000),
      receiveTime: fromNanoSec(BigInt(ms) * 1_000_000n),
    }));
    await controller.enqueueVideoFrames([key, ...deltas.slice(0, 3)]);
    renderer.stopped = true;
    renderer.currentTime = 150_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[0]!]);
    expect(display.mock.calls.at(-1)![0]).toEqual([key, deltas[0]]);

    renderer.stopped = false;
    renderer.currentTime = 400_000_000n;
    await controller.enqueueVideoFrames(deltas.slice(1));
    renderer.stopped = true;
    renderer.currentTime = 450_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[3]!]);
    expect(display.mock.calls.at(-1)![0]).toEqual([key, ...deltas]);
    controller.dispose();
  });

  it("does not bridge an unrecovered seek gap when playback resumes", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const deltas = [100, 200, 300, 400].map((ms) => ({
      ...frame(100_000_000),
      receiveTime: fromNanoSec(BigInt(ms) * 1_000_000n),
    }));
    await controller.enqueueVideoFrames([key, deltas[0]!]);
    renderer.stopped = true;
    renderer.currentTime = 350_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[2]!]);
    renderer.stopped = false;
    renderer.currentTime = 400_000_000n;
    await controller.enqueueVideoFrames([deltas[3]!]);

    renderer.subscribeMessageRange = mockMessageRange([key, ...deltas]);
    renderer.stopped = true;
    renderer.currentTime = 450_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([deltas[3]!]);
    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    expect(display.mock.calls.at(-1)![0]).toEqual([key, ...deltas]);
    controller.dispose();
  });

  it("resumes caching at a new keyframe after seek recovery is unavailable", async () => {
    const { controller, renderer, display } = setup();
    await controller.enqueueVideoFrames([frame(0, "key"), frame(100_000_000)]);
    renderer.stopped = true;
    renderer.currentTime = 350_000_000n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([frame(300_000_000)]);

    renderer.stopped = false;
    renderer.currentTime = 600_000_000n;
    const key = frame(500_000_000, "key");
    const delta = frame(600_000_000);
    await controller.enqueueVideoFrames([frame(400_000_000), key, delta]);
    renderer.stopped = true;
    renderer.currentTime = 650_000_000n;
    display.mockClear();
    controller.handleSeek();
    await controller.enqueueVideoFrames([delta]);
    expect(display.mock.calls[0]![0]).toEqual([key, delta]);
    controller.dispose();
  });

  it("looks back for a backfilled delta without a cached keyframe", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(0, "key");
    const target = frame(100_000_000);
    const request = mockMessageRange([key, target]);
    renderer.subscribeMessageRange = request;
    renderer.currentTime = 150_000_000n;
    renderer.stopped = true;
    controller.handleSeek();
    await controller.enqueueVideoFrames([target]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([key, target]);
    controller.dispose();
  });

  it("discards a superseded seek and its backfilled target", async () => {
    const { controller, renderer, display } = setup();
    const frames = [frame(0, "key"), frame(100_000_000), frame(200_000_000)];
    await controller.enqueueVideoFrames(frames);
    renderer.subscribeMessageRange = mockMessageRange(frames);
    renderer.stopped = true;
    display.mockClear();
    renderer.currentTime = 150_000_000n;
    controller.handleSeek();
    const first = controller.enqueueVideoFrames([frame(100_000_000)]);
    renderer.currentTime = 50_000_000n;
    controller.handleSeek();
    const second = controller.enqueueVideoFrames([frame(0, "key")]);
    await Promise.all([first, second]);

    expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([frames[0]]);
    controller.dispose();
  });

  it.each(["clear", "handleTimestampRegression", "dispose"] as const)(
    "invalidates a pending seek target on %s",
    async (reset) => {
      const { controller, renderer, display } = setup();
      const frames = [frame(0, "key"), frame(100_000_000), frame(200_000_000)];
      await controller.enqueueVideoFrames(frames);
      renderer.subscribeMessageRange = mockMessageRange(frames);
      renderer.stopped = true;
      renderer.currentTime = 150_000_000n;
      display.mockClear();
      controller.handleSeek();
      const work = controller.enqueueVideoFrames([frame(100_000_000)]);
      controller[reset]();
      await work;

      expect(display).not.toHaveBeenCalled();
      expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
      if (reset !== "dispose") {
        renderer.currentTime = 250_000_000n;
        controller.handleSeek();
        await controller.enqueueVideoFrames([]);
        expect(display.mock.calls[0]![0]).toEqual(frames);
        expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
        controller.dispose();
      }
    },
  );

  it("extends the cached GOP after seeking and resumes without a range subscription", async () => {
    const { controller, renderer, display } = setup();
    const key = frame(1, "key");
    const first = frame(2);
    const next = frame(3);
    await controller.enqueueVideoFrames([key, first]);
    renderer.currentTime = 2n;
    controller.handleSeek();
    await controller.enqueueVideoFrames([]);
    renderer.currentTime = 3n;
    await controller.enqueueVideoFrames([next]);
    display.mockClear();
    controller.handleSeek();
    await controller.enqueueVideoFrames([]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([key, first, next]);
    expect(display.mock.calls[0]![1]).toBe("seek");
  });

  it("does not reset the decoder merely because a stopped active result is stale", async () => {
    const { controller, renderer, display, reset } = setup();
    const active = deferred();
    display.mockReturnValueOnce(active.promise);
    void controller.enqueueVideoFrames([frame(1, "key")]);
    await flush();
    void controller.enqueueVideoFrames([frame(2)]);
    renderer.stopped = true;
    controller.updatePlaybackState();
    active.resolve({ ok: false, reason: "stale" });
    await flush();
    expect(reset).not.toHaveBeenCalled();
    renderer.stopped = false;
    void controller.enqueueVideoFrames([frame(3)]);
    await flush();
    expect(display).toHaveBeenCalledTimes(1);
  });

  it("cancels a late target after new input, but not on an empty tick or before done", async () => {
    const { controller } = setup();
    const cancelLateTarget = jest.fn();
    controller.updateOptions({ cancelLateTarget });
    void controller.enqueueVideoFrames([frame(1, "key")]);
    expect(cancelLateTarget).not.toHaveBeenCalled();
    await flush();
    expect(cancelLateTarget).toHaveBeenCalledTimes(1);
    void controller.enqueueVideoFrames([]);
    await flush();
    expect(cancelLateTarget).toHaveBeenCalledTimes(1);
    void controller.enqueueVideoFrames([frame(2)]);
    expect(cancelLateTarget).toHaveBeenCalledTimes(1);
    await flush();
    expect(cancelLateTarget).toHaveBeenCalledTimes(2);
  });

  it("starts explicit range lookback only after the synchronous stack and cancels it when the head moves", async () => {
    const { controller, renderer, display } = setup();
    const unsubscribe = jest.fn();
    renderer.subscribeMessageRange = jest.fn(() => unsubscribe);
    controller.handleSeek();
    expect(renderer.subscribeMessageRange).not.toHaveBeenCalled();
    await flush();
    expect(renderer.subscribeMessageRange).toHaveBeenCalledTimes(1);
    renderer.currentTime++;
    controller.updatePlaybackState();
    await flush();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(display).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("uses the preserved keyframe index for an evicted GOP more than 60 seconds before seek", async () => {
    const { controller, renderer, display } = setup();
    renderer.stopped = true;
    const keyframe = frame(1_000_000_000, "key");
    const observedEnd = frame(120_000_000_000);
    // Observe the continuous GOP covering 1s..120s before payload eviction.
    void controller.enqueueVideoFrames([keyframe, observedEnd]);
    await flush();
    // Simulate payload eviction while retaining the real cache's independently stored keyframe index.
    jest.spyOn(VideoGopCache.prototype, "framesForReceiveTime").mockReturnValue(undefined);
    jest
      .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
      .mockReturnValue(undefined);
    renderer.currentTime = 120_000_000_000n;
    const target = frame(Number(renderer.currentTime));
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        void args.onNewRangeIterator(
          (async function* () {
            yield [keyframe, target];
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    controller.handleSeek();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0].timeRange).toEqual({
      start: keyframe.receiveTime,
      end: target.receiveTime,
    });
    expect(display.mock.calls[0]![0]).toEqual([keyframe, target]);
    controller.dispose();
  });

  it("jumps directly to knownKeyframe in 1 range read when seek targetTime falls between frames after an evicted GOP", async () => {
    const { controller, renderer, display } = setup();
    renderer.stopped = true;
    const keyframe = frame(1_000_000_000, "key");
    const observedEnd = frame(120_000_000_000);
    // Observe the continuous GOP covering 1s..120.000s before payload eviction.
    void controller.enqueueVideoFrames([keyframe, observedEnd]);
    await flush();
    jest.spyOn(VideoGopCache.prototype, "framesForReceiveTime").mockReturnValue(undefined);
    jest
      .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
      .mockReturnValue(undefined);

    // Seek to 120.015s (15ms after the last observed frame), while backfill delivers the 120.000s delta.
    const seekTargetNs = 120_015_000_000n;
    renderer.currentTime = seekTargetNs;
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        void args.onNewRangeIterator(
          (async function* () {
            yield [keyframe, observedEnd];
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    controller.handleSeek();
    void controller.enqueueVideoFrames([observedEnd]);
    await flush();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0].timeRange).toEqual({
      start: keyframe.receiveTime,
      end: fromNanoSec(seekTargetNs),
    });
    expect(display.mock.calls[0]![0]).toEqual([keyframe, observedEnd]);
    controller.dispose();
  });

  it("tries short lookback windows before a stale distant keyframe on unseen forward seeks (70s -> 95s)", async () => {
    const { controller, renderer, display } = setup();
    renderer.stopped = true;
    // Visit 70s (keyframe at 69.5s, delta at 70s) so 69.5s is recorded with coverage ending at 70s.
    void controller.enqueueVideoFrames([frame(69_500_000_000, "key"), frame(70_000_000_000)]);
    await flush();

    // Seek forward across an unseen 25s region to 95s.
    renderer.currentTime = 95_000_000_000n;
    const key93_5 = frame(93_500_000_000, "key");
    const target95 = frame(95_000_000_000);
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        // First 1s window [94s..95s] has only delta; second 2s window [93s..94s] has keyframe.
        const slice = request.mock.calls.length === 1 ? [target95] : [key93_5];
        void args.onNewRangeIterator(
          (async function* () {
            yield slice;
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    controller.handleSeek();
    await flush();
    await flush();

    // Must probe [94s..95s] then [93s..94s], NEVER downloading [69.5s..95s]!
    expect(request.mock.calls.map(([args]) => args.timeRange)).toEqual([
      { start: fromNanoSec(94_000_000_000n), end: fromNanoSec(95_000_000_000n) },
      { start: fromNanoSec(93_000_000_000n), end: fromNanoSec(94_000_000_000n) },
    ]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([key93_5, target95]);
    controller.dispose();
  });

  it("still falls back to an unverified >60s knownKeyframe after shorter windows find no keyframe", async () => {
    const { controller, renderer, display } = setup();
    renderer.stopped = true;
    const keyframe = frame(1_000_000_000, "key");
    void controller.enqueueVideoFrames([keyframe]);
    await flush();

    renderer.currentTime = 120_000_000_000n;
    const target = frame(120_000_000_000);
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        const startNs = toNanoSec(args.timeRange!.start);
        const slice =
          startNs === 1_000_000_000n ? [keyframe] : startNs === 119_000_000_000n ? [target] : [];
        void args.onNewRangeIterator(
          (async function* () {
            yield slice;
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    controller.handleSeek();
    for (let i = 0; i < 12; i++) {
      await flush();
    }

    // Short windows [119s..60s] run first, followed by fallback to knownKeyframe at 1s.
    expect(request.mock.calls.map(([args]) => toNanoSec(args.timeRange!.start))).toEqual([
      119_000_000_000n,
      118_000_000_000n,
      115_000_000_000n,
      110_000_000_000n,
      100_000_000_000n,
      80_000_000_000n,
      60_000_000_000n,
      1_000_000_000n,
    ]);
    expect(display).toHaveBeenCalledTimes(1);
    expect(display.mock.calls[0]![0]).toEqual([keyframe, target]);
    controller.dispose();
  });

  it("falls back to older windows without reversing ranges when a known keyframe read is empty", async () => {
    const { controller, renderer, display } = setup();
    renderer.currentTime = 10_000_000_000n;
    jest
      .spyOn(VideoGopCache.prototype, "nearestKeyframeReceiveTimeAtOrBefore")
      .mockReturnValue(fromNanoSec(8_000_000_000n));
    const keyframe = frame(5_000_000_000, "key");
    const target = frame(10_000_000_000);
    const request = jest.fn<ReturnType<SubscribeMessageRange>, Parameters<SubscribeMessageRange>>(
      (args) => {
        const frames = request.mock.calls.length === 1 ? [] : [keyframe, target];
        void args.onNewRangeIterator(
          (async function* () {
            yield frames;
          })(),
        );
        return jest.fn();
      },
    );
    renderer.subscribeMessageRange = request;
    controller.handleSeek();
    await flush();
    await flush();
    expect(request.mock.calls.map(([args]) => args.timeRange)).toEqual([
      { start: fromNanoSec(8_000_000_000n), end: target.receiveTime },
      { start: keyframe.receiveTime, end: fromNanoSec(8_000_000_000n) },
    ]);
    expect(display.mock.calls[0]![0]).toEqual([keyframe]);
    controller.dispose();
  });

  it.each(["timeout", "exception"])(
    "falls back to a short window after a sparse-index wide range %s exhausts retries",
    async (failure) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      const { controller, renderer, display } = setup();
      try {
        renderer.stopped = true;
        // Observe the full 1s..600s GOP then simulate payload eviction so the wide known-keyframe
        // read [1s..600s] is attempted first and its failure exercises fallback to [599s..600s].
        void controller.enqueueVideoFrames([frame(1_000_000_000, "key"), frame(600_000_000_000)]);
        await flush();
        jest.spyOn(VideoGopCache.prototype, "framesForReceiveTime").mockReturnValue(undefined);
        jest
          .spyOn(VideoGopCache.prototype, "seekAndReturnFramesForReceiveTime")
          .mockReturnValue(undefined);
        renderer.currentTime = 600_000_000_000n;
        const frames = [frame(599_000_000_000, "key"), frame(600_000_000_000)];
        const request = jest.fn<
          ReturnType<SubscribeMessageRange>,
          Parameters<SubscribeMessageRange>
        >((args) => {
          const wide = toNanoSec(args.timeRange!.start) === 1_000_000_000n;
          if (!wide || failure === "exception") {
            void args.onNewRangeIterator(
              (async function* () {
                if (wide) {
                  throw new Error("Range unavailable");
                }
                yield frames;
              })(),
            );
          }
          return jest.fn();
        });
        renderer.subscribeMessageRange = request;
        controller.handleSeek();
        await flush();
        await jest.advanceTimersByTimeAsync(21_301);
        expect(request.mock.calls.map(([args]) => args.timeRange)).toEqual([
          ...Array.from({ length: 4 }, () => ({
            start: fromNanoSec(1_000_000_000n),
            end: fromNanoSec(renderer.currentTime),
          })),
          { start: frames[0]!.receiveTime, end: frames[1]!.receiveTime },
        ]);
        expect(display).toHaveBeenCalledTimes(1);
        expect(display.mock.calls[0]![0]).toEqual(frames);
      } finally {
        controller.dispose();
        jest.useRealTimers();
      }
    },
  );

  it.each(["success", "failure", "cancelled"] as const)(
    "records one complete lookback %s under the captured seek and releases its telemetry task",
    async (outcome) => {
      const { controller, renderer } = setup();
      const capture = jest
        .spyOn(playbackPerformanceMetrics, "captureActiveSeek")
        .mockReturnValue(7);
      const finish = jest.fn();
      const begin = jest
        .spyOn(playbackPerformanceMetrics, "beginVisualTask")
        .mockReturnValue(finish);
      const record = jest.spyOn(playbackPerformanceMetrics, "recordVideoLookback");
      const range = jest.spyOn(playbackPerformanceMetrics, "recordVideoRangeRead");
      let request: Parameters<SubscribeMessageRange>[0] | undefined;
      renderer.subscribeMessageRange = (args) => {
        request = args;
        return jest.fn();
      };
      controller.handleSeek();
      expect(begin).not.toHaveBeenCalled();
      await flush();
      expect(begin).toHaveBeenCalledTimes(1);
      expect(finish).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      // Any newer sampled seek must not receive this recovery's measurements.
      capture.mockReturnValue(8);
      if (outcome === "cancelled") {
        renderer.currentTime++;
        controller.updatePlaybackState();
      } else {
        await request!.onNewRangeIterator(
          (async function* () {
            yield outcome === "success" ? [frame(900, "key"), frame(1000)] : [];
          })(),
        );
      }
      await flush();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(7, outcome);
      expect(range).toHaveBeenCalledWith(7, outcome === "cancelled" ? "cancelled" : "success");
      expect(finish).toHaveBeenCalledTimes(1);
      expect(record.mock.invocationCallOrder[0]).toBeLessThan(finish.mock.invocationCallOrder[0]!);
      controller.dispose();
    },
  );

  it("keeps seek telemetry open until a slow range lookback finishes", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
    const metrics = new PlaybackPerformanceMetrics({ sampleRate: 1, random: () => 0 });
    const sink = jest.fn();
    const uninstall = metrics.installSink(sink);
    const { controller, renderer } = setup();
    try {
      jest
        .spyOn(playbackPerformanceMetrics, "captureActiveSeek")
        .mockImplementation(() => metrics.captureActiveSeek());
      jest
        .spyOn(playbackPerformanceMetrics, "beginVisualTask")
        .mockImplementation(() => metrics.beginVisualTask());
      jest
        .spyOn(playbackPerformanceMetrics, "recordVideoLookback")
        .mockImplementation((id, outcome) => {
          metrics.recordVideoLookback(id, outcome);
        });
      jest
        .spyOn(playbackPerformanceMetrics, "recordVideoRangeRead")
        .mockImplementation((id, outcome) => {
          metrics.recordVideoRangeRead(id, outcome);
        });
      let request: Parameters<SubscribeMessageRange>[0] | undefined;
      renderer.subscribeMessageRange = (args) => {
        request = args;
        return jest.fn();
      };
      metrics.beginSeek();
      controller.handleSeek();
      metrics.markPlayerReady(0);
      await flush();
      await jest.advanceTimersByTimeAsync(300);
      expect(sink).not.toHaveBeenCalled();
      await request!.onNewRangeIterator(
        (async function* () {
          yield [frame(900, "key")];
        })(),
      );
      await flush();
      await jest.advanceTimersByTimeAsync(250);
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "settled",
          lookback_count: 1,
          range_read_count: 1,
        }),
      );
    } finally {
      controller.dispose();
      uninstall();
      jest.useRealTimers();
    }
  });
  it("retains legacy array payloads during ingest and converts them only after done", async () => {
    const { controller, display } = setup();
    const bytes = [0x65];
    const legacy = { ...frame(1, "key"), message: { ...frame(1, "key").message, data: bytes } };
    const add = jest.spyOn(VideoGopCache.prototype, "addFrames");
    void controller.enqueueVideoFrames([legacy as unknown as MessageEvent<CompressedVideo>]);
    expect(add.mock.calls[0]![0][0]!.message).toMatchObject({ data: bytes });
    expect((add.mock.calls[0]![0][0]!.message as { data: unknown }).data).toBe(bytes);
    expect(display).not.toHaveBeenCalled();
    await flush();
    expect(display.mock.calls[0]![0][0]!.message.data).toEqual(new Uint8Array(bytes));
    expect(legacy.message.data).toBe(bytes);
  });

  it("decodes legacy ticks serially without superseding their input", async () => {
    const { controller, display } = setup();
    const legacy = { ...frame(1, "key"), message: { ...frame(1, "key").message, data: [0x65] } };
    void controller.enqueueVideoFrames([legacy as unknown as MessageEvent<CompressedVideo>]);
    void controller.enqueueVideoFrames([frame(2)]);
    await flush();
    expect(display.mock.calls.map(([frames]) => frames)).toEqual([[frame(1, "key")], [frame(2)]]);
    void controller.enqueueVideoFrames([frame(3, "key")]);
    await flush();
    expect(display.mock.calls[2]![0]).toEqual([frame(3, "key")]);
  });

  it.each(["h264", "h265"])(
    "recognizes legacy %s keyframes with the real parser before deferred payload conversion",
    async (format) => {
      jest.restoreAllMocks();
      const { controller, display } = setup();
      const tick = ["delta", "key", "delta", "key", "delta"].map((kind, index) => ({
        ...frame(index),
        message: {
          ...frame(index).message,
          format,
          data:
            format === "h264"
              ? [0, 0, 0, 1, kind === "key" ? 0x65 : 0x41]
              : [0, 0, 0, 1, kind === "key" ? 0x26 : 0x02, 1],
        },
      }));
      const add = jest.spyOn(VideoGopCache.prototype, "addFrames");
      void controller.enqueueVideoFrames(tick as unknown as MessageEvent<CompressedVideo>[]);
      expect(display).not.toHaveBeenCalled();
      for (let i = 0; i < tick.length; i++) {
        expect((add.mock.calls[0]![0][i]!.message as { data: unknown }).data).toBe(
          tick[i]!.message.data,
        );
      }
      await flush();
      expect(display).toHaveBeenCalledTimes(1);
      expect(display.mock.calls[0]![0]).toEqual(
        tick.slice(3).map((event) => ({
          ...event,
          message: { ...event.message, data: new Uint8Array(event.message.data) },
        })),
      );
      expect(tick.every((event) => Array.isArray(event.message.data))).toBe(true);
    },
  );

  it("reuses diagnostics.inspect() NAL metadata on hot path without redundant H264.IsKeyframe rescans", async () => {
    jest.restoreAllMocks();
    const session = new PlaybackDiagnostics();
    const isKeyframeSpy = jest.spyOn(H264, "IsKeyframe");
    const { controller, display } = setup({ session, panelId: "p0" });

    const key = frame(1_000_000_000, "key");
    key.message.data = Uint8Array.of(0, 0, 0, 1, 0x65, 0xb0);
    const delta = frame(1_033_000_000, "delta");
    delta.message.data = Uint8Array.of(0, 0, 0, 1, 0x41, 0xa0);

    await controller.enqueueVideoFrames([key, delta]);

    // diagnostics.inspect() parsed each packet once; CompressedVideoController reused the result
    // without calling H264.IsKeyframe() again AND forwarded pre-parsed metadata via getFrameInfo!
    expect(isKeyframeSpy).toHaveBeenCalledTimes(0);
    expect(display).toHaveBeenCalledTimes(1);
    const [displayedFrames, , displayOptions] = display.mock.calls[0]!;
    expect(displayOptions?.getFrameInfo?.(displayedFrames[0]!)).toEqual({
      type: "key",
      mayNeedRewrite: true,
    });
    expect(displayOptions?.getFrameInfo?.(displayedFrames[1]!)).toEqual({
      type: "delta",
      mayNeedRewrite: false,
    });
    controller.dispose();
  });
});

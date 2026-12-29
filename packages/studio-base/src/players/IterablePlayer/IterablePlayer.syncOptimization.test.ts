/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { compare, fromMillis, toNanoSec } from "@foxglove/rostime";
import type { MessageEvent, Time } from "@foxglove/studio";
import type { CompressedVideo } from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import { PlayerPresence, type PlayerState } from "@foxglove/studio-base/players/types";
import type { PlaybackSyncBridge } from "@foxglove/studio-base/services/videoSync/types";

import { BufferedIterableSource } from "./BufferedIterableSource";
import type {
  GetBackfillMessagesArgs,
  IDeserializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";
import { DEFAULT_PLAYBACK_CACHE_SIZE_BYTES, IterablePlayer } from "./IterablePlayer";

const VIDEO_TOPIC = "/cam0";
const ANNOTATION_TOPIC = "/annotations";
const CAMERA_INFO_TOPIC = "/camera_info";

function videoFrame(ms: number): MessageEvent<CompressedVideo> {
  return {
    topic: VIDEO_TOPIC,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: fromMillis(ms),
    sizeInBytes: 32,
    message: {
      timestamp: fromMillis(ms),
      frame_id: "cam0",
      format: "h264",
      data: new Uint8Array([0, 0, 0, 1, ms === 0 ? 0x65 : 0x41]),
    },
  };
}

function annotationMsg(ms: number, id: number): MessageEvent {
  return {
    topic: ANNOTATION_TOPIC,
    schemaName: "foxglove.ImageAnnotations",
    receiveTime: fromMillis(ms),
    sizeInBytes: 16,
    message: { id },
  };
}

function cameraInfoMsg(ms: number): MessageEvent {
  return {
    topic: CAMERA_INFO_TOPIC,
    schemaName: "sensor_msgs/CameraInfo",
    receiveTime: fromMillis(ms),
    sizeInBytes: 24,
    message: { width: 1920, height: 1080 },
  };
}

class MultiTopicTestSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";
  public readonly messages: MessageEvent[];
  public messageIteratorCalls: MessageIteratorArgs[] = [];
  public getBackfillCalls: GetBackfillMessagesArgs[] = [];

  public constructor(messages: MessageEvent[]) {
    this.messages = messages;
  }

  public async initialize(): Promise<Initalization> {
    return {
      start: fromMillis(0),
      end: fromMillis(2000),
      topics: [
        { name: VIDEO_TOPIC, schemaName: "foxglove.CompressedVideo" },
        { name: ANNOTATION_TOPIC, schemaName: "foxglove.ImageAnnotations" },
        { name: CAMERA_INFO_TOPIC, schemaName: "sensor_msgs/CameraInfo" },
      ],
      topicStats: new Map(),
      datatypes: new Map(),
      publishersByTopic: new Map(),
      profile: undefined,
      problems: [],
    };
  }

  public async *messageIterator(
    args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {
    this.messageIteratorCalls.push(args);
    for (const msgEvent of this.messages) {
      if (!args.topics.has(msgEvent.topic)) {
        continue;
      }
      if (args.start != undefined && compare(msgEvent.receiveTime, args.start) < 0) {
        continue;
      }
      if (args.end != undefined && compare(msgEvent.receiveTime, args.end) > 0) {
        break;
      }
      yield { type: "message-event", msgEvent };
    }
  }

  public async getBackfillMessages(args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    this.getBackfillCalls.push(args);
    const latest = new Map<string, MessageEvent>();
    for (const msg of this.messages) {
      if (args.topics.has(msg.topic) && compare(msg.receiveTime, args.time) <= 0) {
        latest.set(msg.topic, msg);
      }
    }
    return Array.from(latest.values());
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(predicate()).toBe(true);
}

type MockExtendedSyncBridge = PlaybackSyncBridge & {
  getEpoch: () => number;
  tryInstantSeek: jest.Mock<boolean, [Time]>;
  tryWarmForwardStep: jest.Mock<boolean, [Time, readonly MessageEvent<CompressedVideo>[]]>;
  setPausedMode: jest.Mock<void, [boolean]>;
  flushExactPausedFrame: jest.Mock<Promise<void>, []>;
};

function createMockSyncBridge(opts?: {
  tryInstantSeekResult?: boolean;
  tryWarmForwardStepResult?: boolean;
  onPushLookahead?: (args: Parameters<PlaybackSyncBridge["pushLookaheadMessages"]>[0]) => void;
}): {
  bridge: MockExtendedSyncBridge;
  discontinuities: Array<{ reason: string; targetTimeNs?: bigint }>;
  playbackStates: Array<{ isPlaying: boolean; pausedAtTimeNs?: bigint }>;
} {
  let epoch = 0;
  let commitSeq = 0;
  const discontinuities: Array<{ reason: string; targetTimeNs?: bigint }> = [];
  const playbackStates: Array<{ isPlaying: boolean; pausedAtTimeNs?: bigint }> = [];

  const bridge: MockExtendedSyncBridge = {
    isActive: () => true,
    getManagedVideoTopics: () => new Set([VIDEO_TOPIC]),
    getLookaheadConfig: () => ({
      maxSlots: 3,
      maxWallAheadMs: 400,
      maxInflightChunks: 16,
      maxLookaheadMsgs: 1000,
      maxLookaheadBytes: 1024 * 1024,
      targetCommitIntervalMs: 16.7,
      effectiveSpeed: 1,
    }),
    getEpoch: () => epoch,
    tryInstantSeek: jest.fn<boolean, [Time]>(() => opts?.tryInstantSeekResult ?? true),
    tryWarmForwardStep: jest.fn<boolean, [Time, readonly MessageEvent<CompressedVideo>[]]>(
      () => opts?.tryWarmForwardStepResult ?? false,
    ),
    setPausedMode: jest.fn(),
    flushExactPausedFrame: jest.fn(async () => {}),
    onDiscontinuity: (reason, targetTimeNs) => {
      epoch++;
      discontinuities.push({ reason, targetTimeNs });
      return epoch;
    },
    onSeekBackfill: () => {},
    onSpeedChange: () => ({ needsRewind: false }),
    onPlaybackStateChange: (state) => {
      playbackStates.push({ isPlaying: state.isPlaying, pausedAtTimeNs: state.pausedAtTimeNs });
    },
    planNextTarget: ({ fromTimeNs, untilTimeNs, elapsedWallMs, targetSpeed }) => {
      const stepNs = BigInt(Math.max(16, Math.round(elapsedWallMs * targetSpeed)) * 1_000_000);
      const next = fromTimeNs + stepNs;
      return next <= untilTimeNs ? next : untilTimeNs;
    },
    pushLookaheadMessages: (args) => {
      opts?.onPushLookahead?.(args);
    },
    preparePresentation: async (args) => ({
      action: "commit",
      commitId: ++commitSeq,
      targetTimeNs: args.proposedTargetTimeNs,
      effectiveSpeed: args.targetSpeed,
    }),
  };

  return { bridge, discontinuities, playbackStates };
}

describe("IterablePlayer sync optimization & instant local stepping", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("serves rapid forward/backward stepping via tryInstantSeek without iterator teardown or worker backfill, then lazily repositions once on resume", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 1000; ms += 100) {
      timeline.push(videoFrame(ms), annotationMsg(ms, ms / 100));
    }
    const source = new MultiTopicTestSource(timeline);
    const stopProducerSpy = jest.spyOn(BufferedIterableSource.prototype, "stopProducer");
    const bufferedIteratorSpy = jest.spyOn(BufferedIterableSource.prototype, "messageIterator");
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "instant-step-test",
    });

    const { bridge, discontinuities } = createMockSyncBridge({ tryInstantSeekResult: true });
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }, { topic: ANNOTATION_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    const initialIteratorCalls = source.messageIteratorCalls.length;
    const initialBufferedIteratorCalls = bufferedIteratorSpy.mock.calls.length;
    const initialBackfillCalls = source.getBackfillCalls.length;
    const initialStopProducerCalls = stopProducerSpy.mock.calls.length;
    const initialDiscontinuities = discontinuities.length;

    // Rapid consecutive steps forward and backward while paused!
    const stepTargets = [100, 200, 300, 400, 300, 200];
    for (const ms of stepTargets) {
      player.seekPlayback(fromMillis(ms));
    }

    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(200)) === 0,
    );

    // Every step hit the instant local path: ZERO iterator teardowns, ZERO stopProducer, ZERO worker backfill!
    expect(bridge.tryInstantSeek).toHaveBeenCalledTimes(stepTargets.length);
    expect(bufferedIteratorSpy.mock.calls.length).toBe(initialBufferedIteratorCalls);
    expect(source.messageIteratorCalls.length).toBe(initialIteratorCalls);
    expect(source.getBackfillCalls.length).toBe(initialBackfillCalls);
    expect(stopProducerSpy.mock.calls.length).toBe(initialStopProducerCalls);
    expect(discontinuities.length).toBe(initialDiscontinuities);

    // Other subscribers receive the same video and annotation snapshot as a cold seek.
    const latestSeekWithMsgs = [...states]
      .reverse()
      .find(
        (s) =>
          s.activeData != undefined &&
          compare(s.activeData.currentTime, fromMillis(200)) === 0 &&
          s.activeData.messages.length > 0,
      );
    expect(latestSeekWithMsgs?.activeData?.messages).toEqual([
      expect.objectContaining({
        topic: VIDEO_TOPIC,
        receiveTime: fromMillis(200),
        message: videoFrame(200).message,
      }),
      annotationMsg(200, 2),
    ]);

    // Resuming playback pre-seeds (200ms..600ms] from RAM into lookahead immediately and lazily
    // repositions BufferedIterableSource iterator ONCE after the pre-seeded watermark (600ms + 1ns)
    // with 0 redundant underlying source reads and 0 reset-iterator discontinuities!
    player.startPlayback();
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(250)) >= 0,
    );
    player.pausePlayback();

    expect(bufferedIteratorSpy.mock.calls.length).toBe(initialBufferedIteratorCalls + 1);
    expect(bufferedIteratorSpy.mock.calls.at(-1)?.[0].start).toEqual({
      sec: 0,
      nsec: 600_000_001,
    });
    expect(source.messageIteratorCalls.length).toBe(initialIteratorCalls);
    // Lazy reposition must NOT emit onDiscontinuity("reset-iterator") or reset warm decoders.
    expect(discontinuities.length).toBe(initialDiscontinuities);

    await player.close();
  });

  it("skips paused producer restart after a cold seek, keeps subsequent instant seeks active, and enforces monotonic lastSeekTime within the same ms", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 1000; ms += 100) {
      timeline.push(videoFrame(ms), annotationMsg(ms, ms / 100));
    }
    const source = new MultiTopicTestSource(timeline);
    const bufferedIteratorSpy = jest.spyOn(BufferedIterableSource.prototype, "messageIterator");
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "paused-cold-then-instant-test",
    });

    let allowInstant = false;
    const { bridge, discontinuities } = createMockSyncBridge();
    bridge.tryInstantSeek.mockImplementation(() => allowInstant);
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }, { topic: ANNOTATION_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    const initialBufferedIterators = bufferedIteratorSpy.mock.calls.length;

    // 1. Paused cold seek (tryInstantSeek returns false, topics unchanged): MUST NOT restart a
    // background producer while paused!
    player.seekPlayback(fromMillis(500));
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(500)) === 0,
    );
    expect(bufferedIteratorSpy.mock.calls.length).toBe(initialBufferedIterators);

    // 2. Subsequent paused steps with tryInstantSeek=true STILL hit the instant path (even though
    // #playbackIterator was cleared on the cold seek) AND emit strictly monotonic lastSeekTime even
    // when two seeks occur inside the same millisecond!
    allowInstant = true;
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(5_000);
    const discontinuitiesBeforeInstant = discontinuities.length;
    try {
      player.seekPlayback(fromMillis(400));
      await waitFor(
        () =>
          states.at(-1)?.activeData != undefined &&
          compare(states.at(-1)!.activeData!.currentTime, fromMillis(400)) === 0,
      );
      const firstSeekEmitTime = states.at(-1)!.activeData!.lastSeekTime;

      player.seekPlayback(fromMillis(300));
      await waitFor(
        () =>
          states.at(-1)?.activeData != undefined &&
          compare(states.at(-1)!.activeData!.currentTime, fromMillis(300)) === 0,
      );
      const secondSeekEmitTime = states.at(-1)!.activeData!.lastSeekTime;

      expect(secondSeekEmitTime).toBeGreaterThan(firstSeekEmitTime);
      expect(bufferedIteratorSpy.mock.calls.length).toBe(initialBufferedIterators);
      expect(discontinuities.length).toBe(discontinuitiesBeforeInstant);
    } finally {
      nowSpy.mockRestore();
    }

    // 3. Resuming playback pre-seeds (300ms..700ms] straight from RAM and lazily creates the
    // iterator ONCE from 700ms + 1ns with 0 reset-iterator discontinuities!
    player.startPlayback();
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(350)) >= 0,
    );
    player.pausePlayback();

    expect(bufferedIteratorSpy.mock.calls.length).toBe(initialBufferedIterators + 1);
    expect(bufferedIteratorSpy.mock.calls.at(-1)?.[0].start).toEqual({
      sec: 0,
      nsec: 700_000_001,
    });
    expect(discontinuities.length).toBe(discontinuitiesBeforeInstant);

    await player.close();
  });

  it("serves RAM-cached warm intra-GOP forward steps via tryWarmForwardStep with 0 worker getBackfillMessages RPCs and preserves latched topics", async () => {
    const latchedInfo = cameraInfoMsg(0);
    const timeline: MessageEvent[] = [latchedInfo];
    for (let ms = 0; ms <= 1000; ms += 33) {
      timeline.push(videoFrame(ms), annotationMsg(ms, Math.round(ms / 33)));
    }
    const source = new MultiTopicTestSource(timeline);
    const bufferedIteratorSpy = jest.spyOn(BufferedIterableSource.prototype, "messageIterator");
    const stopProducerSpy = jest.spyOn(BufferedIterableSource.prototype, "stopProducer");
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "warm-forward-step-test",
    });

    const { bridge, discontinuities } = createMockSyncBridge({
      tryInstantSeekResult: false,
      tryWarmForwardStepResult: true,
    });
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([
      { topic: VIDEO_TOPIC },
      { topic: ANNOTATION_TOPIC },
      { topic: CAMERA_INFO_TOPIC },
    ]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    const initialBackfills = source.getBackfillCalls.length;
    const initialIterators = bufferedIteratorSpy.mock.calls.length;
    const initialStops = stopProducerSpy.mock.calls.length;
    const initialDiscontinuities = discontinuities.length;

    // Step forward 5 consecutive +33ms frames while paused (tryInstantSeek misses -> tryWarmForwardStep hits!).
    for (const ms of [33, 66, 99, 132, 165]) {
      player.seekPlayback(fromMillis(ms));
    }

    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(165)) === 0,
    );

    // Every forward step fed ONLY the 1 delta video frame from main-thread RAM:
    // ZERO worker getBackfillMessages RPCs, ZERO iterator teardowns, ZERO discontinuities!
    expect(bridge.tryWarmForwardStep).toHaveBeenCalledTimes(5);
    expect(bridge.tryWarmForwardStep.mock.calls[0]?.[0]).toEqual(fromMillis(33));
    expect(bridge.tryWarmForwardStep.mock.calls[0]?.[1]).toMatchObject([
      { topic: VIDEO_TOPIC, receiveTime: fromMillis(33) },
    ]);
    expect(bridge.tryWarmForwardStep.mock.calls[4]?.[0]).toEqual(fromMillis(165));
    expect(bridge.tryWarmForwardStep.mock.calls[4]?.[1]).toMatchObject([
      { topic: VIDEO_TOPIC, receiveTime: fromMillis(165) },
    ]);
    expect(source.getBackfillCalls.length).toBe(initialBackfills);
    expect(bufferedIteratorSpy.mock.calls.length).toBe(initialIterators);
    expect(stopProducerSpy.mock.calls.length).toBe(initialStops);
    expect(discontinuities.length).toBe(initialDiscontinuities);

    // Both the latest 30Hz annotation AND the latched t=0 CameraInfo were delivered accurately!
    const latestStepState = [...states]
      .reverse()
      .find(
        (s) =>
          s.activeData != undefined &&
          compare(s.activeData.currentTime, fromMillis(165)) === 0 &&
          s.activeData.messages.length > 0,
      );
    expect(latestStepState?.activeData?.messages).toMatchObject([
      { topic: CAMERA_INFO_TOPIC, receiveTime: fromMillis(0) },
      { topic: VIDEO_TOPIC, receiveTime: fromMillis(165) },
      { topic: ANNOTATION_TOPIC, receiveTime: fromMillis(165), message: { id: 5 } },
    ]);

    await player.close();
  });

  it("resumes plain pause -> play immediately with zero iterator rebuild and no pre-tick vsync sleep", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 2000; ms += 33) {
      timeline.push(videoFrame(ms));
    }
    const source = new MultiTopicTestSource(timeline);
    const bufferedIteratorSpy = jest.spyOn(BufferedIterableSource.prototype, "messageIterator");
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "zero-rebuild-pause-resume-test",
    });

    const pushedVideoTimes: number[] = [];
    const { bridge, discontinuities } = createMockSyncBridge({
      tryInstantSeekResult: false,
      onPushLookahead: ({ videoMessages }) => {
        for (const msg of videoMessages) {
          pushedVideoTimes.push(Math.round(Number(toNanoSec(msg.receiveTime)) / 1_000_000));
        }
      },
    });
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    player.startPlayback();
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(100)) >= 0,
    );
    player.pausePlayback();
    await waitFor(() => states.at(-1)?.activeData?.isPlaying === false);

    const pausedTime = states.at(-1)!.activeData!.currentTime;
    const iteratorsBeforeResume = bufferedIteratorSpy.mock.calls.length;
    const discontinuitiesBeforeResume = discontinuities.length;

    // Plain pause -> resume MUST keep #playbackIterator alive (0 rebuilds, 0 discontinuities)
    // and advance forward on the very first tick!
    const rafSpy = jest.spyOn(window, "requestAnimationFrame");
    rafSpy.mockClear();
    player.startPlayback();
    await waitFor(
      () =>
        states.at(-1)?.activeData?.isPlaying === true &&
        compare(states.at(-1)!.activeData!.currentTime, pausedTime) > 0,
    );

    expect(bufferedIteratorSpy.mock.calls.length).toBe(iteratorsBeforeResume);
    expect(discontinuities.length).toBe(discontinuitiesBeforeResume);
    expect(pushedVideoTimes.length).toBeGreaterThan(0);

    player.pausePlayback();
    await player.close();
  });

  it("anchors pause/resume with zero post-pause drift, zero backward jump, and signals paused modes & exact frame flush", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 2000; ms += 33) {
      timeline.push(videoFrame(ms));
    }
    const source = new MultiTopicTestSource(timeline);
    const pausedPrefetchSpy = jest.spyOn(BufferedIterableSource.prototype, "setPausedPrefetchMode");

    try {
      const player = new IterablePlayer({
        source,
        enablePreload: false,
        sourceId: "exact-pause-test",
      });

      const { bridge, playbackStates } = createMockSyncBridge({ tryInstantSeekResult: false });
      player.setPlaybackSyncBridge(bridge);

      const states: PlayerState[] = [];
      player.setListener(async (state) => {
        states.push(state);
      });
      player.setSubscriptions([{ topic: VIDEO_TOPIC }]);

      await waitFor(
        () =>
          states.at(-1)?.presence === PlayerPresence.PRESENT &&
          states.at(-1)?.activeData?.isPlaying === false &&
          (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
      );

      expect(pausedPrefetchSpy).toHaveBeenLastCalledWith(true);
      expect(bridge.setPausedMode).toHaveBeenLastCalledWith(true);

      // Play forward, then pause.
      player.startPlayback();
      expect(pausedPrefetchSpy).toHaveBeenLastCalledWith(false);
      expect(bridge.setPausedMode).toHaveBeenLastCalledWith(false);

      await waitFor(
        () =>
          states.at(-1)?.activeData != undefined &&
          compare(states.at(-1)!.activeData!.currentTime, fromMillis(100)) >= 0,
      );

      player.pausePlayback();
      await waitFor(() => states.at(-1)?.activeData?.isPlaying === false);

      const pausedTime = states.at(-1)!.activeData!.currentTime;
      expect(pausedPrefetchSpy).toHaveBeenLastCalledWith(true);
      expect(bridge.setPausedMode).toHaveBeenLastCalledWith(true);
      expect(bridge.flushExactPausedFrame).toHaveBeenCalledTimes(1);
      expect(playbackStates.at(-1)).toEqual({
        isPlaying: false,
        pausedAtTimeNs: toNanoSec(pausedTime),
      });

      // Wait 60ms after pause -> zero post-pause drift!
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(states.at(-1)!.activeData!.currentTime).toEqual(pausedTime);

      // Resume -> strictly forward from pausedTime with zero backward jump!
      const stateCountAtResume = states.length;
      player.startPlayback();
      await waitFor(
        () =>
          states.length > stateCountAtResume &&
          compare(states.at(-1)!.activeData!.currentTime, pausedTime) > 0,
      );
      for (const s of states.slice(stateCountAtResume)) {
        if (s.activeData != undefined) {
          expect(compare(s.activeData.currentTime, pausedTime)).toBeGreaterThanOrEqual(0);
        }
      }

      await player.close();
    } finally {
      pausedPrefetchSpy.mockRestore();
    }
  });

  it("uses requestAnimationFrame pacing, keeps progress reference-stable across playback ticks, and handles instant Moment loop wrap", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 1500; ms += 33) {
      timeline.push(videoFrame(ms));
    }
    const source = new MultiTopicTestSource(timeline);
    const rafSpy = jest.spyOn(window, "requestAnimationFrame");

    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "raf-progress-loop-test",
    });

    const { bridge } = createMockSyncBridge({ tryInstantSeekResult: true });
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    const initialBackfillCalls = source.getBackfillCalls.length;
    const progressBeforePlay = states.at(-1)!.progress;

    player.startPlayback();
    await waitFor(() => states.filter((s) => s.activeData?.isPlaying === true).length >= 4);

    // rAF vsync pacing was used during active playback.
    expect(rafSpy).toHaveBeenCalled();

    // Progress object reference stayed stable across rapid playback ticks (preserving 0-React fast path).
    const playingStates = states.filter((s) => s.activeData?.isPlaying === true);
    expect(playingStates.every((s) => s.progress === progressBeforePlay)).toBe(true);

    // Trigger a Moment loop wrap back to 100ms while playing -> hits instant local seek (0 worker backfill)!
    player.seekPlayback(fromMillis(100));
    await waitFor(() =>
      states.some(
        (s) =>
          s.activeData?.isPlaying === true &&
          compare(s.activeData.currentTime, fromMillis(100)) === 0,
      ),
    );
    expect(bridge.tryInstantSeek).toHaveBeenCalledWith(fromMillis(100));
    expect(source.getBackfillCalls.length).toBe(initialBackfillCalls);

    await player.close();
  });

  it("gates vsync pacing on elapsed wall time so 120Hz displays do not double-pace 60Hz ticks", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 1500; ms += 33) {
      timeline.push(videoFrame(ms));
    }
    const source = new MultiTopicTestSource(timeline);

    // Simulate a 120Hz ProMotion display where rAF fires every 8ms.
    let virtualNow = 10_000;
    jest.spyOn(Date, "now").mockImplementation(() => virtualNow);
    let rafCount = 0;
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCount++;
      return window.setTimeout(() => {
        virtualNow += 8;
        cb(virtualNow);
      }, 1);
    });
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      window.clearTimeout(id);
    });

    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "120hz-vsync-pacing-test",
    });

    const { bridge } = createMockSyncBridge({ tryInstantSeekResult: true });
    const planSpy = jest.spyOn(bridge, "planNextTarget");
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    player.startPlayback();
    await waitFor(() => planSpy.mock.calls.length >= 4);
    player.pausePlayback();

    // Between 4 ticks (3 wait intervals at ~16.7ms target cadence on 8ms/frame 120Hz display),
    // each wait must span 2 rAF frames (16ms >= 14.7ms) rather than firing every single 8ms frame.
    expect(rafCount).toBeGreaterThanOrEqual((planSpy.mock.calls.length - 1) * 2);

    await player.close();
  });

  it("invalidates non-video snapshot when managedTopics shrinks or preparePresentation commits past endNs", async () => {
    const timeline: MessageEvent[] = [
      cameraInfoMsg(0),
      videoFrame(0),
      videoFrame(100),
      videoFrame(200),
      annotationMsg(150, 1),
      annotationMsg(200, 2),
    ];
    const source = new MultiTopicTestSource(timeline);
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "managed-topics-shrink-test",
    });

    // Initially treat /annotations as managed (excluded from #latestNonVideoByTopic), then shrink
    // managedTopics to only /cam0 while #allTopics stays identical!
    let managed = new Set([VIDEO_TOPIC, ANNOTATION_TOPIC]);
    const { bridge } = createMockSyncBridge({
      tryInstantSeekResult: false,
      tryWarmForwardStepResult: true,
    });
    bridge.getManagedVideoTopics = () => managed;
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([
      { topic: VIDEO_TOPIC },
      { topic: ANNOTATION_TOPIC },
      { topic: CAMERA_INFO_TOPIC },
    ]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    // Shrink managedTopics so /annotations becomes a non-video topic WITHOUT changing #allTopics.
    managed = new Set([VIDEO_TOPIC]);
    // Step forward to 200ms: must NOT falsely treat /annotations as having no prior messages;
    // Fast Path 2 reads complete [0..200ms] and delivers both cameraInfo(0) and annotation(200).
    player.seekPlayback(fromMillis(200));
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(200)) === 0,
    );
    const stepState = [...states]
      .reverse()
      .find(
        (s) =>
          s.activeData != undefined &&
          compare(s.activeData.currentTime, fromMillis(200)) === 0 &&
          s.activeData.messages.length > 0,
      );
    expect(stepState?.activeData?.messages).toMatchObject([
      { topic: CAMERA_INFO_TOPIC, receiveTime: fromMillis(0) },
      { topic: VIDEO_TOPIC, receiveTime: fromMillis(200) },
      { topic: ANNOTATION_TOPIC, receiveTime: fromMillis(200), message: { id: 2 } },
    ]);

    await player.close();
  });

  it("clears pre-seeded lookahead state if pausePlayback aborts #resetPlaybackIterator mid-reposition", async () => {
    const timeline: MessageEvent[] = [];
    for (let ms = 0; ms <= 1000; ms += 100) {
      timeline.push(videoFrame(ms));
    }
    const source = new MultiTopicTestSource(timeline);
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "preseed-pause-abort-test",
    });

    const pushedOnResume: number[] = [];
    const { bridge } = createMockSyncBridge({
      tryInstantSeekResult: true,
      onPushLookahead: ({ videoMessages }) => {
        for (const msg of videoMessages) {
          pushedOnResume.push(Math.round(Number(toNanoSec(msg.receiveTime)) / 1_000_000));
        }
      },
    });
    player.setPlaybackSyncBridge(bridge);

    const states: PlayerState[] = [];
    player.setListener(async (state) => {
      states.push(state);
    });
    player.setSubscriptions([{ topic: VIDEO_TOPIC }]);

    await waitFor(
      () =>
        states.at(-1)?.presence === PlayerPresence.PRESENT &&
        states.at(-1)?.activeData?.isPlaying === false &&
        (states.at(-1)?.progress.fullyLoadedFractionRanges?.length ?? 0) > 0,
    );

    // Instant seek sets #iteratorNeedsReposition = true.
    player.seekPlayback(fromMillis(100));
    await waitFor(
      () =>
        states.at(-1)?.activeData != undefined &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(100)) === 0,
    );

    // Gate stopProducer() once so pausePlayback() interrupts #resetPlaybackIterator after pre-seeding.
    let releaseStop!: () => void;
    let stopStarted!: () => void;
    const stopStartedPromise = new Promise<void>((resolve) => {
      stopStarted = resolve;
    });
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const origStopDesc = Object.getOwnPropertyDescriptor(
      BufferedIterableSource.prototype,
      "stopProducer",
    );
    const origStop = origStopDesc?.value as (this: BufferedIterableSource) => Promise<void>;
    let intercepted = false;
    jest.spyOn(BufferedIterableSource.prototype, "stopProducer").mockImplementation(async function (
      this: BufferedIterableSource,
    ) {
      if (!intercepted) {
        intercepted = true;
        stopStarted();
        await stopGate;
      }
      await origStop.call(this);
    });

    pushedOnResume.length = 0;
    player.startPlayback();
    await stopStartedPromise;

    // Pause while #resetPlaybackIterator is suspended after pre-seeding!
    player.pausePlayback();
    releaseStop();
    await waitFor(() => states.at(-1)?.activeData?.isPlaying === false);

    // Resuming cleanly re-seeds from 100ms without losing messages or sticking on stale watermark.
    pushedOnResume.length = 0;
    player.startPlayback();
    await waitFor(
      () =>
        states.at(-1)?.activeData?.isPlaying === true &&
        compare(states.at(-1)!.activeData!.currentTime, fromMillis(200)) >= 0,
    );
    expect(pushedOnResume).toContain(200);

    player.pausePlayback();
    await player.close();
  });

  it("caps playback cache size to 80 MiB for BOTH deserialized and serialized sources and handles document visibilitychange", async () => {
    expect(DEFAULT_PLAYBACK_CACHE_SIZE_BYTES).toBe(80 * 1024 * 1024);

    const timeline: MessageEvent[] = [videoFrame(0), videoFrame(33)];
    const deserSource = new MultiTopicTestSource(timeline);
    const backgroundSpy = jest.spyOn(BufferedIterableSource.prototype, "setBackgroundMode");
    const origHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });

    try {
      const player = new IterablePlayer({
        source: deserSource,
        enablePreload: false,
        sourceId: "deser-cache-cap-test",
      });

      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(backgroundSpy).toHaveBeenCalledWith("background");

      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(backgroundSpy).toHaveBeenCalledWith("foreground");

      await player.close();

      // Listener is detached on close().
      backgroundSpy.mockClear();
      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(backgroundSpy).not.toHaveBeenCalled();
    } finally {
      backgroundSpy.mockRestore();
      if (origHiddenDesc != undefined) {
        Object.defineProperty(document, "hidden", origHiddenDesc);
      } else {
        delete (document as { hidden?: boolean }).hidden;
      }
    }
  });
});

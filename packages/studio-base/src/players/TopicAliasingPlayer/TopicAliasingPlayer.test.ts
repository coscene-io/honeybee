// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import FakePlayer from "@foxglove/studio-base/components/MessagePipeline/FakePlayer";
import {
  MessageEvent,
  PlayerProblem,
  PlayerState,
  Topic,
} from "@foxglove/studio-base/players/types";

import { TopicAliasFunctions } from "./StateProcessorFactory";
import { TopicAliasingPlayer } from "./TopicAliasingPlayer";
import { mockMessage, mockPlayerState } from "./mocks";

describe("TopicAliasingPlayer", () => {
  it("maps subscriptions", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "anh",
        aliasFunction: () => [{ sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});
    player.setSubscriptions([{ topic: "/renamed_topic_1" }, { topic: "/topic_2" }]);

    // Until topics are set we can't run alias functions so "setSubscriptions" passes the original
    // topics through.
    expect(fakePlayer.subscriptions).toEqual([
      { topic: "/renamed_topic_1" },
      { topic: "/topic_2" },
    ]);

    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    // After the state emit we have a set of topics and have re-calculated the aliases
    expect(fakePlayer.subscriptions).toEqual([
      { topic: "/original_topic_1" },
      { topic: "/topic_2" },
    ]);
  });

  it("preserves sliced subscriptions", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "anh",
        aliasFunction: () => [{ sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});
    player.setSubscriptions([
      { topic: "/renamed_topic_1", fields: ["a", "b"] },
      { topic: "/topic_2", fields: ["c", "d"] },
    ]);
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );
    expect(fakePlayer.subscriptions).toEqual([
      { topic: "/original_topic_1", fields: ["a", "b"] },
      { topic: "/topic_2", fields: ["c", "d"] },
    ]);
  });

  it("maps message range subscriptions and returned messages", async () => {
    const fakePlayer = new FakePlayer();
    const originalMessage = mockMessage("message", { topic: "/original_topic_1" });
    let rangeDone: Promise<void> | undefined;
    const unsubscribe = jest.fn();
    (fakePlayer as any).subscribeMessageRange = jest.fn(({ onNewRangeIterator }: any) => {
      rangeDone = onNewRangeIterator(
        (async function* () {
          yield [originalMessage];
        })(),
      );
      return unsubscribe;
    });
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "anh",
        aliasFunction: () => [{ sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    const receivedBatches: unknown[] = [];
    const rangeUnsubscribe = player.subscribeMessageRange({
      topic: "/renamed_topic_1",
      payload: { fields: ["header", "value"] },
      receiveLiveData: true,
      skipUserScripts: true,
      onNewRangeIterator: async (iterator) => {
        for await (const batch of iterator) {
          receivedBatches.push(batch);
        }
      },
    });
    await rangeDone;

    const forwardedArgs = (fakePlayer as any).subscribeMessageRange.mock.calls[0]?.[0];
    expect(forwardedArgs).toEqual({
      topic: "/original_topic_1",
      payload: { fields: ["header", "value"] },
      receiveLiveData: true,
      skipUserScripts: true,
      onNewRangeIterator: expect.any(Function),
    });
    expect(forwardedArgs).not.toHaveProperty("timeRange");
    expect(receivedBatches).toEqual([[{ ...originalMessage, topic: "/renamed_topic_1" }]]);

    rangeUnsubscribe?.();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("maps messages", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "any",
        aliasFunction: () => [{ sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    const listener = jest.fn();
    player.setListener(listener);
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        messages: [
          mockMessage("message", { topic: "/original_topic_1" }),
          mockMessage("message", { topic: "/topic_2" }),
        ],
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        activeData: expect.objectContaining({
          messages: [
            mockMessage("message", { topic: "/original_topic_1" }),
            mockMessage("message", { topic: "/renamed_topic_1" }),
            mockMessage("message", { topic: "/topic_2" }),
          ],
          topics: [
            { name: "/original_topic_1", schemaName: "any.schema" },
            {
              name: "/renamed_topic_1",
              aliasedFromName: "/original_topic_1",
              schemaName: "any.schema",
            },
          ],
        }),
      }),
    );
  });

  it("marks disallowed mappings as player problems", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "ext1",
        aliasFunction: () => [
          { sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" },
          { sourceTopicName: "/original_topic_2", name: "/original_topic_1" },
        ],
      },
      {
        extensionId: "ext2",
        aliasFunction: () => [{ sourceTopicName: "/original_topic_2", name: "/renamed_topic_1" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    let problems: undefined | PlayerProblem[] = [];
    const listener = async (state: PlayerState) => {
      problems = state.problems;
    };
    player.setListener(listener);
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        messages: [mockMessage("message", { topic: "/original_topic_1" })],
        topics: [
          { name: "/original_topic_1", schemaName: "schema1" },
          { name: "/original_topic_2", schemaName: "schema2" },
        ],
      }),
    );

    expect(problems).toEqual([
      {
        message: "Disallowed topic alias",
        tip: "Extension ext1 aliased topic /original_topic_1 is already present in the data source.",
        severity: "error",
      },
      {
        message: "Disallowed topic alias",
        tip: "Extension ext2 requested duplicate alias from topic /original_topic_2 to topic /renamed_topic_1.",
        severity: "error",
      },
    ]);
  });

  it("maps blocks", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "any",
        aliasFunction: () => [{ sourceTopicName: "/topic_1", name: "/renamed_topic_1" }],
      },
    ];

    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    const listener = jest.fn();
    player.setListener(listener);

    const topics: Topic[] = [
      { name: "/topic_1", schemaName: "whatever" },
      { name: "/topic_2", schemaName: "whatever" },
    ];

    const state = mockPlayerState(
      {
        progress: {
          fullyLoadedFractionRanges: [],
          messageCache: {
            startTime: { sec: 0, nsec: 1 },
            blocks: [
              {
                messagesByTopic: {
                  "/topic_1": [mockMessage("message", { topic: "/topic_1" })],
                  "/topic_2": [mockMessage("message", { topic: "/topic_2" })],
                },
                sizeInBytes: 0,
              },
            ],
          },
        },
      },
      { topics },
    );
    await fakePlayer.emit(state);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        progress: {
          fullyLoadedFractionRanges: [],
          messageCache: {
            startTime: { sec: 0, nsec: 1 },
            blocks: [
              {
                messagesByTopic: {
                  "/topic_1": [expect.objectContaining({ topic: "/topic_1" })],
                  "/renamed_topic_1": [expect.objectContaining({ topic: "/renamed_topic_1" })],
                  "/topic_2": [expect.objectContaining({ topic: "/topic_2" })],
                },
                sizeInBytes: 0,
              },
            ],
          },
        },
      }),
    );
  });

  it("provides global variables on startup", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "any",
        aliasFunction: (args) => [
          { sourceTopicName: "/original_topic_1", name: args.globalVariables["foo"] as string },
        ],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setGlobalVariables({
      foo: "/bar",
    });
    const listener = jest.fn();
    player.setListener(listener);
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        activeData: expect.objectContaining({
          topics: [
            { name: "/original_topic_1", schemaName: "any.schema" },
            {
              name: "/bar",
              aliasedFromName: "/original_topic_1",
              schemaName: "any.schema",
            },
          ],
        }),
      }),
    );
  });

  it("updates when global variables change", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "any",
        aliasFunction: (args) => {
          if (!("foo" in args.globalVariables)) {
            return [];
          }

          return [
            { sourceTopicName: "/original_topic_1", name: args.globalVariables["foo"] as string },
          ];
        },
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    const listener = jest.fn();
    player.setListener(listener);
    await fakePlayer.emit(
      mockPlayerState(undefined, {
        isPlaying: false,
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        activeData: expect.objectContaining({
          topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
        }),
      }),
    );

    listener.mockClear();

    // Setting should re-process the alias functions
    player.setGlobalVariables({
      foo: "/bar",
    });

    await Promise.resolve();

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        activeData: expect.objectContaining({
          topics: [
            { name: "/original_topic_1", schemaName: "any.schema" },
            {
              name: "/bar",
              aliasedFromName: "/original_topic_1",
              schemaName: "any.schema",
            },
          ],
        }),
      }),
    );
  });

  it("updates subscriptions when global variable changes update aliases", async () => {
    const fakePlayer = new FakePlayer();
    const mappers: TopicAliasFunctions = [
      {
        extensionId: "some-id",
        aliasFunction: (opt) => {
          // This function skips returning aliases until doMap is set
          if (opt.globalVariables["doMap"] !== true) {
            return [];
          }

          return [{ sourceTopicName: "/original_topic_1", name: "/renamed_topic_1" }];
        },
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});
    player.setSubscriptions([{ topic: "/renamed_topic_1" }, { topic: "/topic_2" }]);

    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/original_topic_1", schemaName: "any.schema" }],
      }),
    );

    // After an emit the set of subscriptions is updated since we have a list of topics
    expect(fakePlayer.subscriptions).toEqual([
      { topic: "/renamed_topic_1" },
      { topic: "/topic_2" },
    ]);

    // update the global variables to create an alias
    player.setGlobalVariables({ doMap: true });

    // The set of subscriptions should be updated to remove the aliased-out subscription and
    // include the original topic subscription
    expect(fakePlayer.subscriptions).toEqual([
      { topic: "/original_topic_1" },
      { topic: "/topic_2" },
    ]);
  });

  it("expands video lookahead and backfill messages 1-to-many through setPlaybackSyncBridge without advancing the player-owned epoch", async () => {
    const fakePlayer = new FakePlayer();
    let attachedBridge: Parameters<NonNullable<TopicAliasingPlayer["setPlaybackSyncBridge"]>>[0];
    Object.assign(fakePlayer, {
      setPlaybackSyncBridge: jest.fn(
        (bridge: Parameters<NonNullable<TopicAliasingPlayer["setPlaybackSyncBridge"]>>[0]) => {
          attachedBridge = bridge;
          return bridge != undefined;
        },
      ),
    });

    const mappers: TopicAliasFunctions = [
      {
        extensionId: "alias-ext",
        aliasFunction: (opt) =>
          opt.globalVariables["enableSecondAlias"] === true
            ? [
                { sourceTopicName: "/cam_raw", name: "/cam_a" },
                { sourceTopicName: "/cam_raw", name: "/cam_b" },
              ]
            : [{ sourceTopicName: "/cam_raw", name: "/cam_a" }],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});

    const receivedLookahead: string[][] = [];
    const receivedBackfill: string[][] = [];
    const receivedStep: string[][] = [];
    const discontinuities: string[] = [];
    const attached = player.setPlaybackSyncBridge({
      isActive: () => true,
      getManagedVideoTopics: () => new Set(["/cam_a", "/cam_b"]),
      getEpoch: () => 42,
      tryWarmForwardStep: (_time, msgs) => {
        receivedStep.push(msgs.map((m) => m.topic));
        return true;
      },
      getLookaheadConfig: () => ({
        maxSlots: 3,
        maxWallAheadMs: 250,
        maxInflightChunks: 16,
        maxLookaheadMsgs: 1000,
        maxLookaheadBytes: 1024 * 1024,
        targetCommitIntervalMs: 16.7,
        effectiveSpeed: 1,
      }),
      onDiscontinuity: (reason) => {
        discontinuities.push(reason);
        return discontinuities.length;
      },
      onSeekBackfill: (_epoch, _target, msgs) => {
        receivedBackfill.push(msgs.map((m) => m.topic));
      },
      onSpeedChange: () => ({ needsRewind: false }),
      onPlaybackStateChange: () => {},
      planNextTarget: ({ fromTimeNs, untilTimeNs, elapsedWallMs, targetSpeed }) => {
        const next = fromTimeNs + BigInt(Math.round(elapsedWallMs * targetSpeed * 1e6));
        return next <= untilTimeNs ? next : untilTimeNs;
      },
      pushLookaheadMessages: (args) => {
        receivedLookahead.push(args.videoMessages.map((m) => m.topic));
      },
      preparePresentation: async (args) => ({
        action: "commit",
        commitId: 1,
        targetTimeNs: args.proposedTargetTimeNs,
        effectiveSpeed: args.targetSpeed,
      }),
    });
    expect(attached).toBe(true);

    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [{ name: "/cam_raw", schemaName: "foxglove.CompressedVideo" }],
      }),
    );

    expect(attachedBridge).toBeDefined();
    // Inverse mapping asks underlying IterablePlayer for /cam_raw.
    expect([...attachedBridge!.getManagedVideoTopics()]).toEqual(
      expect.arrayContaining(["/cam_raw"]),
    );

    // Aliasing an unsubscribed topic must not invalidate the epoch owned by the player.
    player.setGlobalVariables({ enableSecondAlias: true });
    expect(discontinuities).toEqual([]);

    const sampleEvent = {
      topic: "/cam_raw",
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec: 1, nsec: 0 },
      sizeInBytes: 16,
      message: {
        timestamp: { sec: 1, nsec: 0 },
        frame_id: "cam",
        format: "h264",
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      },
    };
    attachedBridge!.pushLookaheadMessages({
      epoch: 1,
      videoMessages: [sampleEvent],
      sourceWatermarkNs: 1_000_000_000n,
      sourceExhausted: false,
    });
    attachedBridge!.onSeekBackfill(1, 1_000_000_000n, [sampleEvent]);

    expect(receivedLookahead).toEqual([["/cam_raw", "/cam_a", "/cam_b"]]);
    expect(receivedBackfill).toEqual([["/cam_raw", "/cam_a", "/cam_b"]]);
    expect(attachedBridge!.getEpoch?.()).toBe(42);
    expect(attachedBridge!.tryWarmForwardStep?.(sampleEvent.receiveTime, [sampleEvent])).toBe(true);
    expect(receivedStep).toEqual(receivedBackfill);
  });

  it("returns false from setPlaybackSyncBridge when underlying live player does not implement it (Bug 1)", () => {
    const livePlayer = new FakePlayer();
    const player = new TopicAliasingPlayer(livePlayer);
    const attached = player.setPlaybackSyncBridge({
      isActive: () => true,
      getManagedVideoTopics: () => new Set(["/cam0"]),
      getLookaheadConfig: () => ({
        maxSlots: 3,
        maxWallAheadMs: 250,
        maxInflightChunks: 16,
        maxLookaheadMsgs: 1000,
        maxLookaheadBytes: 1024 * 1024,
        targetCommitIntervalMs: 16.7,
        effectiveSpeed: 1,
      }),
      onDiscontinuity: () => 1,
      onSeekBackfill: () => {},
      onSpeedChange: () => ({ needsRewind: false }),
      onPlaybackStateChange: () => {},
      planNextTarget: ({ untilTimeNs }) => untilTimeNs,
      pushLookaheadMessages: () => {},
      preparePresentation: async (args) => ({
        action: "commit",
        commitId: 1,
        targetTimeNs: args.proposedTargetTimeNs,
        effectiveSpeed: args.targetSpeed,
      }),
    });
    expect(attached).toBe(false);
  });

  it("forwards setMultiTopicRangeReader across unaliased, 1-to-1, and 1-to-many aliases preserving receiveTime order", async () => {
    const fakePlayer = new FakePlayer();
    let attachedBridge: Parameters<NonNullable<TopicAliasingPlayer["setPlaybackSyncBridge"]>>[0];
    Object.assign(fakePlayer, {
      setPlaybackSyncBridge: jest.fn(
        (bridge: Parameters<NonNullable<TopicAliasingPlayer["setPlaybackSyncBridge"]>>[0]) => {
          attachedBridge = bridge;
          return bridge != undefined;
        },
      ),
    });

    const mappers: TopicAliasFunctions = [
      {
        extensionId: "alias-ext",
        aliasFunction: () => [
          { sourceTopicName: "/cam_raw", name: "/cam_a" },
          { sourceTopicName: "/cam_raw", name: "/cam_b" },
          { sourceTopicName: "/cam_solo_raw", name: "/cam_solo" },
        ],
      },
    ];
    const player = new TopicAliasingPlayer(fakePlayer);
    player.setAliasFunctions(mappers);
    player.setListener(async () => {});

    type RangeReader = Parameters<
      NonNullable<
        NonNullable<
          Parameters<NonNullable<TopicAliasingPlayer["setPlaybackSyncBridge"]>>[0]
        >["setMultiTopicRangeReader"]
      >
    >[0];
    let registeredReader: RangeReader;
    const attached = player.setPlaybackSyncBridge({
      isActive: () => true,
      getManagedVideoTopics: () => new Set(["/cam_a", "/cam_b", "/cam_solo", "/unaliased"]),
      getLookaheadConfig: () => ({
        maxSlots: 3,
        maxWallAheadMs: 250,
        maxInflightChunks: 16,
        maxLookaheadMsgs: 1000,
        maxLookaheadBytes: 1024 * 1024,
        targetCommitIntervalMs: 16.7,
        effectiveSpeed: 1,
      }),
      setMultiTopicRangeReader: (reader) => {
        registeredReader = reader;
      },
      onDiscontinuity: () => 1,
      onSeekBackfill: () => {},
      onSpeedChange: () => ({ needsRewind: false }),
      onPlaybackStateChange: () => {},
      planNextTarget: ({ untilTimeNs }) => untilTimeNs,
      pushLookaheadMessages: () => {},
      preparePresentation: async (args) => ({
        action: "commit",
        commitId: 1,
        targetTimeNs: args.proposedTargetTimeNs,
        effectiveSpeed: args.targetSpeed,
      }),
    });
    expect(attached).toBe(true);
    expect(attachedBridge).toBeDefined();

    await fakePlayer.emit(
      mockPlayerState(undefined, {
        topics: [
          { name: "/cam_raw", schemaName: "foxglove.CompressedVideo" },
          { name: "/cam_solo_raw", schemaName: "foxglove.CompressedVideo" },
          { name: "/unaliased", schemaName: "foxglove.CompressedVideo" },
        ],
      }),
    );

    const requestedByUnderlying: string[][] = [];
    const rawMsg1: MessageEvent = {
      topic: "/cam_raw",
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec: 1, nsec: 0 },
      sizeInBytes: 16,
      message: { id: 1 },
    };
    const soloMsg: MessageEvent = {
      topic: "/cam_solo_raw",
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec: 1, nsec: 50_000_000 },
      sizeInBytes: 16,
      message: { id: 2 },
    };
    const unaliasedMsg: MessageEvent = {
      topic: "/unaliased",
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec: 1, nsec: 100_000_000 },
      sizeInBytes: 16,
      message: { id: 3 },
    };
    const rawMsg2: MessageEvent = {
      topic: "/cam_raw",
      schemaName: "foxglove.CompressedVideo",
      receiveTime: { sec: 1, nsec: 200_000_000 },
      sizeInBytes: 16,
      message: { id: 4 },
    };

    attachedBridge!.setMultiTopicRangeReader?.(async (args) => {
      requestedByUnderlying.push([...args.topics]);
      return [rawMsg1, soloMsg, unaliasedMsg, rawMsg2].filter((m) => args.topics.includes(m.topic));
    });
    expect(registeredReader).toBeDefined();

    const abortController = new AbortController();
    // 1. Combined 1-to-many (/cam_a + /cam_b -> /cam_raw), 1-to-1 (/cam_solo -> /cam_solo_raw), and unaliased (/unaliased)
    const combined = await registeredReader!({
      topics: ["/cam_a", "/cam_b", "/cam_solo", "/unaliased"],
      start: { sec: 1, nsec: 0 },
      end: { sec: 2, nsec: 0 },
      abortSignal: abortController.signal,
    });
    expect(requestedByUnderlying[0]).toEqual(["/cam_raw", "/cam_solo_raw", "/unaliased"]);
    expect(combined?.map((m) => [m.topic, m.receiveTime.nsec])).toEqual([
      ["/cam_a", 0],
      ["/cam_b", 0],
      ["/cam_solo", 50_000_000],
      ["/unaliased", 100_000_000],
      ["/cam_a", 200_000_000],
      ["/cam_b", 200_000_000],
    ]);
    // Unaliased messages are passed through without extra cloning.
    expect(combined?.[3]).toBe(unaliasedMsg);

    // 2. Requesting only 1-to-1 alias does not emit unrequested sibling aliases.
    const singleAlias = await registeredReader!({
      topics: ["/cam_a"],
      start: { sec: 1, nsec: 0 },
      end: { sec: 2, nsec: 0 },
      abortSignal: abortController.signal,
    });
    expect(requestedByUnderlying[1]).toEqual(["/cam_raw"]);
    expect(singleAlias?.map((m) => m.topic)).toEqual(["/cam_a", "/cam_a"]);

    // 3. Detach clears the reader cleanly.
    attachedBridge!.setMultiTopicRangeReader?.(undefined);
    expect(registeredReader).toBeUndefined();
  });
});

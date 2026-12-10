/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as IDB from "idb";
import * as _ from "lodash-es";
import race from "race-as-promised";

import { signal } from "@foxglove/den/async";
import { compare, fromSec } from "@foxglove/rostime";
import {
  CacheSessionMetadata,
  clearIndexedDbMessageStoreDatabase,
  PLAYBACK_MESSAGE_CACHE_DB_NAME,
} from "@foxglove/studio-base/persistence/IndexedDbMessageStore";
import {
  MessageEvent,
  PlayerCapabilities,
  PlayerPresence,
  PlayerState,
} from "@foxglove/studio-base/players/types";
import { SyncPresentationCoordinator } from "@foxglove/studio-base/services/videoSync";
import { mockTopicSelection } from "@foxglove/studio-base/test/mocks/mockTopicSelection";

import {
  GetBackfillMessagesArgs,
  IDeserializedIterableSource,
  Initalization,
  IteratorResult,
  MessageIteratorArgs,
} from "./IIterableSource";
import { IterablePlayer } from "./IterablePlayer";

async function getPlaybackSpillSessions(): Promise<CacheSessionMetadata[]> {
  const db = await IDB.openDB(PLAYBACK_MESSAGE_CACHE_DB_NAME);
  try {
    const tx = db.transaction("sessions", "readonly");
    const sessions = (await tx.objectStore("sessions").getAll()) as CacheSessionMetadata[];
    await tx.done;
    return sessions.filter((session) => session.kind === "playback-spill");
  } finally {
    db.close();
  }
}

class TestSource implements IDeserializedIterableSource {
  public readonly sourceType = "deserialized";
  public async initialize(): Promise<Initalization> {
    return {
      start: { sec: 0, nsec: 0 },
      end: { sec: 1, nsec: 0 },
      topics: [],
      topicStats: new Map(),
      profile: undefined,
      problems: [],
      datatypes: new Map(),
      publishersByTopic: new Map(),
    };
  }

  public async *messageIterator(
    _args: MessageIteratorArgs,
  ): AsyncIterableIterator<Readonly<IteratorResult>> {}

  public async getBackfillMessages(_args: GetBackfillMessagesArgs): Promise<MessageEvent[]> {
    return [];
  }
}

type PlayerStateWithoutPlayerId = Omit<PlayerState, "playerId">;

// Testing class used to keep track of expected number of state transitions
class PlayerStateStore {
  public done: Promise<PlayerStateWithoutPlayerId[]>;

  #playerStates: PlayerStateWithoutPlayerId[] = [];
  #expected: number;
  #resolve: (arg0: PlayerStateWithoutPlayerId[]) => void = () => {
    // no-op
  };

  /**
   * @param expected - number of state transitions to be listened to before done is resolved
   */
  public constructor(expected: number) {
    this.#expected = expected;
    this.done = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  // when add is hooked up to the listener each state will be added to the playerStates array
  // when the playerState length reaches the expected number of transitions it will resolve the promise
  // if it exceeds it will throw an error and break the test
  public async add(state: PlayerState): Promise<void> {
    const { playerId: _playerId, ...rest } = state;
    this.#playerStates.push(rest);
    if (this.#playerStates.length === this.#expected) {
      this.#resolve(this.#playerStates);
      return;
    }
    if (this.#playerStates.length > this.#expected) {
      const error = new Error(
        `Expected exactly ${this.#expected} state transitions, received ${
          this.#playerStates.length
        }`,
      );
      this.done = Promise.reject(error);
      throw error;
    }
  }

  /**
   * reset allows for reinitializing without needing to create and hook up a new instance
   * @param expected - number of state transitions to be listened to before done is resolved
   */
  public reset(expected: number): void {
    this.#expected = expected;
    this.#playerStates = [];
    this.done = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 1_000;
  while (performance.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

describe("IterablePlayer", () => {
  let mockDateNow: jest.SpyInstance<number, []>;
  beforeEach(() => {
    mockDateNow = jest.spyOn(Date, "now").mockReturnValue(0);
  });
  afterEach(async () => {
    mockDateNow.mockRestore();
  });

  it("calls listener with initial player states", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    const playerStates = await store.done;

    const baseState: PlayerStateWithoutPlayerId = {
      activeData: {
        currentTime: { sec: 0, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 1, nsec: 0 },
        datatypes: new Map(),
        isPlaying: false,
        repeatEnabled: false,
        lastSeekTime: 0,
        messages: [],
        totalBytesReceived: 0,
        speed: 1.0,
        topics: [],
        topicStats: new Map(),
        publishedTopics: new Map<string, Set<string>>(),
      },
      problems: [],
      capabilities: [PlayerCapabilities.setSpeed, PlayerCapabilities.playbackControl],
      profile: undefined,
      presence: PlayerPresence.INITIALIZING,
      progress: {},
      urlState: {
        sourceId: "test",
        parameters: undefined,
      },
      name: undefined,
    };

    expect(playerStates).toEqual([
      // before initialize
      { ...baseState, activeData: undefined },
      // start delay
      {
        ...baseState,
        presence: PlayerPresence.PRESENT,
      },
      // Opening snapshot and idle both stay at the recording start.
      { ...baseState, presence: PlayerPresence.PRESENT },
      {
        ...baseState,
        presence: PlayerPresence.PRESENT,
        progress: {
          fullyLoadedFractionRanges: [{ start: 0, end: 0 }],
          messageCache: undefined,
        },
      },
    ]);

    void player.close();
    await player.isClosed;
  });

  it("starts at the recording epoch and delivers the opening keyframe before its delta", async () => {
    const start = { sec: 1_785_286_491, nsec: 167_074_979 };
    const key = {
      topic: "/cam",
      schemaName: "foxglove.CompressedVideo",
      sizeInBytes: 5,
      receiveTime: { sec: start.sec, nsec: 211_000_000 },
      message: { format: "h264", data: new Uint8Array([0, 0, 0, 1, 0x65]) },
    };
    const delta = {
      ...key,
      receiveTime: { sec: start.sec, nsec: 245_000_000 },
      message: { format: "h264", data: new Uint8Array([0, 0, 0, 1, 0x41]) },
    };
    class CameraSource extends TestSource {
      public override async initialize() {
        return { ...(await super.initialize()), start, end: { sec: start.sec + 1, nsec: 0 } };
      }
      public override async *messageIterator(
        args: MessageIteratorArgs,
      ): AsyncIterableIterator<IteratorResult> {
        for (const msgEvent of [key, delta]) {
          if (compare(msgEvent.receiveTime, args.start ?? start) >= 0) {
            yield { type: "message-event", msgEvent };
          }
        }
      }
    }
    const source = new CameraSource();
    const snapshot = jest.spyOn(source, "getBackfillMessages");
    const player = new IterablePlayer({ source, sourceId: "camera", enablePreload: false });
    const received: MessageEvent[] = [];
    let ready = false;
    player.setSubscriptions([{ topic: "/cam" }]);
    player.setListener(async (state) => {
      const data = state.activeData;
      if (data) {
        received.push(...data.messages);
        ready ||=
          state.progress.fullyLoadedFractionRanges != undefined &&
          compare(data.currentTime, start) === 0;
      }
    });
    try {
      await waitFor(() => ready);
      expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ time: start }));
      expect(received).toEqual([]);
      player.startPlayback();
      await waitFor(() => received.length >= 2);
      expect(received).toMatchObject([
        { receiveTime: key.receiveTime, message: key.message },
        { receiveTime: delta.receiveTime, message: delta.message },
      ]);
    } finally {
      await player.close();
    }
  });

  it("returns one close promise that waits for source termination", async () => {
    const terminateStarted = signal();
    const releaseTerminate = signal();
    class BlockingTerminateSource extends TestSource {
      public terminate = jest.fn(async () => {
        terminateStarted.resolve();
        await releaseTerminate;
      });
    }

    const source = new BlockingTerminateSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    const firstClose = player.close();
    const secondClose = player.close();
    expect(secondClose).toBe(firstClose);
    await terminateStarted;

    let closeResolved = false;
    void firstClose.then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    releaseTerminate.resolve();
    await firstClose;
    expect(closeResolved).toBe(true);
    expect(source.terminate).toHaveBeenCalledTimes(1);
    await expect(player.isClosed).resolves.toBeUndefined();
  });

  it("closes without waiting for a late initialization result", async () => {
    const initializeStarted = signal();
    let resolveInitialize: ((result: Initalization) => void) | undefined;
    class BlockingInitializeSource extends TestSource {
      public override initialize = jest.fn(async () => {
        initializeStarted.resolve();
        return await new Promise<Initalization>((resolve) => {
          resolveInitialize = resolve;
        });
      });
      public terminate = jest.fn(async () => {});
    }

    const source = new BlockingInitializeSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const listener = jest.fn(async () => {});
    player.setListener(listener);
    await initializeStarted;

    await expect(player.close()).resolves.toBeUndefined();
    expect(source.terminate).toHaveBeenCalledTimes(1);
    const callsAfterClose = listener.mock.calls.length;

    resolveInitialize?.(await TestSource.prototype.initialize.call(source));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(source.terminate).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(callsAfterClose);
  });

  it("rejects close after attempting teardown when source termination fails", async () => {
    const closeError = new Error("source termination failed");
    class FailingTerminateSource extends TestSource {
      public terminate = jest.fn(async () => {
        throw closeError;
      });
    }

    const source = new FailingTerminateSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });

    const closePromise = player.close();
    expect(player.close()).toBe(closePromise);
    await expect(closePromise).rejects.toBe(closeError);
    await expect(player.isClosed).rejects.toBe(closeError);
    expect(source.terminate).toHaveBeenCalledTimes(1);
  });

  it("creates an isolated playback spill session when enabled", async () => {
    await clearIndexedDbMessageStoreDatabase();
    const originalCrypto = globalThis.crypto;
    const cryptoWithFixedUuid = new Proxy(originalCrypto, {
      get(target, property) {
        if (property === "randomUUID") {
          return () => "00000000-0000-4000-8000-000000000000";
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: cryptoWithFixedUuid,
    });

    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      enablePlaybackSpillCache: true,
      sourceId: "test",
    });

    try {
      const store = new PlayerStateStore(4);
      player.setListener(async (state) => {
        await store.add(state);
      });
      await store.done;

      const sessions = await getPlaybackSpillSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ kind: "playback-spill", sourceId: "test" });
    } finally {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: originalCrypto,
      });
      void player.close();
      await player.isClosed;
      await clearIndexedDbMessageStoreDatabase();
    }
  });

  it("when seeking during a seek backfill, start another seek after the current one exits", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // Wait for initial setup
    await store.done;

    // Reset store to get state from the seeks
    store.reset(2);

    // replace the message iterator with our own implementation
    // This implementation performs a seekPlayback during backfill.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalMethod = source.getBackfillMessages;
    source.getBackfillMessages = async function () {
      // Set a new backfill method and initiate another seek
      source.getBackfillMessages = async function () {
        source.getBackfillMessages = originalMethod;
        return [
          {
            topic: "foo",
            receiveTime: { sec: 0, nsec: 1 },
            message: undefined,
            sizeInBytes: 4,
            schemaName: "foo",
          },
        ];
      };

      player.seekPlayback({ sec: 0, nsec: 1 });
      return [];
    };

    // starts a seek backfill
    player.seekPlayback({ sec: 0, nsec: 2 });

    const playerStates = await store.done;

    const baseState: PlayerStateWithoutPlayerId = {
      activeData: {
        acceptedSeek: { sequence: 2, started: expect.any(Number), target: { sec: 0, nsec: 1 } },
        currentTime: { sec: 0, nsec: 1 },
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 1, nsec: 0 },
        datatypes: new Map(),
        isPlaying: false,
        repeatEnabled: false,
        lastSeekTime: 0,
        messages: [],
        totalBytesReceived: 0,
        speed: 1.0,
        topics: [],
        topicStats: new Map(),
        publishedTopics: new Map<string, Set<string>>(),
      },
      problems: [],
      capabilities: [PlayerCapabilities.setSpeed, PlayerCapabilities.playbackControl],
      profile: undefined,
      presence: PlayerPresence.PRESENT,
      progress: {
        fullyLoadedFractionRanges: [{ start: 0, end: 1 }],
        messageCache: undefined,
      },
      urlState: {
        sourceId: "test",
        parameters: undefined,
      },
      name: undefined,
    };

    const withMessages: PlayerStateWithoutPlayerId = {
      ...baseState,
      activeData: {
        ...baseState.activeData!,
        currentTime: { sec: 0, nsec: 1 },
        messages: [
          {
            message: undefined,
            receiveTime: { sec: 0, nsec: 1 },
            sizeInBytes: 4,
            topic: "foo",
            schemaName: "foo",
          },
        ],
      },
      // The withMessages state is emitted during seek-backfill, before
      // resetPlaybackIterator runs. So progress still has the value from
      // the previous idle state (after initialization).
      progress: {
        fullyLoadedFractionRanges: [{ start: 0, end: 1 }],
        messageCache: undefined,
      },
    };

    // The first seek is interrupted by the second seek.
    // The state order:
    // 1. a state update completing the second seek
    // 2. a state update for moving to idle
    expect(playerStates).toEqual([withMessages, baseState]);

    void player.close();
    await player.isClosed;
  });

  it("sets buffering presence when backfill takes too long", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // Wait for initial setup
    await store.done;

    // Reset store to get state from the seeks
    store.reset(3);

    // replace the message iterator with our own implementation
    source.getBackfillMessages = async function () {
      mockDateNow = jest.spyOn(Date, "now").mockReturnValue(1);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      mockDateNow = jest.spyOn(Date, "now").mockReturnValue(2);
      return [];
    };

    // starts a seek backfill
    player.seekPlayback({ sec: 0, nsec: 1 });

    const playerStates = await store.done;

    // The seek-complete and buffering states are emitted during seek-backfill,
    // before resetPlaybackIterator runs. They retain the progress from the
    // previous idle state (after initialization).
    const seekCompleteState: PlayerStateWithoutPlayerId = {
      activeData: {
        acceptedSeek: { sequence: 1, started: expect.any(Number), target: { sec: 0, nsec: 1 } },
        currentTime: { sec: 0, nsec: 1 },
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 1, nsec: 0 },
        datatypes: new Map(),
        isPlaying: false,
        repeatEnabled: false,
        lastSeekTime: 2,
        messages: [],
        totalBytesReceived: 0,
        speed: 1.0,
        topics: [],
        topicStats: new Map(),
        publishedTopics: new Map<string, Set<string>>(),
      },
      problems: [],
      capabilities: [PlayerCapabilities.setSpeed, PlayerCapabilities.playbackControl],
      profile: undefined,
      presence: PlayerPresence.PRESENT,
      progress: {
        fullyLoadedFractionRanges: [{ start: 0, end: 1 }],
        messageCache: undefined,
      },
      urlState: {
        sourceId: "test",
        parameters: undefined,
      },
      name: undefined,
    };

    const bufferingState: PlayerStateWithoutPlayerId = {
      ...seekCompleteState,
      presence: PlayerPresence.BUFFERING,
      activeData: {
        ...seekCompleteState.activeData!,
        acceptedSeek: { ...seekCompleteState.activeData!.acceptedSeek!, backfillPending: true },
        lastSeekTime: 0,
      },
    };

    // The state order:
    // 1. buffering state (seekAckTimeout fires after 100ms)
    // 2. seek complete (backfill returns after 1000ms)
    // 3. idle (after resetPlaybackIterator)
    expect(playerStates).toEqual([bufferingState, seekCompleteState, seekCompleteState]);

    void player.close();
    await player.isClosed;
  });

  it("aborts pending playback iterator so seek can run while playback is buffering", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });

    let releaseIterator: (() => void) | undefined;
    const playbackAbortSignals: AbortSignal[] = [];
    const iteratorStarted = signal();

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs & { abortSignal?: AbortSignal },
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      if (args.abortSignal) {
        playbackAbortSignals.push(args.abortSignal);
      }
      iteratorStarted.resolve();
      await new Promise<void>((resolve) => {
        releaseIterator = resolve;
        args.abortSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      yield* [];
    };

    player.setSubscriptions([{ topic: "foo" }]);

    let initialized = false;
    let buffering = false;
    player.setListener(async (state) => {
      if (
        state.presence === PlayerPresence.PRESENT &&
        state.activeData?.isPlaying === false &&
        compare(state.activeData.currentTime, { sec: 0, nsec: 0 }) === 0
      ) {
        initialized = true;
      }
      if (state.presence === PlayerPresence.BUFFERING && state.activeData?.isPlaying === true) {
        buffering = true;
      }
    });

    try {
      await waitFor(() => initialized);
      await iteratorStarted;

      player.startPlayback();
      await waitFor(() => buffering);

      let seekBackfillCalled = false;
      source.getBackfillMessages = async () => {
        seekBackfillCalled = true;
        return [
          {
            topic: "foo",
            receiveTime: { sec: 0, nsec: 500000000 },
            message: undefined,
            sizeInBytes: 4,
            schemaName: "foo",
          },
        ];
      };

      player.seekPlayback({ sec: 0, nsec: 500000000 });

      await waitFor(() => seekBackfillCalled);
      expect(playbackAbortSignals[0]?.aborted).toBe(true);
    } finally {
      releaseIterator?.();
      void player.close();
      await player.isClosed;
    }
  });

  it("startPlayback emits when seek-backfill state is active", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // Wait for initial setup
    await store.done;

    const origMsgIterator = source.messageIterator.bind(source);
    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      source.messageIterator = origMsgIterator;

      yield {
        type: "message-event",
        msgEvent: {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 99000001 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      };
    };

    const backfillStarted = signal();

    let resolveBackfill: (value?: unknown) => void = () => {};
    const backfillPromise = new Promise((resolve) => {
      resolveBackfill = resolve;
    });
    // replace the message iterator with our own implementation
    // This implementation performs a seekPlayback during backfill.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalMethod = source.getBackfillMessages;
    source.getBackfillMessages = async function () {
      source.getBackfillMessages = originalMethod;
      backfillStarted.resolve();
      await backfillPromise;
      return [
        {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 1 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      ];
    };

    // Reset store to get state from the seeks
    store.reset(1);
    const getIsPlaying = (state: PlayerStateWithoutPlayerId) => state.activeData?.isPlaying;
    // starts a seek backfill does not emit unless it takes too long or it finishes
    player.seekPlayback({ sec: 1, nsec: 0 });
    await backfillStarted;
    // emits state
    let playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([false]);
    store.reset(1);
    player.startPlayback();

    playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([true]);
    // emits state when backfill is finished
    store.reset(1);
    resolveBackfill();

    playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([true]);

    void player.close();
    await player.isClosed;
  });

  it("pausePlayback emits when seek-backfill state is active", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // Wait for initial setup
    await store.done;
    // Reset store to get state from the seeks

    const origMsgIterator = source.messageIterator.bind(source);
    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      source.messageIterator = origMsgIterator;

      yield {
        type: "message-event",
        msgEvent: {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 99000001 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      };
    };

    let resolveBackfill: (value?: unknown) => void = () => {};
    const backfillPromise = new Promise((resolve) => {
      resolveBackfill = resolve;
    });

    const backfillStarted = signal();
    // replace the message iterator with our own implementation
    // This implementation performs a seekPlayback during backfill.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalMethod = source.getBackfillMessages;
    source.getBackfillMessages = async function () {
      source.getBackfillMessages = originalMethod;
      backfillStarted.resolve();
      await backfillPromise;
      return [
        {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 1 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      ];
    };
    store.reset(1);
    // emit state
    player.startPlayback();

    const getIsPlaying = (state: PlayerStateWithoutPlayerId) => state.activeData?.isPlaying;
    let playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([true]);

    store.reset(1);
    // starts a seek backfill does not emit unless it takes too long or it finishes
    player.seekPlayback({ sec: 1, nsec: 0 });
    await backfillStarted;

    playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([true]);

    store.reset(1);
    // emits state
    player.pausePlayback();
    // emits state when backfill is finished

    playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([false]);
    store.reset(2);

    resolveBackfill();

    playerStates = await store.done;
    expect(playerStates.map(getIsPlaying)).toEqual([false, false]);

    void player.close();

    await player.isClosed;
  });

  it("provides error message for inconsistent topic datatypes", async () => {
    class DuplicateTopicsSource implements IDeserializedIterableSource {
      public readonly sourceType = "deserialized";
      public async initialize(): Promise<Initalization> {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: [
            { name: "A", schemaName: "B" },
            { name: "A", schemaName: "C" },
          ],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map([
            ["B", { name: "B", definitions: [] }],
            ["C", { name: "C", definitions: [] }],
          ]),
          publishersByTopic: new Map(),
        };
      }

      public async *messageIterator() {}

      public async getBackfillMessages() {
        return [];
      }
    }

    const source = new DuplicateTopicsSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    const playerStates = await store.done;
    expect(_.last(playerStates)!.problems).toEqual([
      {
        message: "Inconsistent datatype for topic: A",
        severity: "warn",
        tip: "Topic A has messages with multiple datatypes: B, C. This may result in errors during visualization.",
      },
    ]);
    (console.warn as jest.Mock).mockClear();
  });

  it("supports seek request during initialization", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // starts a seek backfill
    player.seekPlayback(fromSec(0.5));

    const baseState: PlayerStateWithoutPlayerId = {
      activeData: {
        acceptedSeek: { sequence: 1, started: expect.any(Number), target: fromSec(0.5) },
        currentTime: fromSec(0.5),
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 1, nsec: 0 },
        datatypes: new Map(),
        isPlaying: false,
        repeatEnabled: false,
        lastSeekTime: 0,
        messages: [],
        totalBytesReceived: 0,
        speed: 1.0,
        topics: [],
        topicStats: new Map(),
        publishedTopics: new Map<string, Set<string>>(),
      },
      problems: [],
      capabilities: [PlayerCapabilities.setSpeed, PlayerCapabilities.playbackControl],
      profile: undefined,
      presence: PlayerPresence.PRESENT,
      progress: {
        fullyLoadedFractionRanges: [{ start: 0.500_000_001, end: 1 }],
        messageCache: undefined,
      },
      urlState: {
        sourceId: "test",
        parameters: undefined,
      },
      name: undefined,
    };

    const playerStates = await store.done;
    expect(playerStates).toEqual([
      {
        ...baseState,
        activeData: undefined,
        presence: PlayerPresence.INITIALIZING,
        progress: {},
      },
      {
        ...baseState,
        progress: {},
        activeData: {
          ...baseState.activeData,
          acceptedSeek: { ...baseState.activeData!.acceptedSeek, backfillPending: true },
        },
      },
      { ...baseState, progress: {} },
      baseState,
    ]);

    void player.close();
    await player.isClosed;
  });

  it("reports the clamped target of a seek accepted before the source range is known", async () => {
    const player = new IterablePlayer({
      source: new TestSource(),
      enablePreload: false,
      sourceId: "test",
    });
    player.seekPlayback(fromSec(-1));
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    try {
      const states = await store.done;
      expect(states.at(-1)?.activeData).toMatchObject({
        currentTime: fromSec(0),
        acceptedSeek: { sequence: 1, target: fromSec(0), started: expect.any(Number) },
      });
    } finally {
      await player.close();
    }
  });

  it("should start a new iterator mid-tick when old iterator finishes", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });

    await store.done;

    // Replace the message iterator to produce 1 message (for the first tick), and then
    // set back to not producing any messages. Playback should handle this properly rather
    // than entering an infinite loop within a tick.
    const origMsgIterator = source.messageIterator.bind(source);
    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      source.messageIterator = origMsgIterator;

      yield {
        type: "message-event",
        msgEvent: {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 99000001 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      };
    };

    // We only wait for 1 player state to test that tick did not enter an infinite loop
    store.reset(1);
    player.startPlayback();

    {
      const playerStates = await store.done;
      expect(playerStates.length).toEqual(1);
    }

    void player.close();
    await player.isClosed;
  });

  it("should not override seek-backfill state when setPlayback speed is called", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    player.seekPlayback({ sec: 0, nsec: 1 });
    player.setPlaybackSpeed(1);

    // // Replace the message iterator to produce 1 message (for the first tick), and then
    // // set back to not producing any messages
    const origMsgIterator = source.messageIterator.bind(source);
    source.messageIterator = async function* messageIterator(
      _args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      source.messageIterator = origMsgIterator;

      yield {
        type: "message-event",
        msgEvent: {
          topic: "foo",
          receiveTime: { sec: 0, nsec: 99000001 },
          message: undefined,
          sizeInBytes: 0,
          schemaName: "foo",
        },
      };
    };

    store.reset(1);

    {
      // if the playback iterator is undefined it will throw an invariant error
      expect(() => {
        player.startPlayback();
      }).not.toThrow();
      await store.done;
    }

    void player.close();
    await player.isClosed;
  });
  it("should make a new message iterator when topic subscriptions change", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });

    const messageIteratorSpy = jest.spyOn(source, "messageIterator");

    const store = new PlayerStateStore(4);
    player.setSubscriptions([{ topic: "foo" }]);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // Wait for initial setup
    await store.done;

    // Call set subscriptions and add a new topic
    store.reset(2);
    player.setSubscriptions([{ topic: "foo" }, { topic: "bar" }]);

    await store.done;

    expect(messageIteratorSpy.mock.calls).toEqual([
      [
        expect.objectContaining({
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: mockTopicSelection("foo"),
          consumptionType: "partial",
          fetchCompleteTopicState: undefined,
        }),
      ],
      [
        expect.objectContaining({
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: mockTopicSelection("foo", "bar"),
          consumptionType: "partial",
          fetchCompleteTopicState: undefined,
        }),
      ],
    ]);

    void player.close();
    await player.isClosed;
  });

  it("should allow changing subscriptions when player in start-play state", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });

    const messageIteratorSpy = jest.spyOn(source, "messageIterator");

    const store = new PlayerStateStore(3);
    player.setListener(async (state) => {
      await store.add(state);
    });
    // Wait for player to be in start-play state
    await store.done;
    player.setSubscriptions([{ topic: "foo" }]);

    // Wait for player's initial setup to complete (seek-backfill + idle)
    store.reset(2);
    await store.done;

    expect(messageIteratorSpy.mock.calls).toEqual([
      [
        expect.objectContaining({
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          topics: mockTopicSelection("foo"),
          consumptionType: "partial",
          fetchCompleteTopicState: undefined,
        }),
      ],
    ]);

    void player.close();
    await player.isClosed;
  });

  it("should emit all messages when seeking back to start", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });

    source.messageIterator = async function* messageIterator(
      args: MessageIteratorArgs,
    ): AsyncIterableIterator<Readonly<IteratorResult>> {
      if (args.start == undefined) {
        throw new Error("Message iterator called without start time");
      }

      // Emit a single message whose timestamp is equal to the source start
      if (compare(args.start, { sec: 0, nsec: 0 }) === 0) {
        yield {
          type: "message-event",
          msgEvent: {
            topic: "foo",
            receiveTime: { sec: 0, nsec: 0 },
            message: undefined,
            sizeInBytes: 0,
            schemaName: "foo",
          },
        };
      }
    };

    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });

    // The default clock stays at the start even without subscriptions.
    let lastState = (await store.done).pop();
    expect(lastState).toMatchObject({
      activeData: {
        isPlaying: false,
        messages: [],
        currentTime: { sec: 0, nsec: 0 },
      },
    });

    // Subscribe to our topic.
    store.reset(2);
    player.setSubscriptions([{ topic: "foo" }]);
    lastState = (await store.done).pop();
    expect(lastState).toMatchObject({
      activeData: {
        isPlaying: false,
        messages: [],
        currentTime: { sec: 0, nsec: 0 },
      },
    });

    // Move away before testing an explicit seek back to the start.
    store.reset(2);
    player.seekPlayback(fromSec(0.5));
    await store.done;
    store.reset(2);
    player.seekPlayback({ sec: 0, nsec: 0 });
    lastState = (await store.done).pop();
    expect(lastState).toMatchObject({
      activeData: {
        isPlaying: false,
        currentTime: { sec: 0, nsec: 0 },
      },
    });

    // Start playing, our message should now be emitted in the first player state
    store.reset(1);
    player.startPlayback();
    expect(await store.done).toMatchObject([
      {
        activeData: {
          isPlaying: true,
          messages: [
            {
              topic: "foo",
              receiveTime: { sec: 0, nsec: 0 },
              message: undefined,
              sizeInBytes: 4,
              schemaName: "foo",
            },
          ],
        },
      },
    ]);

    void player.close();
    await player.isClosed;
  });

  it("subscribes the full message range with sliced fields without emitting player state", async () => {
    const rangeMessages: MessageEvent[] = [
      {
        topic: "video",
        receiveTime: { sec: 0, nsec: 100 },
        message: { value: 1, ignored: "first" },
        sizeInBytes: 1,
        schemaName: "video",
      },
      {
        topic: "video",
        receiveTime: { sec: 0, nsec: 200 },
        message: { value: 2, ignored: "second" },
        sizeInBytes: 1,
        schemaName: "video",
      },
    ];

    class RangeSource extends TestSource {
      public calls: MessageIteratorArgs[] = [];

      public override async *messageIterator(
        args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        this.calls.push(args);
        for (const msgEvent of rangeMessages) {
          yield { type: "message-event", msgEvent };
        }
      }
    }

    const source = new RangeSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    const receivedBatches: MessageEvent[][] = [];
    const unsubscribe = player.subscribeMessageRange({
      topic: "video",
      payload: { fields: ["value"] },
      onNewRangeIterator: async (iterator) => {
        for await (const batch of iterator) {
          receivedBatches.push([...batch]);
        }
      },
    });

    await waitFor(() => receivedBatches.length === 1);

    expect(unsubscribe).toEqual(expect.any(Function));
    expect(source.calls).toHaveLength(1);
    expect(source.calls[0]).toEqual(
      expect.objectContaining({
        start: undefined,
        end: undefined,
        topics: new Map([["video", { topic: "video", fields: ["value"] }]]),
        consumptionType: "full",
      }),
    );
    expect(
      receivedBatches[0]?.map(({ topic, receiveTime, message }) => ({
        topic,
        receiveTime,
        message,
      })),
    ).toEqual(
      rangeMessages.map(({ topic, receiveTime, message }) => ({
        topic,
        receiveTime,
        message: { value: (message as { value: number }).value },
      })),
    );

    const boundedDone = signal();
    const boundedRange = {
      start: { sec: 0, nsec: 50 },
      end: { sec: 0, nsec: 250 },
    };
    player.subscribeMessageRange({
      topic: "video",
      timeRange: boundedRange,
      onNewRangeIterator: async (iterator) => {
        for await (const batch of iterator) {
          void batch;
        }
        boundedDone.resolve();
      },
    });
    await boundedDone;
    expect(source.calls[1]).toEqual(
      expect.objectContaining({ start: boundedRange.start, end: boundedRange.end }),
    );

    void player.close();
    await player.isClosed;
  });

  it("streams message range batches and aborts the source iterator on unsubscribe", async () => {
    const releaseTail = signal();
    const rangeMessages: MessageEvent[] = Array.from({ length: 513 }, (_, index) => ({
      topic: "video",
      receiveTime: { sec: 0, nsec: index },
      message: { value: index },
      sizeInBytes: 1,
      schemaName: "video",
    }));

    class StreamingRangeSource extends TestSource {
      public abortSignals: AbortSignal[] = [];
      public rangeIteratorReturns = 0;

      public override async *messageIterator(
        args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        if (args.abortSignal) {
          this.abortSignals.push(args.abortSignal);
        }
        try {
          for (let i = 0; i < 512; i++) {
            yield { type: "message-event", msgEvent: rangeMessages[i]! };
          }

          await race([
            releaseTail,
            new Promise<void>((resolve) => {
              args.abortSignal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            }),
          ]);
          if (args.abortSignal?.aborted === true) {
            return;
          }
          yield { type: "message-event", msgEvent: rangeMessages[512]! };
        } finally {
          this.rangeIteratorReturns++;
        }
      }
    }

    const source = new StreamingRangeSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    const receivedBatches: MessageEvent[][] = [];
    const unsubscribe = player.subscribeMessageRange({
      topic: "video",
      timeRange: {
        start: { sec: 0, nsec: 0 },
        end: { sec: 0, nsec: 999 },
      },
      onNewRangeIterator: async (iterator) => {
        for await (const batch of iterator) {
          receivedBatches.push([...batch]);
        }
      },
    });

    await waitFor(() => receivedBatches.length === 1);
    expect(receivedBatches[0]).toHaveLength(512);

    unsubscribe?.();
    unsubscribe?.();
    await waitFor(() => source.abortSignals[0]?.aborted === true);
    releaseTail.resolve();
    await waitFor(() => source.rangeIteratorReturns === 1);

    expect(receivedBatches).toHaveLength(1);
    expect(source.rangeIteratorReturns).toBe(1);

    void player.close();
    await player.isClosed;
  });

  it("cancels active message ranges before terminating the source", async () => {
    const rangeStarted = signal();
    let rangeIteratorReturned = false;
    let rangeAbortSignal: AbortSignal | undefined;

    class ClosingRangeSource extends TestSource {
      public terminate = jest.fn(async () => {
        expect(rangeAbortSignal?.aborted).toBe(true);
        expect(rangeIteratorReturned).toBe(true);
      });

      public override async *messageIterator(
        args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        if (!args.topics.has("video")) {
          return;
        }
        rangeAbortSignal = args.abortSignal;
        rangeStarted.resolve();
        try {
          await new Promise<void>((resolve) => {
            args.abortSignal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
          if (args.abortSignal?.aborted !== true) {
            yield {
              type: "problem",
              connectionId: 0,
              problem: { severity: "warn", message: "Range unexpectedly resumed" },
            };
          }
        } finally {
          rangeIteratorReturned = true;
        }
      }
    }

    const source = new ClosingRangeSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    player.subscribeMessageRange({
      topic: "video",
      onNewRangeIterator: async (iterator) => {
        for await (const batch of iterator) {
          // Consume until the player closes the range.
          void batch;
        }
      },
    });
    await rangeStarted;

    await player.close();

    expect(source.terminate).toHaveBeenCalledTimes(1);
    expect(rangeAbortSignal?.aborted).toBe(true);
    expect(rangeIteratorReturned).toBe(true);
  });

  it("captures synchronous range callback errors", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    expect(() =>
      player.subscribeMessageRange({
        topic: "video",
        onNewRangeIterator: () => {
          throw new Error("callback failed");
        },
      }),
    ).not.toThrow();
    await waitFor(() => jest.mocked(console.warn).mock.calls.length > 0);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("Message range subscription failed: Error: callback failed"),
    );
    jest.mocked(console.warn).mockClear();

    await player.close();
  });

  it("does not start message ranges after close begins", async () => {
    const source = new TestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "test",
    });
    const store = new PlayerStateStore(4);
    player.setListener(async (state) => {
      await store.add(state);
    });
    await store.done;

    const closePromise = player.close();
    const onNewRangeIterator = jest.fn();
    expect(player.subscribeMessageRange({ topic: "video", onNewRangeIterator })).toBeUndefined();
    expect(onNewRangeIterator).not.toHaveBeenCalled();

    await closePromise;
  });

  it("drives synchronized lookahead pumping, pre-emit seek backfill, Group Hold pause abort, and legacy fallback", async () => {
    class VideoTestSource extends TestSource {
      public override async initialize(): Promise<Initalization> {
        const base = await super.initialize();
        return {
          ...base,
          start: { sec: 0, nsec: 0 },
          end: { sec: 2, nsec: 0 },
          topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
        };
      }

      public override async getBackfillMessages(): Promise<MessageEvent[]> {
        return [
          {
            topic: "/cam0",
            schemaName: "foxglove.CompressedVideo",
            receiveTime: { sec: 0, nsec: 0 },
            sizeInBytes: 16,
            message: {
              timestamp: { sec: 0, nsec: 0 },
              frame_id: "cam0",
              format: "h264",
              data: new Uint8Array([0, 0, 0, 1, 0x65]),
            },
          },
        ];
      }

      public override async *messageIterator(): AsyncIterableIterator<Readonly<IteratorResult>> {
        for (let i = 1; i <= 10; i++) {
          yield {
            type: "message-event",
            msgEvent: {
              topic: "/cam0",
              schemaName: "foxglove.CompressedVideo",
              receiveTime: { sec: 0, nsec: i * 100_000_000 },
              sizeInBytes: 16,
              message: {
                timestamp: { sec: 0, nsec: i * 100_000_000 },
                frame_id: "cam0",
                format: "h264",
                data: new Uint8Array([0, 0, 0, 1, 0x41]),
              },
            },
          };
        }
      }
    }

    const source = new VideoTestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "sync-test",
    });

    const events: string[] = [];
    let secondTargetPlanned = false;
    let secondPresentationStarted = false;
    let finishFirstRender: (() => void) | undefined;
    const firstRender = new Promise<void>((resolve) => {
      finishFirstRender = resolve;
    });
    let thirdElapsedMs = 0;
    let thirdTickAborted = false;
    let commitSeq = 10;
    let bridgeActive = true;
    const pushedLookaheadCounts: number[] = [];

    const attached = player.setPlaybackSyncBridge({
      isActive: () => bridgeActive,
      getManagedVideoTopics: () => new Set(["/cam0"]),
      getLookaheadConfig: () => ({
        maxSlots: 3,
        maxWallAheadMs: 400,
        maxInflightChunks: 16,
        maxLookaheadMsgs: 1000,
        maxLookaheadBytes: 1024 * 1024,
        targetCommitIntervalMs: 16.7,
        effectiveSpeed: 1,
      }),
      onDiscontinuity: (reason) => {
        events.push(`discontinuity:${reason}`);
        return events.length;
      },
      onSeekBackfill: (_epoch, _target, msgs) => {
        events.push(`seekBackfill:${msgs.length}`);
      },
      onSpeedChange: () => ({ needsRewind: false }),
      onPlaybackStateChange: ({ isPlaying }) => {
        events.push(`playing:${String(isPlaying)}`);
      },
      planNextTarget: ({ fromTimeNs, untilTimeNs, elapsedWallMs, targetSpeed }) => {
        secondTargetPlanned ||= commitSeq >= 11;
        if (commitSeq === 12) {
          thirdElapsedMs = elapsedWallMs;
        }
        const next = fromTimeNs + BigInt(Math.round(elapsedWallMs * targetSpeed * 1e6));
        return next <= untilTimeNs ? next : untilTimeNs;
      },
      pushLookaheadMessages: (args) => {
        pushedLookaheadCounts.push(args.videoMessages.length);
      },
      preparePresentation: async (args) => {
        secondPresentationStarted ||= commitSeq >= 11;
        if (commitSeq === 12) {
          return await new Promise((resolve) => {
            args.signal.addEventListener(
              "abort",
              () => {
                thirdTickAborted = true;
                resolve({ action: "aborted" });
              },
              { once: true },
            );
          });
        }
        return {
          action: "commit",
          commitId: ++commitSeq,
          targetTimeNs: args.proposedTargetTimeNs,
          effectiveSpeed: args.targetSpeed,
        };
      },
    });
    expect(attached).toBe(true);

    const emittedCommitIds: Array<number | undefined> = [];
    let stateCount = 0;
    player.setListener(async (state) => {
      stateCount++;
      if (state.activeData?.presentationCommitId != undefined) {
        emittedCommitIds.push(state.activeData.presentationCommitId);
        if (state.activeData.presentationCommitId === 11) {
          await firstRender;
        }
      }
    });
    player.setSubscriptions([{ topic: "/cam0" }]);
    await waitFor(() => stateCount >= 4);

    // Initial seek backfill called onDiscontinuity("seek") + onSeekBackfill BEFORE emitting seek state.
    expect(events).toContain("discontinuity:seek");
    expect(events.some((e) => e.startsWith("seekBackfill:"))).toBe(true);

    // Hold the first presentation while the second target is planned.
    player.startPlayback();
    await waitFor(() => emittedCommitIds.includes(11));
    expect(pushedLookaheadCounts.some((c) => c > 0)).toBe(true);

    // Decode lookahead may proceed, but the next presentation must not cancel the group
    // the listener is still drawing. Release the listener even if the assertion fails.
    await waitFor(() => secondTargetPlanned);
    try {
      await new Promise((resolve) => setTimeout(resolve, 85));
      expect(secondPresentationStarted).toBe(false);
    } finally {
      finishFirstRender?.();
    }
    await waitFor(() => thirdElapsedMs > 0);
    player.pausePlayback();
    await waitFor(() => thirdTickAborted);
    // Rendering uses wall time even when decode is healthy.
    expect(thirdElapsedMs).toBeGreaterThanOrEqual(75);

    // Legacy fallback when bridge deactivates (feature flag off).
    bridgeActive = false;
    player.startPlayback();
    await new Promise((r) => setTimeout(r, 30));
    player.pausePlayback();

    await player.close();
  });

  it("preserves unpushed Phase-1 video frames on mid-tick pause and prevents overlapping iterator.next() drains (Bug 6)", async () => {
    let gateSecondFrame: (() => void) | undefined;
    const secondFrameGate = new Promise<void>((resolve) => {
      gateSecondFrame = resolve;
    });
    let enteredSecondFrameWait = false;
    let planNextTargetCalls = 0;
    let overlappingNextCalls = 0;
    let inNext = false;

    class GatedVideoTestSource extends TestSource {
      public override async initialize(): Promise<Initalization> {
        return {
          start: { sec: 0, nsec: 0 },
          end: { sec: 0, nsec: 400_000_000 },
          topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
          topicStats: new Map(),
          profile: undefined,
          problems: [],
          datatypes: new Map(),
          publishersByTopic: new Map(),
        };
      }

      public override async *messageIterator(): AsyncIterableIterator<Readonly<IteratorResult>> {
        // Four video frames after the recording start.
        // Gate at frame 1 (150ms) so Phase-1 reads 110ms then blocks awaiting 150ms!
        const timesMs = [110, 150, 220, 300];
        for (let i = 0; i < timesMs.length; i++) {
          if (inNext) {
            overlappingNextCalls++;
          }
          inNext = true;
          try {
            if (i === 1 && !enteredSecondFrameWait) {
              enteredSecondFrameWait = true;
              await secondFrameGate;
            }
            const tMs = timesMs[i]!;
            yield {
              type: "message-event",
              msgEvent: {
                topic: "/cam0",
                schemaName: "foxglove.CompressedVideo",
                receiveTime: { sec: 0, nsec: tMs * 1_000_000 },
                sizeInBytes: 16,
                message: {
                  timestamp: { sec: 0, nsec: tMs * 1_000_000 },
                  frame_id: "cam0",
                  format: "h264",
                  data: new Uint8Array([0, 0, 0, 1, i === 0 ? 0x65 : 0x41]),
                },
              },
            };
          } finally {
            inNext = false;
          }
        }
      }
    }

    const source = new GatedVideoTestSource();
    const player = new IterablePlayer({
      source,
      enablePreload: false,
      sourceId: "sync-bug6-test",
    });

    const pushedReceiveMs: number[] = [];
    let commitSeq = 0;
    let epoch = 0;
    player.setPlaybackSyncBridge({
      isActive: () => true,
      getManagedVideoTopics: () => new Set(["/cam0"]),
      getLookaheadConfig: () => ({
        maxSlots: 3,
        maxWallAheadMs: 400,
        maxInflightChunks: 16,
        maxLookaheadMsgs: 1000,
        maxLookaheadBytes: 1024 * 1024,
        targetCommitIntervalMs: 16.7,
        effectiveSpeed: 1,
      }),
      onDiscontinuity: () => ++epoch,
      onSeekBackfill: () => {},
      onSpeedChange: () => ({ needsRewind: false }),
      onPlaybackStateChange: () => {},
      planNextTarget: ({ fromTimeNs, untilTimeNs }) => {
        planNextTargetCalls++;
        // The first tick includes the 110 ms and 150 ms frames.
        const next = fromTimeNs + 200_000_000n;
        return next <= untilTimeNs ? next : untilTimeNs;
      },
      pushLookaheadMessages: ({ videoMessages }) => {
        for (const msg of videoMessages) {
          pushedReceiveMs.push(Math.round(msg.receiveTime.nsec / 1_000_000));
        }
      },
      preparePresentation: async (args) => ({
        action: "commit",
        commitId: ++commitSeq,
        targetTimeNs: args.proposedTargetTimeNs,
        effectiveSpeed: args.targetSpeed,
      }),
    });

    let stateCount = 0;
    player.setListener(async () => {
      stateCount++;
    });
    player.setSubscriptions([{ topic: "/cam0" }]);
    await waitFor(() => stateCount >= 4);

    // Start playback -> wait until #tickSynchronized enters Phase-1 (reads 110ms, blocks on 150ms)!
    player.startPlayback();
    await waitFor(() => planNextTargetCalls >= 1 && enteredSecondFrameWait);
    await new Promise((r) => setTimeout(r, 15));

    // Pause RIGHT IN THE MIDDLE of Phase-1 before pushLookaheadMessages ran!
    player.pausePlayback();
    gateSecondFrame?.();
    await new Promise((r) => setTimeout(r, 40));

    // Nothing should have been pushed during the aborted Phase-1 tick!
    expect(pushedReceiveMs).toEqual([]);

    // Resume playback -> unpushed Phase-1 frames (110ms and 150ms) MUST be preserved and pushed in order!
    player.startPlayback();
    await waitFor(() => pushedReceiveMs.includes(300));

    expect(overlappingNextCalls).toBe(0);
    // Every frame read during the aborted Phase-1 was preserved and delivered to syncBridge in order!
    expect(pushedReceiveMs).toEqual([110, 150, 220, 300]);

    await player.close();
  });
});

describe("inclusive final timestamp", () => {
  it.each([false, true])("passes all three final messages with sync=%s", async (enabled) => {
    class EndSource extends TestSource {
      public override async initialize() {
        const base = await super.initialize();
        return {
          ...base,
          topics: [{ name: "/cam", schemaName: "example" }],
          end: { sec: 0, nsec: 400_000_000 },
        };
      }
      public override async *messageIterator(
        args: MessageIteratorArgs,
      ): AsyncIterableIterator<Readonly<IteratorResult>> {
        for (const [id, time] of [
          [0, 150],
          [1, 400],
          [2, 400],
          [3, 400],
        ] as const) {
          const t = { sec: 0, nsec: time * 1_000_000 };
          if (args.start != undefined && compare(t, args.start) < 0) {
            continue;
          }
          if (args.end != undefined && compare(t, args.end) > 0) {
            continue;
          }
          yield {
            type: "message-event",
            msgEvent: {
              topic: "/cam",
              schemaName: "example",
              receiveTime: t,
              sizeInBytes: 8,
              message: { id },
            },
          };
        }
      }
    }
    const player = new IterablePlayer({
      source: new EndSource(),
      enablePreload: false,
      sourceId: "test",
    });
    const coordinator = new SyncPresentationCoordinator();
    const syncState = jest.spyOn(coordinator, "onPlaybackStateChange");
    const received: number[] = [];
    if (enabled) {
      // Exercise the synchronized iterator without a browser video decoder.
      jest.spyOn(coordinator, "isActive").mockReturnValue(true);
      player.setPlaybackSyncBridge(coordinator);
    }
    let states = 0;
    let done = false;
    player.setListener(async (s) => {
      states++;
      for (const m of s.activeData?.messages ?? []) {
        received.push((m.message as { id: number }).id);
      }
      if (s.activeData?.currentTime.nsec === 400_000_000 && !s.activeData.isPlaying) {
        done = true;
      }
    });
    player.setSubscriptions([{ topic: "/cam" }]);
    try {
      await waitFor(() => states >= 4);
      player.startPlayback();
      await waitFor(() => done);
      expect(received).toEqual([0, 1, 2, 3]);
      if (enabled) {
        expect(syncState).toHaveBeenLastCalledWith({
          isPlaying: false,
          speed: 1,
          pausedAtTimeNs: 400n * 1_000_000n,
        });
      }
    } finally {
      await player.close();
      coordinator.dispose();
    }
  });
});

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import FakePlayer from "@foxglove/studio-base/components/MessagePipeline/FakePlayer";
import { TopicAliasingPlayer } from "@foxglove/studio-base/players/TopicAliasingPlayer/TopicAliasingPlayer";
import UserScriptPlayer from "@foxglove/studio-base/players/UserScriptPlayer";
import { PlayerCapabilities, PlayerPresence } from "@foxglove/studio-base/players/types";
import type {
  Player,
  PlayerState,
  SubscribeMessageRangeArgs,
} from "@foxglove/studio-base/players/types";
import type { IUrdfStorage } from "@foxglove/studio-base/services/IUrdfStorage";
import type { S3FileService } from "@foxglove/studio-base/services/S3FileService";

import { createMessagePipelineStore } from "./store";

describe("MessagePipeline store", () => {
  it("preserves the player binding when subscribing message ranges", () => {
    const unsubscribe = jest.fn();
    let called = false;
    let receivedArgs: SubscribeMessageRangeArgs | undefined;
    const player = {
      subscribeMessageRange(this: Player, args: SubscribeMessageRangeArgs) {
        called = true;
        receivedArgs = args;
        expect(this).toBe(player);
        expect(args.topic).toBe("/camera");
        return unsubscribe;
      },
    } as unknown as Player;

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: player,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const rangeArgs: SubscribeMessageRangeArgs = {
      topic: "/camera",
      payload: { fields: ["header", "data"] },
      receiveLiveData: true,
      skipUserScripts: true,
      onNewRangeIterator: jest.fn(),
    };
    const result = store.getState().public.subscribeMessageRange?.(rangeArgs);

    expect(result).toBe(unsubscribe);
    expect(called).toBe(true);
    expect(receivedArgs).toBe(rangeArgs);
    expect(receivedArgs).not.toHaveProperty("timeRange");
  });

  it("keeps range subscriptions working after a player-switch reset", () => {
    const unsubscribe = jest.fn();
    const subscribeMessageRange = jest.fn(() => unsubscribe);
    const player = {
      subscribeMessageRange,
    } as unknown as Player;

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: player,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    // reset() runs when the playerId changes (e.g. opening another recording). Unlike the
    // playback controls, which the reducer rebinds from capabilities on the next player state,
    // subscribeMessageRange is a closure over the current player and must survive the reset.
    const oldSession = store.getState().diagnostics;
    oldSession.topic("/before-reconnect");
    store.getState().reset();
    // A pending decoder may still finish for the previous WebSocket session.
    oldSession.topic("/late-frame");
    expect(store.getState().diagnostics.topics.size).toBe(0);

    const rangeArgs: SubscribeMessageRangeArgs = {
      topic: "/camera",
      payload: { fields: ["header"] },
      receiveLiveData: false,
      skipUserScripts: true,
      onNewRangeIterator: jest.fn(),
    };
    const result = store.getState().public.subscribeMessageRange?.(rangeArgs);

    expect(result).toBe(unsubscribe);
    expect(subscribeMessageRange).toHaveBeenCalledTimes(1);
  });

  it("waits for close before reopening and coalesces reopen requests", async () => {
    let resolveClose: (() => void) | undefined;
    const close = jest.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
    });
    const reOpen = jest.fn();
    const player = {
      close,
      reOpen,
    } as unknown as Player;
    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: player,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    store.getState().public.close();
    store.getState().public.reOpen();
    store.getState().public.reOpen();
    await Promise.resolve();

    expect(close).toHaveBeenCalledTimes(1);
    expect(reOpen).not.toHaveBeenCalled();

    resolveClose?.();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(reOpen).toHaveBeenCalledTimes(1);
  });

  it("lets a later close cancel a pending reopen", async () => {
    let resolveClose: (() => void) | undefined;
    const close = jest.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
    });
    const reOpen = jest.fn();
    const player = {
      close,
      reOpen,
    } as unknown as Player;
    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: player,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    store.getState().public.close();
    store.getState().public.reOpen();
    store.getState().public.close();
    await Promise.resolve();
    resolveClose?.();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(reOpen).not.toHaveBeenCalled();
  });

  it("keeps SyncPresentationCoordinator detached for live players wrapped in TopicAliasingPlayer + UserScriptPlayer (Bug 1)", () => {
    const livePlayer = new FakePlayer();
    const aliasedLive = new TopicAliasingPlayer(livePlayer);
    const wrappedLive = new UserScriptPlayer(aliasedLive, {
      setUserScriptDiagnostics: jest.fn(),
      addUserScriptLogs: jest.fn(),
      setUserScriptRosLib: jest.fn(),
      setUserScriptTypesLib: jest.fn(),
    });

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: wrappedLive,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const coordinator = store.getState().syncCoordinator!;
    expect(coordinator).toBeDefined();
    // Coordinator must stay detached until a real playback player attaches the bridge.
    expect(coordinator.isTopicManaged("/cam0")).toBe(false);
    expect(wrappedLive.setPlaybackSyncBridge(coordinator)).toBe(false);
    expect(coordinator.isTopicManaged("/cam0")).toBe(false);

    // reset() must also keep live-wrapped players detached so legacy CompressedVideoController runs.
    store.getState().reset();
    const resetCoordinator = store.getState().syncCoordinator!;
    expect(resetCoordinator.isTopicManaged("/cam0")).toBe(false);
    resetCoordinator.dispose();
  });

  it("attaches SyncPresentationCoordinator across wrappers when underlying player supports setPlaybackSyncBridge (Bug 1)", () => {
    const playbackPlayer = new FakePlayer();
    let attachedBridgeCount = 0;
    Object.assign(playbackPlayer, {
      setPlaybackSyncBridge: jest.fn((bridge: unknown) => {
        if (bridge != undefined) {
          attachedBridgeCount++;
          return true;
        }
        return false;
      }),
    });

    const wrappedPlayback = new UserScriptPlayer(new TopicAliasingPlayer(playbackPlayer), {
      setUserScriptDiagnostics: jest.fn(),
      addUserScriptLogs: jest.fn(),
      setUserScriptRosLib: jest.fn(),
      setUserScriptTypesLib: jest.fn(),
    });

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: wrappedPlayback,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const coordinator = store.getState().syncCoordinator!;
    expect(wrappedPlayback.setPlaybackSyncBridge(coordinator)).toBe(true);
    coordinator.setAttachedToPlayer("attached");
    expect(coordinator.isTopicManaged("/cam0")).toBe(true);

    // reset() re-attaches cleanly to the underlying playback player.
    store.getState().reset();
    const resetCoordinator = store.getState().syncCoordinator!;
    expect(attachedBridgeCount).toBe(2);
    expect(resetCoordinator.isTopicManaged("/cam0")).toBe(true);
    resetCoordinator.dispose();
  });

  it("manages presentedTimeStore independently of public state and clears on reset or deactivation", () => {
    const playbackPlayer = new FakePlayer();
    Object.assign(playbackPlayer, {
      setPlaybackSyncBridge: jest.fn(() => true),
    });

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: playbackPlayer,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const coordinator = store.getState().syncCoordinator!;
    coordinator.setAttachedToPlayer("attached");
    const isActiveSpy = jest.spyOn(coordinator, "isActive").mockReturnValue(true);
    const presentedStore = store.getState().presentedTimeStore!;

    const makePlayerState = (sec: number, opts?: { active?: boolean }): PlayerState => ({
      presence: PlayerPresence.PRESENT,
      progress: {},
      capabilities: [PlayerCapabilities.playbackControl],
      profile: undefined,
      playerId: "p1",
      activeData:
        opts?.active !== false
          ? {
              messages: [],
              totalBytesReceived: 0,
              currentTime: { sec, nsec: 0 },
              startTime: { sec: 0, nsec: 0 },
              endTime: { sec: 100, nsec: 0 },
              isPlaying: true,
              repeatEnabled: false,
              speed: 1,
              lastSeekTime: 0,
              topics: [],
              topicStats: new Map(),
              datatypes: new Map(),
            }
          : undefined,
    });

    // First activeData sets currentTime = 10s (no previous currentTime yet).
    store.getState().dispatch({ type: "update-player-state", playerState: makePlayerState(10) });
    expect(presentedStore.getState().presentedTime).toBeUndefined();
    expect(store.getState().public.presentedTime).toBeUndefined();

    // While staging ahead before first onPresented, presentedTimeStore latches previous currentTime.
    store.getState().dispatch({ type: "update-player-state", playerState: makePlayerState(11) });
    expect(presentedStore.getState().presentedTime).toEqual({ sec: 10, nsec: 0 });
    expect(store.getState().public.presentedTime).toBeUndefined();

    // Updating presentedTimeStore directly MUST NOT replace state.public or notify main store listeners.
    const prevPublic = store.getState().public;
    const mainStoreListener = jest.fn();
    const unsubMain = store.subscribe(mainStoreListener);
    presentedStore.setState({ presentedTime: { sec: 12, nsec: 500 } });
    expect(store.getState().public).toBe(prevPublic);
    expect(mainStoreListener).not.toHaveBeenCalled();
    unsubMain();

    // Subsequent player tick preserves presentedTimeStore while sync is active.
    store.getState().dispatch({ type: "update-player-state", playerState: makePlayerState(13) });
    expect(presentedStore.getState().presentedTime).toEqual({ sec: 12, nsec: 500 });

    // activeData becoming undefined clears presentedTimeStore.
    store.getState().dispatch({
      type: "update-player-state",
      playerState: makePlayerState(13, { active: false }),
    });
    expect(presentedStore.getState().presentedTime).toBeUndefined();

    // Sync deactivation clears presentedTimeStore on next player state update.
    presentedStore.setState({ presentedTime: { sec: 14, nsec: 0 } });
    isActiveSpy.mockReturnValue(false);
    coordinator.updateConfig({ enabled: false });
    store.getState().dispatch({ type: "update-player-state", playerState: makePlayerState(15) });
    expect(presentedStore.getState().presentedTime).toBeUndefined();
    isActiveSpy.mockRestore();

    // reset() clears presentedTimeStore AND preserves store instance identity for active subscribers.
    presentedStore.setState({ presentedTime: { sec: 16, nsec: 0 } });
    const presentedListener = jest.fn();
    const unsubPresented = presentedStore.subscribe(presentedListener);
    store.getState().reset();
    expect(store.getState().presentedTimeStore).toBe(presentedStore);
    expect(presentedStore.getState().presentedTime).toBeUndefined();
    expect(presentedListener).toHaveBeenCalledTimes(1);
    unsubPresented();
    store.getState().syncCoordinator?.dispose();
  });

  it("initializes and clears reactTickTracker and renderDone on reset()", () => {
    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: undefined,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const tracker = store.getState().reactTickTracker;
    expect(tracker).toEqual({ inPlayerStateUpdate: false, reactConsumerChanged: false });
    tracker!.inPlayerStateUpdate = true;
    tracker!.reactConsumerChanged = true;
    store.setState({ renderDone: () => {} });

    store.getState().reset();
    expect(store.getState().reactTickTracker).toBe(tracker);
    expect(tracker).toEqual({ inPlayerStateUpdate: false, reactConsumerChanged: false });
    expect(store.getState().renderDone).toBeUndefined();
    store.getState().syncCoordinator?.dispose();
  });

  it("preserves presentedTimeStore causality on didSeek until onPresented fires and reuses empty subscriber map on empty ticks", () => {
    const playbackPlayer = new FakePlayer();
    Object.assign(playbackPlayer, {
      setPlaybackSyncBridge: jest.fn(() => true),
    });

    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: playbackPlayer,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });

    const coordinator = store.getState().syncCoordinator!;
    coordinator.setAttachedToPlayer("attached");
    const isActiveSpy = jest.spyOn(coordinator, "isActive").mockReturnValue(true);
    const presentedStore = store.getState().presentedTimeStore!;

    const makeState = (sec: number, lastSeekTime: number): PlayerState => ({
      presence: PlayerPresence.PRESENT,
      progress: {},
      capabilities: [PlayerCapabilities.playbackControl],
      profile: undefined,
      playerId: "p1",
      activeData: {
        messages: [],
        totalBytesReceived: 0,
        currentTime: { sec, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 100, nsec: 0 },
        isPlaying: false,
        repeatEnabled: false,
        speed: 1,
        lastSeekTime,
        topics: [],
        topicStats: new Map(),
        datatypes: new Map(),
      },
    });

    store.getState().dispatch({ type: "update-player-state", playerState: makeState(10, 1) });
    const firstEmptyMap = store.getState().public.messageEventsBySubscriberId;
    presentedStore.setState({ presentedTime: { sec: 10, nsec: 0 } });

    // Seek changes lastSeekTime before new video frame paints -> presentedTimeStore MUST NOT jump
    // ahead/behind of displayed pixels until SyncPresentationCoordinator.onPresented updates it.
    store.getState().dispatch({ type: "update-player-state", playerState: makeState(2, 2) });
    expect(presentedStore.getState().presentedTime).toEqual({ sec: 10, nsec: 0 });
    expect(store.getState().public.messageEventsBySubscriberId).toBe(firstEmptyMap);

    isActiveSpy.mockRestore();
    coordinator.dispose();
  });
});

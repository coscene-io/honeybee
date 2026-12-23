// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  REPLAY_START_TIMEOUT_MS,
  armPropagationAutoplay,
  pauseForAnnotationSeek,
} from "./propagationAutoplay";
import { createSegmentationSession, type SegmentationRuntime } from "./runtime";

const SEED = 1_000n;
const START = 500n;
const END = 2_000n;

/**
 * A player the session drives. A seek lands only when `land()` is called, as the real player
 * reports it once it has read the new position; `update()` tells subscribers about any change.
 */
function setup({ clockNs = SEED }: { clockNs?: bigint } = {}) {
  const player = { clockNs, lastSeekTime: 1, isPlaying: false };
  const listeners = new Set<() => void>();
  const update = (change: Partial<typeof player> = {}) => {
    Object.assign(player, change);
    for (const listener of [...listeners]) {
      listener();
    }
  };
  let pendingSeek: bigint | undefined;
  const land = () => {
    update({ clockNs: pendingSeek!, lastSeekTime: player.lastSeekTime + 1 });
    pendingSeek = undefined;
  };
  const seek = jest.fn((logTimeNs: bigint) => {
    pendingSeek = logTimeNs;
  });
  const play = jest.fn(() => {
    update({ isPlaying: true });
  });
  const pause = jest.fn(() => {
    update({ isPlaying: false });
  });
  const session = createSegmentationSession();
  const runtime = {} as SegmentationRuntime;
  session.setState({
    open: true,
    runtime,
    seek,
    play,
    pause,
    playback: () => ({ ...player }),
    subscribePlayback: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return { session, player, update, land, seek, play, pause, listeners };
}

afterEach(() => {
  jest.useRealTimers();
});

describe("armPropagationAutoplay", () => {
  it("disarms a pending replay before a manual seek to the same start", () => {
    const { session, land, seek, play, pause, listeners } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    pauseForAnnotationSeek(session);
    seek(START);
    land();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("plays only after its own seek lands, then pauses on the end and seeks back onto it", () => {
    const { session, update, land, seek, play, pause, listeners } = setup();
    expect(
      armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed"),
    ).toBe(true);
    expect(seek.mock.calls).toEqual([[START]]);
    expect(play).not.toHaveBeenCalled();
    land();
    expect(play).toHaveBeenCalledTimes(1);
    update({ clockNs: END - 1n });
    expect(pause).not.toHaveBeenCalled();
    update({ clockNs: END + 30n });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(seek.mock.calls.at(-1)).toEqual([END]);
    expect(listeners.size).toBe(0);
  });

  it("plays at once when the clock is already on the start", () => {
    const { session, seek, play } = setup({ clockNs: START });
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    expect(seek).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("never plays when its seek does not land in time", () => {
    jest.useFakeTimers();
    const { session, play, pause, listeners } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    jest.advanceTimersByTime(REPLAY_START_TIMEOUT_MS + 1);
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("pauses when playback does not start in time after play()", () => {
    jest.useFakeTimers();
    const { session, land, play, pause, player } = setup();
    play.mockImplementation(() => {
      // The player accepted play() but has not reported playing yet.
    });
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    expect(play).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(REPLAY_START_TIMEOUT_MS + 1);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(player.isPlaying).toBe(false);
  });

  it("does not stop playback that started in time", () => {
    jest.useFakeTimers();
    const { session, land, pause } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    jest.advanceTimersByTime(REPLAY_START_TIMEOUT_MS * 3);
    expect(pause).not.toHaveBeenCalled();
  });

  it.each([
    ["seeks", { lastSeekTime: 99 }],
    ["pauses", { isPlaying: false }],
  ] as const)("hands the player back when the user %s", (action, change) => {
    const { session, update, land, seek, pause, listeners } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    update(change);
    update({ clockNs: END + 30n, isPlaying: true });
    expect(pause).toHaveBeenCalledTimes(action === "seeks" ? 1 : 0);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("leaves the player alone when the user seeks elsewhere before its seek lands", () => {
    const { session, update, play, pause, seek } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    // The user's seek past the end lands instead of ours.
    update({ clockNs: END + 500n, lastSeekTime: 2 });
    update({ clockNs: END + 600n });
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(seek).toHaveBeenCalledTimes(1);
  });

  it("leaves the player alone when the user presses play before its seek lands", () => {
    const { session, update, land, play, pause } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    update({ isPlaying: true });
    land();
    update({ clockNs: END + 30n });
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
  });

  it("lands on the end when the player stopped there by itself", () => {
    const { session, update, land, seek } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    // The end of the recording: the player paused itself past the last propagated frame.
    update({ clockNs: END + 10n, isPlaying: false });
    expect(seek.mock.calls.at(-1)).toEqual([END]);
  });

  it.each([
    ["the session closes", { open: false }],
    ["the record changes", { runtime: {} as SegmentationRuntime }],
  ] as const)("pauses when %s during the replay", (_case, change) => {
    const { session, land, pause, listeners } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    session.setState(change);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("keeps working when the panel providing the player remounts", () => {
    const { session, update, land, pause } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    const remounted = jest.fn(() => {
      update({ isPlaying: false });
    });
    session.setState({ pause: remounted, play: jest.fn(), seek: jest.fn() });
    update({ clockNs: END });
    expect(remounted).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(session.getState().seek).toHaveBeenCalledWith(END);
  });

  it("still pauses on the end after the panel providing the player closes", () => {
    const { session, update, land, seek, pause, listeners } = setup();
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    // The providing panel unmounts (another may stay mounted without providing them again).
    session.setState({
      seek: undefined,
      play: undefined,
      pause: undefined,
      playback: undefined,
      subscribePlayback: undefined,
    });
    expect(pause).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);
    update({ clockNs: END + 30n });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(seek.mock.calls.at(-1)).toEqual([END]);
    expect(listeners.size).toBe(0);
  });

  it("ends the previous replay when another starts", () => {
    const { session, update, play, pause, listeners } = setup();
    // The first replay is still waiting for its seek when a second propagation finishes.
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    expect(listeners.size).toBe(1);
    const second = armPropagationAutoplay(session, { startNs: SEED, endNs: SEED + 100n });
    expect(second.finish("completed")).toBe(true);
    // Only the second watches the player, and it plays at once from the seed.
    expect(listeners.size).toBe(1);
    expect(play).toHaveBeenCalledTimes(1);
    update({ clockNs: SEED + 100n });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("only seeks to the start without a way to watch or pause the player", () => {
    const { session, land, seek, play } = setup();
    session.setState({ subscribePlayback: undefined });
    armPropagationAutoplay(session, { startNs: START, endNs: END }).finish("completed");
    land();
    expect(seek.mock.calls).toEqual([[START]]);
    expect(play).not.toHaveBeenCalled();
  });

  it.each([
    ["the run did not complete", "ended", {}],
    ["the user moved the clock", "completed", { clockNs: SEED + 1n }],
    ["the user sought", "completed", { lastSeekTime: 5 }],
    ["the player is playing", "completed", { isPlaying: true }],
  ] as const)("does nothing when %s", (_case, outcome, change) => {
    const { session, update, seek, play } = setup();
    const autoplay = armPropagationAutoplay(session, { startNs: START, endNs: END });
    update(change);
    expect(autoplay.finish(outcome)).toBe(false);
    expect(seek).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });
});

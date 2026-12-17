// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { PlaybackSnapshot, SegmentationSession } from "./runtime";

/** How often the replay reads the clock to stop at the end of the range. */
export const REPLAY_POLL_MS = 30;
/** A replay whose seek and play never show up in the player gives up after this long. */
export const REPLAY_START_TIMEOUT_MS = 10_000;

/** The replay currently watching each session's clock: a new one replaces it. */
const replays = new WeakMap<SegmentationSession, () => void>();

/**
 * Plays a finished propagation once over the propagated range and stops on its last frame. The
 * player stays on the seed frame while a run is going; once every run of the request has
 * completed, it seeks to `startNs` (the seed, or the earliest frame of a backward run), plays, and
 * pauses on `endNs` (the latest propagated frame, or the seed of a backward run), so the result is
 * shown without the player running on past it. A user who sought, moved the clock or played
 * meanwhile keeps what they chose, and a stopped, failed or cancelled run never plays. During the
 * replay, a seek, a pause or closing the session hands the player back to the user.
 */
export function armPropagationAutoplay(
  session: SegmentationSession,
  range: { startNs: bigint; endNs: bigint },
): { finish: (outcome: "completed" | "ended") => boolean } {
  const before = session.getState().playback?.();
  return {
    finish(outcome) {
      const { seek, play, pause, playback } = session.getState();
      const now = playback?.();
      if (
        outcome !== "completed" ||
        !before ||
        !now ||
        !seek ||
        !play ||
        before.isPlaying ||
        now.isPlaying ||
        now.lastSeekTime !== before.lastSeekTime ||
        now.clockNs !== before.clockNs
      ) {
        return false;
      }
      replays.get(session)?.();
      // The player ignores a seek to where it already is, so only seek when the clock is elsewhere.
      const seeking = now.clockNs !== range.startNs;
      if (seeking) {
        seek(range.startNs);
      }
      if (range.endNs <= range.startNs || !pause) {
        // Nothing to play over, or no way to stop: show the start of the result.
        return true;
      }
      play();
      watchReplay(session, range.endNs, pause, seeking ? undefined : now.lastSeekTime, now);
      return true;
    },
  };
}

/**
 * Pauses the replay once the clock reaches `endNs` and seeks back onto it, since the clock moves
 * in ticks and can pass the last frame. The player reports the replay's own seek a little after
 * `play()` (it lands once the seek has read its data), so the watch first waits for that seek;
 * after it, another seek or a pause is the user's, and the watch ends. `ownSeek` is set when no
 * seek was needed.
 */
function watchReplay(
  session: SegmentationSession,
  endNs: bigint,
  pause: () => void,
  ownSeek: number | undefined,
  before: PlaybackSnapshot,
): void {
  const startedAt = Date.now();
  let landedSeek = ownSeek;
  let played = false;
  const stop = () => {
    clearInterval(timer);
    if (replays.get(session) === stop) {
      replays.delete(session);
    }
  };
  const timer = setInterval(() => {
    const state = session.getState();
    const now = state.playback?.();
    if (!now || !state.open || state.pause !== pause) {
      stop();
      return;
    }
    if (landedSeek == undefined && now.lastSeekTime !== before.lastSeekTime) {
      landedSeek = now.lastSeekTime;
    }
    if (landedSeek == undefined || (!played && !now.isPlaying)) {
      // Still starting: the seek has not landed or playback has not begun.
      if (Date.now() - startedAt > REPLAY_START_TIMEOUT_MS) {
        stop();
      }
      return;
    }
    played = true;
    if (!now.isPlaying || now.lastSeekTime !== landedSeek) {
      stop();
      return;
    }
    if (now.clockNs >= endNs) {
      stop();
      pause();
      state.seek?.(endNs);
    }
  }, REPLAY_POLL_MS);
  replays.set(session, stop);
}

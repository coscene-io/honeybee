// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { PlaybackSnapshot, SegmentationSession, SegmentationSessionState } from "./runtime";

/** A replay whose seek or start never shows up in the player stops (paused) after this long. */
export const REPLAY_START_TIMEOUT_MS = 10_000;

/**
 * The replay watching each session's player, so a new replay ends the previous one. It is a
 * handle with timers and subscriptions, not state anything renders, so it stays out of the
 * session store (whose subscribers would re-run on every change).
 */
const replays = new WeakMap<SegmentationSession, (reason?: "manualSeek") => void>();

/** Disarm even a pending replay before the manual seek can land. */
export function cancelPropagationReplay(session: SegmentationSession): void {
  replays.get(session)?.("manualSeek");
}

export function pauseForAnnotationSeek(session: SegmentationSession): void {
  cancelPropagationReplay(session);
  session.getState().pause?.();
}

/**
 * Plays a finished propagation once over the propagated range and stops on its last frame. The
 * player stays on the seed frame while a run is going; once every run of the request has
 * completed, it seeks to `startNs` (the seed, or the earliest frame of a backward run), plays once
 * that seek has landed, and pauses on `endNs` (the end of the propagated range: the latest
 * forward frame, or the seed of a backward run), so the result is shown without the player
 * running on past it.
 *
 * A user who sought, moved the clock or played during the run keeps what they chose, and a
 * stopped, failed or cancelled run never plays. During the replay, a seek, a play or a pause by
 * the user hands the player back. The replay never leaves the player running: a start that does
 * not show up in time, closing the session or switching records pauses it, and without a way to
 * watch or pause the player it only seeks to the start.
 */
export function armPropagationAutoplay(
  session: SegmentationSession,
  range: { startNs: bigint; endNs: bigint },
  options: { startTimeoutMs?: number } = {},
): { finish: (outcome: "completed" | "ended") => boolean } {
  const before = session.getState().playback?.();
  return {
    finish(outcome) {
      const state = session.getState();
      const { seek, play, pause, playback, subscribePlayback } = state;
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
      if (range.endNs > range.startNs && pause && subscribePlayback) {
        replay(session, {
          startNs: range.startNs,
          endNs: range.endNs,
          from: now,
          seeking,
          player: { seek, play, pause, playback },
          subscribePlayback,
          startTimeoutMs: options.startTimeoutMs ?? REPLAY_START_TIMEOUT_MS,
        });
      }
      return true;
    },
  };
}

type ReplayPhase =
  /** Our seek has not landed: the player still reports the clock before it. */
  | "seeking"
  /** `play()` was called and the player has not reported playing yet. */
  | "starting"
  | "playing";

/**
 * Drives the replay from player updates. The player reports a seek only once it has read the new
 * position, so playback starts after our seek lands: until then a seek is ours, afterwards any
 * seek is the user's. The clock moves in ticks and can pass `endNs`, so the replay pauses and
 * seeks back onto it.
 */
function replay(
  session: SegmentationSession,
  {
    startNs,
    endNs,
    from,
    seeking,
    player,
    subscribePlayback,
    startTimeoutMs,
  }: {
    startNs: bigint;
    endNs: bigint;
    from: PlaybackSnapshot;
    seeking: boolean;
    /** The player functions at the start, used while no panel provides them. */
    player: Pick<SegmentationSessionState, "seek" | "play" | "pause" | "playback">;
    subscribePlayback: (listener: () => void) => () => void;
    startTimeoutMs: number;
  },
): void {
  const runtime = session.getState().runtime;
  let phase: ReplayPhase = "seeking";
  let landedSeek: number | undefined;
  let ended = false;
  // Read the latest functions: the panel that provides them can remount during the replay. When
  // it closes and no other panel provides them, the ones from the start still drive the shared
  // player, so the replay keeps watching it and can still pause.
  const latest = <K extends keyof typeof player>(name: K) =>
    session.getState()[name] ?? player[name];
  const call = (name: "play" | "pause") => {
    latest(name)?.();
  };
  const end = ({ pause }: { pause: boolean }) => {
    if (ended) {
      return;
    }
    ended = true;
    clearTimeout(startTimer);
    unsubscribePlayer();
    unsubscribeSession();
    if (replays.get(session) === stop) {
      replays.delete(session);
    }
    if (pause) {
      call("pause");
    }
  };
  /** Ends the replay; pauses the player when this replay may have started it. */
  const stop = (reason?: "manualSeek") => {
    end({ pause: reason !== "manualSeek" && phase !== "seeking" });
  };
  const startPlaying = (now: PlaybackSnapshot) => {
    landedSeek = now.lastSeekTime;
    phase = "starting";
    call("play");
  };
  const check = () => {
    if (ended) {
      return;
    }
    const state = session.getState();
    const now = latest("playback")?.();
    if (!now || !state.open || state.runtime !== runtime) {
      // The session or record went away: do not leave the replay running.
      stop();
      return;
    }
    if (phase === "seeking") {
      if (now.isPlaying) {
        // The user pressed play before our seek landed.
        end({ pause: false });
      } else if (!seeking) {
        startPlaying(now);
      } else if (now.lastSeekTime !== from.lastSeekTime) {
        // A seek landed: ours only if it landed on the start, else the user sought meanwhile.
        if (now.clockNs === startNs) {
          startPlaying(now);
        } else {
          end({ pause: false });
        }
      }
      return;
    }
    const reachedEnd = now.lastSeekTime === landedSeek && now.clockNs >= endNs;
    if (reachedEnd) {
      // Also when the player stopped by itself there (the end of the recording).
      end({ pause: true });
      latest("seek")?.(endNs);
      return;
    }
    if (now.lastSeekTime !== landedSeek) {
      end({ pause: now.isPlaying });
      return;
    }
    if (phase === "starting") {
      if (now.isPlaying) {
        phase = "playing";
        clearTimeout(startTimer);
      }
      return;
    }
    if (!now.isPlaying) {
      end({ pause: false });
    }
  };
  const startTimer = setTimeout(stop, startTimeoutMs);
  const unsubscribePlayer = subscribePlayback(check);
  const unsubscribeSession = session.subscribe(check);
  replays.set(session, stop);
  check();
}

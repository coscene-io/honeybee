// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { SegmentationSession } from "./runtime";

/**
 * Plays a finished propagation from its start. The player stays on the seed frame while a run is
 * going; once every run of the request has completed, it seeks to `startNs` (the seed, or the
 * earliest frame of a backward run) and plays, so the user sees the result. A user who sought,
 * moved the clock or played meanwhile keeps what they chose, and a stopped, failed or cancelled
 * run never plays.
 */
export function armPropagationAutoplay(
  session: SegmentationSession,
  startNs: bigint,
): { finish: (outcome: "completed" | "ended") => boolean } {
  const before = session.getState().playback?.();
  return {
    finish(outcome) {
      const { seek, play, playback } = session.getState();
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
      seek(startNs);
      play();
      return true;
    },
  };
}

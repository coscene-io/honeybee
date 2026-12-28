// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export const WORKER_CURSOR_BATCH_DURATION_MS = 100;
export const WORKER_CURSOR_MAX_BATCH_DURATION_MS = 1000;
export const WORKER_CURSOR_MAX_BATCH_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Scale worker cursor batch duration dynamically with playback speed so high-speed multi-camera
 * playback (3x–10x) amortizes Comlink postMessage overhead by 5x–10x while keeping 1x playback at
 * the baseline 100ms latency. Actual batch payload size is additionally bounded by
 * `WORKER_CURSOR_MAX_BATCH_BYTES`.
 */
export function computeWorkerCursorBatchDurationMs(playbackSpeed: number): number {
  if (!Number.isFinite(playbackSpeed) || playbackSpeed <= 1) {
    return WORKER_CURSOR_BATCH_DURATION_MS;
  }
  return Math.min(
    WORKER_CURSOR_MAX_BATCH_DURATION_MS,
    Math.max(WORKER_CURSOR_BATCH_DURATION_MS, Math.round(150 * playbackSpeed)),
  );
}

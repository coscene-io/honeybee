// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { signal } from "@foxglove/den/async";

export const LOOKBACK_RANGE_RETRY_DELAYS_MS = [50, 250, 1000] as const;
export const LOOKBACK_RANGE_READ_TIMEOUT_MS = 5_000;

// A seek can be superseded or time out while the worker is still blocked in
// next() or return(). Stop waiting even if the underlying read ignores abort.
export async function readWithSeekTimeout<T>(
  read: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  timeoutMs: number,
): Promise<T | "timeout" | "cancelled"> {
  if (parent.aborted) {
    return "cancelled";
  }
  const controller = new AbortController();
  const result = signal<T | "timeout" | "cancelled">();
  const cancel = () => {
    result.resolve("cancelled");
    controller.abort();
  };
  parent.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    result.resolve("timeout");
    controller.abort();
  }, timeoutMs);
  try {
    // Settle before aborting so a synchronous abort handler can't win the race.
    // An eventual late result or rejection is consumed without re-entering the seek.
    void read(controller.signal).then(result.resolve, result.reject);
    return await result;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", cancel);
  }
}

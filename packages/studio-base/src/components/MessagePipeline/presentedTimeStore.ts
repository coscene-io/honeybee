// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { StoreApi } from "zustand";
import { createStore } from "zustand";

import type { Time } from "@foxglove/rostime";

export type PresentedTimeState = {
  /** Visible playback clock while a synchronized video group is presenting. */
  presentedTime: Time | undefined;
};

export type PresentedTimeStore = StoreApi<PresentedTimeState>;

export function createPresentedTimeStore(initialTime?: Time): PresentedTimeStore {
  return createStore<PresentedTimeState>(() => ({
    presentedTime: initialTime,
  }));
}

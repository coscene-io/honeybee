// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as Comlink from "@coscene-io/comlink";

import { IterableSourceInitializeArgs } from "@foxglove/studio-base/players/IterablePlayer/IIterableSource";
import { WorkerIterableSourceWorker } from "@foxglove/studio-base/players/IterablePlayer/WorkerIterableSourceWorker";

import {
  initialize as HybridDirectMiniMcapIterableSourceInitialize,
  type HybridDirectMiniMcapWorkerCallbacks,
} from "./HybridDirectMiniMcapIterableSource";

export function initialize(
  args: IterableSourceInitializeArgs,
  callbacks?: Comlink.Remote<HybridDirectMiniMcapWorkerCallbacks>,
): WorkerIterableSourceWorker {
  const source = HybridDirectMiniMcapIterableSourceInitialize(args, callbacks);
  const wrapped = new WorkerIterableSourceWorker(source);
  return Comlink.proxy(wrapped);
}

Comlink.expose(initialize);

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TransferHandler } from "@coscene-io/comlink";

const isAbortSignal = (val: unknown): val is AbortSignal => val instanceof AbortSignal;

/**
 * abortSignalTransferHandler implements a Comlink TransferHandler for AbortSignal instances
 *
 * Serialize creates an array with a boolean for whether the signal is already aborted and a message
 * port to send an abort signal.
 *
 * Deserialize creates a new abort controller and aborts it when the abort message is sent over the
 * message port.
 *
 * Reference: https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal
 */
const abortSignalTransferHandler: TransferHandler<AbortSignal, [boolean, MessagePort]> = {
  canHandle: isAbortSignal,
  deserialize: ([aborted, msgPort]) => {
    const controller = new AbortController();

    if (aborted) {
      controller.abort();
      msgPort.close();
    } else {
      msgPort.onmessage = () => {
        // eslint-disable-next-line no-restricted-syntax
        msgPort.onmessage = null;
        msgPort.close();
        controller.abort();
      };
    }

    return controller.signal;
  },
  serialize: (abortSignal) => {
    const { port1, port2 } = new MessageChannel();
    if (abortSignal.aborted) {
      port1.close();
    } else {
      const onAbort = () => {
        try {
          port1.postMessage("aborted");
        } finally {
          port1.close();
        }
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    return [[abortSignal.aborted, port2], [port2]];
  },
};

export { abortSignalTransferHandler };

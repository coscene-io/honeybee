// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  Code,
  createContextKey,
  createContextValues,
  type ContextValues,
} from "@connectrpc/connect";

/**
 * Status codes a caller handles itself (e.g. AlreadyExists on an idempotent create, NotFound on a
 * delete). The shared client interceptor does not log them as errors.
 */
export const expectedRpcCodes = createContextKey<readonly Code[]>([], {
  description: "Status codes the caller expects and handles",
});

/** Call options for an RPC whose `codes` are expected outcomes, not failures. */
export function expectingCodes(...codes: Code[]): { contextValues: ContextValues } {
  return { contextValues: createContextValues().set(expectedRpcCodes, codes) };
}

function isCancellation(error: unknown): boolean {
  if (error instanceof DOMException) {
    // DOMException.code is a DOM status, not a Connect status.
    return error.name === "AbortError";
  }
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error as { code?: unknown } | undefined)?.code === Code.Canceled
  );
}

/** A cancellation or a status the caller handles itself can be omitted from error logs. */
export function isExpectedRpcError(
  error: unknown,
  contextValues: ContextValues,
  signal?: AbortSignal,
): boolean {
  if (isCancellation(error)) {
    // Session-scoped fetch can surface AbortError even if the original request timed out.
    const reason: unknown = signal?.reason;
    return reason == undefined || isCancellation(reason);
  }
  if (error instanceof DOMException) {
    return false;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "number" && contextValues.get(expectedRpcCodes).includes(code);
}

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isImeComposition } from "./chord";
import type { KeybindingRegistry } from "./registry";
import { compareWithLegacy, type ShadowOutcome } from "./shadow";
import type { CommandHandler } from "./types";

/**
 * Runs the best command for a key press. Candidates come best first; a command without a handler
 * on this page is skipped, one whose handler returns false passes the key on. A command still
 * owned by its pre-registry listener (`legacy`) ends the search: that listener runs it.
 */
export function dispatchKeyDown(
  registry: KeybindingRegistry,
  event: KeyboardEvent,
): ShadowOutcome & { handler?: CommandHandler } {
  for (const binding of registry.candidates(event)) {
    const id = binding.command.id;
    const handler = registry.handlerFor(id, event);
    if (handler === "out-of-scope") {
      continue;
    }
    if (handler == undefined) {
      if (binding.command.legacy === true) {
        return { predicted: id };
      }
      continue;
    }
    if (handler.run(event) === false) {
      continue;
    }
    event.preventDefault();
    event.stopPropagation();
    return { ran: id, handler };
  }
  return {};
}

/**
 * The one keyboard listener of the app: `keydown` / `keyup` on the document, capture phase. It
 * runs after window-level modal locks (the propagation lock) and before every element's own
 * handler; bindings leave controls their native keys through their `when` conditions
 * (`editableFocus`, `nativeControl`, `dialog`…), not through event order.
 */
export function attachKeybindingDispatcher(
  registry: KeybindingRegistry,
  options: { shadowLog: () => boolean },
): () => void {
  const document = globalThis.document;
  // Hold-to-use commands, by the physical key that started them.
  const held = new Map<string, CommandHandler>();

  const keydown = (event: KeyboardEvent) => {
    if (registry.capture.current) {
      event.preventDefault();
      event.stopPropagation();
      registry.capture.current(event);
      return;
    }
    if (isImeComposition(event) || event.defaultPrevented) {
      return;
    }
    const outcome = dispatchKeyDown(registry, event);
    if (outcome.handler?.up) {
      held.set(event.code, outcome.handler);
    }
    if (options.shadowLog()) {
      compareWithLegacy(event, outcome);
    }
  };
  const keyup = (event: KeyboardEvent) => {
    const handler = held.get(event.code);
    if (handler) {
      held.delete(event.code);
      handler.up?.(event);
    }
  };
  document.addEventListener("keydown", keydown, true);
  document.addEventListener("keyup", keyup, true);
  return () => {
    document.removeEventListener("keydown", keydown, true);
    document.removeEventListener("keyup", keyup, true);
  };
}

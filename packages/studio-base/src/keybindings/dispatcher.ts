// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isImeComposition } from "./chord";
import type { KeybindingRegistry } from "./registry";
import { compareWithLegacy, isHandledByLegacy, type ShadowOutcome } from "./shadow";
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

const dispatched = new WeakSet<Event>();

/**
 * Dispatches a key press where it happens, inside a region that owns its keys (the annotation
 * canvas), so a command that takes it stops it there, before document-level listeners, as the
 * region's own handler used to. The window listener then leaves the press alone.
 */
export function dispatchInRegion(registry: KeybindingRegistry, event: KeyboardEvent): void {
  if (dispatched.has(event) || isImeComposition(event) || registry.capture.current) {
    return;
  }
  dispatched.add(event);
  dispatchKeyDown(registry, event);
}

/** The command the registry would run for a key press, without running it (shadow mode). */
function predictCommand(registry: KeybindingRegistry, event: KeyboardEvent): string | undefined {
  for (const binding of registry.candidates(event)) {
    const handler = registry.handlerFor(binding.command.id, event);
    if (handler !== "out-of-scope" && (handler != undefined || binding.command.legacy === true)) {
      return binding.command.id;
    }
  }
  return undefined;
}

/**
 * The one keyboard listener of the app: `keydown` / `keyup` on the window, bubble phase. Elements
 * handle their own keys first (a slider's arrows, a dialog's Escape, a tree row's Enter); one that
 * stops propagation keeps the key, as with the KeyListeners before. Bindings also leave controls
 * their keys through `when` (`editableFocus`, `rangeWidget`…). A key press a remaining
 * pre-registry KeyListener handled is left alone.
 *
 * While the shortcut editor records, a capture listener takes every key press first.
 */
export function attachKeybindingDispatcher(
  registry: KeybindingRegistry,
  options: { shadowLog: () => boolean },
): () => void {
  const target = globalThis.window;
  // Hold-to-use commands, by the physical key that started them.
  const held = new Map<string, CommandHandler>();

  const record = (event: KeyboardEvent) => {
    if (registry.capture.current) {
      event.preventDefault();
      event.stopImmediatePropagation();
      registry.capture.current(event);
    }
  };
  const keydown = (event: KeyboardEvent) => {
    if (isImeComposition(event) || dispatched.has(event)) {
      return;
    }
    const outcome = isHandledByLegacy(event)
      ? { predicted: predictCommand(registry, event) }
      : dispatchKeyDown(registry, event);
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
  target.addEventListener("keydown", record, true);
  target.addEventListener("keydown", keydown);
  target.addEventListener("keyup", keyup);
  return () => {
    target.removeEventListener("keydown", record, true);
    target.removeEventListener("keydown", keydown);
    target.removeEventListener("keyup", keyup);
  };
}

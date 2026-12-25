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
  const code = physicalKey(event);
  const held = heldKeys.get(registry)?.get(code);
  // A repeated hold stays with the original panel, even if focus or a modifier changes.
  if (held && event.repeat) {
    event.preventDefault();
    event.stopPropagation();
    return { ran: held.command, handler: held.handler };
  }
  if (held) {
    releaseKey(registry, event);
  }
  const outcome = runCandidates(registry, event);
  if (outcome.ran != undefined && outcome.handler?.up != undefined) {
    holdCommand(registry, code, {
      command: outcome.ran,
      handler: outcome.handler,
      metaKey: event.metaKey,
    });
  }
  return outcome;
}

/** Hold-to-use commands by the physical key that started them, per registry. */
type HeldKey = { command: string; handler: CommandHandler; metaKey: boolean };
const heldKeys = new WeakMap<KeybindingRegistry, Map<string, HeldKey>>();

function physicalKey(event: KeyboardEvent): string {
  return event.code || event.key.toLowerCase();
}

function holdCommand(registry: KeybindingRegistry, code: string, entry: HeldKey): void {
  const keys = heldKeys.get(registry) ?? new Map<string, HeldKey>();
  heldKeys.set(registry, keys);
  keys.set(code, entry);
  const { command } = entry;
  const { commands } = registry.held.getState();
  if (!commands.includes(command)) {
    registry.held.setState({ commands: [...commands, command] });
  }
}

/** The key that started a hold-to-use command was released: end it. */
function releaseKey(registry: KeybindingRegistry, event: KeyboardEvent): void {
  const keys = heldKeys.get(registry);
  const code = physicalKey(event);
  const entry = keys?.get(code);
  if (!keys || !entry) {
    return;
  }
  keys.delete(code);
  const stillHeld = [...keys.values()].some((other) => other.command === entry.command);
  if (!stillHeld) {
    registry.held.setState(({ commands }) => ({
      commands: commands.filter((command) => command !== entry.command),
    }));
  }
  // One command can have several keys, or handlers in multiple panels.
  if (!stillHeld || ![...keys.values()].some((other) => other.handler === entry.handler)) {
    entry.handler.up?.(event);
  }
}

function runCandidates(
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
    const skipRepeat = event.repeat && binding.command.repeat === false;
    if (!skipRepeat && handler.run(event) === false) {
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
 * The app dispatches keydown on window in the bubble phase and observes keyup in capture. Elements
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
    dispatched.add(event);
    const shadow = options.shadowLog();
    const legacy = isHandledByLegacy(event);
    if (legacy && !shadow) {
      return;
    }
    const outcome = legacy
      ? { predicted: predictCommand(registry, event) }
      : dispatchKeyDown(registry, event);
    if (shadow) {
      compareWithLegacy(event, outcome);
    }
  };
  const releaseHeld = (scope: "meta" | "all") => {
    for (const [code, entry] of heldKeys.get(registry) ?? []) {
      if (scope === "all" || entry.metaKey) {
        releaseKey(registry, new KeyboardEvent("keyup", { code }));
      }
    }
  };
  const keyup = (event: KeyboardEvent) => {
    releaseKey(registry, event);
    // On macOS, keys released while Command is down can miss their keyup.
    if (event.key === "Meta" && !event.metaKey) {
      releaseHeld("meta");
    }
  };
  // A key released while the window had no focus sends no keyup: end every hold.
  const blur = () => {
    releaseHeld("all");
  };
  const visibility = () => {
    if (document.hidden) {
      blur();
    }
  };
  target.addEventListener("keydown", record, true);
  target.addEventListener("keydown", keydown);
  // Release even when a control under the new focus stops bubbling.
  target.addEventListener("keyup", keyup, true);
  document.addEventListener("visibilitychange", visibility);
  target.addEventListener("blur", blur);
  return () => {
    target.removeEventListener("keydown", record, true);
    target.removeEventListener("keydown", keydown);
    target.removeEventListener("keyup", keyup, true);
    document.removeEventListener("visibilitychange", visibility);
    blur();
    target.removeEventListener("blur", blur);
  };
}

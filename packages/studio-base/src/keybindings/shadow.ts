// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import Logger from "@foxglove/log";

const log = Logger.getLogger(__filename);

/**
 * Shadow mode: while a feature's keys are still handled by its own listener, that listener reports
 * the command it ran here, and the dispatcher compares it with the command the registry would have
 * chosen. Disagreements are logged (only while the `dev.keybindings.shadowLog` app setting is on),
 * never acted on.
 */
const reports = new WeakMap<Event, string[]>();

const handledByLegacy = new WeakSet<Event>();

/**
 * A pre-registry KeyListener handled this key press (it ran a handler that took the key). The
 * dispatcher leaves such a press alone, so a key is never handled twice while both exist.
 */
export function markHandledByLegacy(event: Event): void {
  handledByLegacy.add(event);
}

export function isHandledByLegacy(event: Event): boolean {
  return handledByLegacy.has(event);
}

/** A pre-registry listener ran `command` for this key press. */
export function reportLegacyCommand(event: Event, command: string): void {
  reports.set(event, [...(reports.get(event) ?? []), command]);
}

/** Copies what a forwarded (synthetic) key press reported onto the press it was made from. */
export function forwardLegacyReports(from: Event, to: Event): void {
  for (const command of reports.get(from) ?? []) {
    reportLegacyCommand(to, command);
  }
}

export type ShadowOutcome = {
  /** What the registry ran itself. */
  ran?: string;
  /** What the registry would run but left to a pre-registry listener. */
  predicted?: string;
};

function describe(event: KeyboardEvent): string {
  const target = event.target instanceof Element ? event.target : undefined;
  const where =
    target == undefined
      ? "window"
      : `${target.tagName.toLowerCase()}${target.getAttribute("role") ? `[role=${target.getAttribute("role")}]` : ""}`;
  const modifiers = [
    event.ctrlKey && "Ctrl",
    event.metaKey && "Meta",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
  ]
    .filter(Boolean)
    .join("+");
  return `${modifiers ? `${modifiers}+` : ""}${event.key} (${event.code}) on ${where}`;
}

/** Compares, once every listener has seen the key press, and logs a disagreement. */
export function compareWithLegacy(event: KeyboardEvent, outcome: ShadowOutcome): void {
  setTimeout(() => {
    const legacy = reports.get(event) ?? [];
    if (outcome.ran != undefined && legacy.length > 0) {
      log.warn(
        `keybindings: ${describe(event)} ran ${outcome.ran} and also ${legacy.join(", ")} (double handling)`,
      );
      return;
    }
    const expected = outcome.predicted;
    const agrees =
      expected == undefined
        ? legacy.length === 0
        : legacy.length > 0 && legacy.every((command) => command === expected);
    if (!agrees && outcome.ran == undefined) {
      log.warn(
        `keybindings: ${describe(event)} → registry ${expected ?? "nothing"}, legacy ${legacy.join(", ") || "nothing"}`,
      );
    }
  }, 0);
}

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { chordId, isChord, type Chord } from "./chord";
import type { KeybindingOverride } from "./types";

/**
 * The user's keybinding layer, stored in the `keybindings.user` app setting (this browser's local
 * settings, like the language; never the layout, which is shared). A JSON array with one entry per
 * changed command, replacing all its chords:
 *
 *   [{ "command": "segmentation.brush.toggle", "chords": [{ "code": "Numpad1" }] }]
 *
 * `"chords": []` turns the shortcut off. Commands that are unknown now are kept, for a feature
 * that loads later.
 */
export type ParsedUserKeybindings = {
  overrides: readonly KeybindingOverride[];
  /** Entries dropped because they could not be read; the settings page says so. */
  ignored: number;
};

/** The desktop app's menu owns Mod+, (settings); the page never binds it. */
const RESERVED = new Set([chordId({ key: ",", mod: true })]);

export function isReservedChord(chord: Chord): boolean {
  return RESERVED.has(chordId(chord));
}

/** Reads the stored layer. A malformed entry is dropped, never the whole layer. */
export function parseUserKeybindings(value: unknown): ParsedUserKeybindings {
  if (value == undefined || value === "") {
    return { overrides: [], ignored: 0 };
  }
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return { overrides: [], ignored: 1 };
  }
  if (!Array.isArray(parsed)) {
    return { overrides: [], ignored: 1 };
  }
  const byCommand = new Map<string, KeybindingOverride>();
  let ignored = 0;
  for (const entry of parsed as unknown[]) {
    const { command, chords } = (entry ?? {}) as { command?: unknown; chords?: unknown };
    if (
      typeof command !== "string" ||
      command === "" ||
      !Array.isArray(chords) ||
      !chords.every(isChord) ||
      chords.some(isReservedChord)
    ) {
      ignored++;
      continue;
    }
    byCommand.set(command, { command, chords });
  }
  return { overrides: [...byCommand.values()], ignored };
}

/** The stored form of a layer; undefined (setting removed) when nothing is changed. */
export function serializeUserKeybindings(
  overrides: readonly KeybindingOverride[],
): string | undefined {
  return overrides.length === 0 ? undefined : JSON.stringify(overrides);
}

function sameChords(a: readonly Chord[], b: readonly Chord[]): boolean {
  const ids = (chords: readonly Chord[]) => [...new Set(chords.map(chordId))].sort().join("\n");
  return ids(a) === ids(b);
}

/**
 * The layer with one command's chords set (`undefined`: back to the default). Setting the default
 * chords removes the entry, so the layer only ever holds real changes.
 */
export function withCommandChords(
  overrides: readonly KeybindingOverride[],
  command: string,
  chords: readonly Chord[] | undefined,
  defaults: readonly Chord[],
): KeybindingOverride[] {
  const rest = overrides.filter((entry) => entry.command !== command);
  if (chords == undefined || sameChords(chords, defaults)) {
    return rest;
  }
  const unique = chords.filter(
    (chord, index) => chords.findIndex((other) => chordId(other) === chordId(chord)) === index,
  );
  return [...rest, { command, chords: unique }];
}

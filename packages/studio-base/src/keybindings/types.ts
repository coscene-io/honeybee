// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TFunction } from "i18next";

import type { Chord, Platform } from "./chord";
import type { WhenExpression } from "./when";

/** An i18n string, in the namespace of the feature that owns it. */
export type TitleRef = { ns: string; key: string };

/**
 * Priority bands. A higher band wins over a lower one whenever both conditions hold; within a band
 * the more specific condition (more context keys) wins. Pick a band, never a number in between.
 */
export const KeybindingPriority = {
  /** A modal that owns the keyboard. */
  modal: 100,
  /** The tool in use: the annotation canvas, a tree row. */
  tool: 80,
  /** The focused region: the timeline, a panel. */
  region: 50,
  /** App-wide. */
  global: 20,
} as const;

/** What a shortcut does, independent of the keys bound to it. */
export type CommandDefinition = {
  /** `feature.group.action`, e.g. `segmentation.brush.toggle`. */
  id: string;
  title: TitleRef;
  /** Groups the shortcut settings list. */
  category: string;
  /** Where the command applies. Chords a user binds to it apply there too. */
  when?: string;
  priority: number;
  /** Ignore auto-repeat for toggles and actions that require a separate press. */
  repeat?: boolean;
  /** The user may bind other keys to it in the shortcut settings. */
  userEditable?: boolean;
  /** An internal key reservation: not listed in the settings or the help. */
  hidden?: boolean;
  /**
   * Still run by a pre-registry listener: the dispatcher leaves the key to it, and in shadow mode
   * compares its choice with what that listener reports.
   */
  legacy?: boolean;
};

/** A chord a feature binds to a command by default. */
export type DefaultKeybinding = {
  command: string;
  chord: Chord;
  /** Narrows the command's condition for this chord only. */
  when?: string;
};

/**
 * One entry of the user's (or the organization's) layer. It replaces every chord of the command
 * below it; an empty list removes the shortcut (WCAG 2.1.4 lets single-key shortcuts be turned off).
 */
export type KeybindingOverride = { command: string; chords: readonly Chord[] };

export type KeybindingSource = "default" | "org" | "user";

/** A chord bound to a command after the default, organization and user layers are merged. */
export type ResolvedKeybinding = {
  command: CommandDefinition;
  chord: Chord;
  when: WhenExpression;
  priority: number;
  source: KeybindingSource;
  /** Merge order, the last tie-break. */
  order: number;
};

export type CommandHandler = {
  /** Runs the command. Return false when it did not apply, to let the next binding have the key. */
  run: (event: KeyboardEvent) => boolean | void;
  /** The key that ran the command was released (hold-to-use commands). */
  up?: (event: KeyboardEvent) => void;
};

export type CommandHandlerOptions = {
  /**
   * The handler serves key presses inside this element only, e.g. one Plot panel of several.
   * When no scoped handler contains the target, the command does not run and the next binding
   * gets the key.
   */
  scope?: () => Element | undefined;
  /** For a scoped handler: whether it also serves key presses outside every scope. */
  fallback?: () => boolean;
};

/** Answers context keys under its prefix for one key press; undefined defers to other providers. */
export type ContextProvider = (key: string, event: KeyboardEvent) => boolean | undefined;

/** A row of the shortcuts help: a label and the chords of the commands it names. */
export type HelpRow = {
  title: TitleRef;
  commands?: readonly string[];
  /** Shows only the chords that pass, e.g. the Shift variants of a step. */
  chords?: (chord: Chord) => boolean;
  /** Adds a gesture to each bound key, as in "Space + drag". */
  gestureSuffix?: TitleRef;
  /** Pointer gestures and other chips that are not key bindings, e.g. "Space + drag". */
  gestures?: (t: TFunction, platform: Platform) => readonly string[];
};

export type HelpSection = {
  id: string;
  /** Sections of one column are shown together, in `order`. */
  column: { id: string; title?: TitleRef; order: number };
  title: TitleRef;
  order: number;
  rows: readonly HelpRow[];
};

/** What a feature adds to the registry: commands, their default chords, and help sections. */
export type KeybindingContribution = {
  commands: readonly CommandDefinition[];
  bindings: readonly DefaultKeybinding[];
  help?: readonly HelpSection[];
};

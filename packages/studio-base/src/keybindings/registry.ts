// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createStore, type StoreApi } from "zustand";

import { chordId, chordMatches, type Chord } from "./chord";
import { domContextKey } from "./contextKeys";
import type {
  CommandDefinition,
  CommandHandler,
  CommandHandlerOptions,
  ContextProvider,
  HelpSection,
  KeybindingContribution,
  KeybindingOverride,
  KeybindingSource,
  ResolvedKeybinding,
} from "./types";
import { andWhen, compileWhen, mayOverlap, type ContextLookup } from "./when";

export type KeybindingRegistryState = {
  /** What each feature contributed, by contribution id, in registration order. */
  contributions: Readonly<Record<string, KeybindingContribution>>;
  /** The organization's layer. Not loaded yet: always empty, merged so the shape is fixed. */
  org: readonly KeybindingOverride[];
  /** The user's layer (AppSetting `keybindings.user`). */
  user: readonly KeybindingOverride[];
};

export type ResolvedKeybindings = {
  commands: ReadonlyMap<string, CommandDefinition>;
  /** Every chord of every command, after the layers are merged. */
  bindings: readonly ResolvedKeybinding[];
  help: readonly HelpSection[];
};

const SOURCE_RANK: Record<KeybindingSource, number> = { default: 0, org: 1, user: 2 };

/** The first non-zero comparison, for sorting by several keys. */
function firstDifference(...differences: number[]): number {
  return differences.find((difference) => difference !== 0) ?? 0;
}

const resolvedCache = new WeakMap<KeybindingRegistryState, ResolvedKeybindings>();

/**
 * Merges the layers: defaults, then the organization's, then the user's. An override replaces all
 * chords of its command; overrides of commands not registered (yet) wait unused. The user layer
 * only applies to commands the user may edit.
 */
export function resolveKeybindings(state: KeybindingRegistryState): ResolvedKeybindings {
  const cached = resolvedCache.get(state);
  if (cached) {
    return cached;
  }
  const commands = new Map<string, CommandDefinition>();
  const chords = new Map<string, { chord: Chord; when?: string; source: KeybindingSource }[]>();
  const help: HelpSection[] = [];
  for (const contribution of Object.values(state.contributions)) {
    for (const command of contribution.commands) {
      commands.set(command.id, command);
    }
    for (const binding of contribution.bindings) {
      const list = chords.get(binding.command) ?? [];
      list.push({ chord: binding.chord, when: binding.when, source: "default" });
      chords.set(binding.command, list);
    }
    help.push(...(contribution.help ?? []));
  }
  const applyLayer = (layer: readonly KeybindingOverride[], source: KeybindingSource) => {
    for (const override of layer) {
      const command = commands.get(override.command);
      if (!command || (source === "user" && command.userEditable !== true)) {
        continue;
      }
      chords.set(
        command.id,
        override.chords.map((chord) => ({
          chord,
          source,
          // Editing a sibling chord must not lift this chord's guard (e.g. brush vs vertex).
          when: chords.get(command.id)?.find((entry) => chordId(entry.chord) === chordId(chord))
            ?.when,
        })),
      );
    }
  };
  applyLayer(state.org, "org");
  applyLayer(state.user, "user");

  const bindings: ResolvedKeybinding[] = [];
  for (const [id, list] of chords) {
    const command = commands.get(id);
    if (!command) {
      continue;
    }
    for (const entry of list) {
      bindings.push({
        command,
        chord: entry.chord,
        when: compileWhen(andWhen(command.when, entry.when)),
        priority: command.priority,
        source: entry.source,
        order: bindings.length,
      });
    }
  }
  help.sort((a, b) => firstDifference(a.column.order - b.column.order, a.order - b.order));
  const resolved = { commands, bindings, help };
  resolvedCache.set(state, resolved);
  return resolved;
}

/** Best first: priority band, then the more specific condition, then user > org > default. */
export function compareBindings(a: ResolvedKeybinding, b: ResolvedKeybinding): number {
  return firstDifference(
    b.priority - a.priority,
    b.when.keys.length - a.when.keys.length,
    SOURCE_RANK[b.source] - SOURCE_RANK[a.source],
    a.order - b.order,
  );
}

export type KeybindingConflict = {
  other: ResolvedKeybinding;
  /**
   * `blocking`: both may apply and neither wins by band or specificity, so which runs is an
   * accident. `wins` / `loses`: both may apply and the band or specificity decides; shown as a
   * note.
   */
  kind: "blocking" | "wins" | "loses";
};

/**
 * Other commands bound to the same chord whose conditions may hold at the same time. The settings
 * page shows these; the dispatcher orders by the same rules (`compareBindings`).
 */
export function conflictsOf(
  bindings: readonly ResolvedKeybinding[],
  binding: Pick<ResolvedKeybinding, "command" | "chord" | "when" | "priority">,
  /** While recording, the actual layout also reveals overlaps between key and code. */
  event?: KeyboardEvent,
): KeybindingConflict[] {
  const id = chordId(binding.chord);
  return bindings
    .filter(
      (other) =>
        other.command.id !== binding.command.id &&
        (chordId(other.chord) === id || (event != undefined && chordMatches(other.chord, event))) &&
        mayOverlap(other.when, binding.when),
    )
    .map((other) => {
      const order = firstDifference(
        binding.priority - other.priority,
        binding.when.keys.length - other.when.keys.length,
      );
      return { other, kind: order === 0 ? "blocking" : order > 0 ? "wins" : "loses" };
    });
}

type RegisteredHandler = CommandHandler & CommandHandlerOptions;

export type KeybindingRegistry = {
  readonly store: StoreApi<KeybindingRegistryState>;
  /** Adds commands, default chords and help sections; the returned function removes them. */
  contribute: (id: string, contribution: KeybindingContribution) => () => void;
  setUserOverrides: (overrides: readonly KeybindingOverride[]) => void;
  registerHandler: (
    command: string,
    handler: CommandHandler,
    options?: CommandHandlerOptions,
  ) => () => void;
  /**
   * Answers context keys starting with `prefix` (e.g. `segmentation.`). With a scope it answers
   * for key presses inside that element, or for others when its `fallback` says so (the canvas
   * being edited answers for the page body and the tree).
   */
  registerContext: (
    prefix: string,
    provider: ContextProvider,
    options?: CommandHandlerOptions,
  ) => () => void;
  /** The context of one key press. Values are computed on first read. */
  context: (event: KeyboardEvent) => ContextLookup;
  /** Bindings whose chord matches the key press and whose condition holds, best first. */
  candidates: (event: KeyboardEvent) => ResolvedKeybinding[];
  /**
   * The handler that serves a key press: a scoped one containing the target, else an unscoped
   * one. `undefined` when the command has no handler, `"out-of-scope"` when only other elements'
   * handlers are registered.
   */
  handlerFor: (
    command: string,
    event: KeyboardEvent,
  ) => CommandHandler | "out-of-scope" | undefined;
  /**
   * Runs a command as a button would, without a key press: its unscoped handler, or the scoped
   * one that serves presses outside every scope. False when nothing on the page runs it.
   */
  execute: (command: string) => boolean;
  /** Hold-to-use commands whose key is down now (e.g. the panel quick actions while ` is held). */
  readonly held: StoreApi<{ commands: readonly string[] }>;
  /** While set, every key press goes here instead of to commands (shortcut recording). */
  capture: { current?: (event: KeyboardEvent) => void };
};

/**
 * The registration serving a key press: a scoped one containing the target, else the most recent
 * unscoped one, else a scoped one whose fallback claims presses outside every scope. Undefined
 * when nothing is registered, "out-of-scope" when only other elements are.
 */
function pickScoped<T extends CommandHandlerOptions>(
  list: readonly T[],
  event: KeyboardEvent,
): T | "out-of-scope" | undefined {
  if (list.length === 0) {
    return undefined;
  }
  const target = event.target instanceof Node ? event.target : undefined;
  const inScope = list.find((entry) => {
    const scope = entry.scope?.();
    return target != undefined && scope?.contains(target) === true;
  });
  if (inScope) {
    return inScope;
  }
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]!.scope == undefined) {
      return list[index];
    }
  }
  return list.find((entry) => entry.fallback?.() === true) ?? "out-of-scope";
}

export function createKeybindingRegistry(): KeybindingRegistry {
  const store = createStore<KeybindingRegistryState>(() => ({
    contributions: {},
    org: [],
    user: [],
  }));
  const held = createStore<{ commands: readonly string[] }>(() => ({ commands: [] }));
  const handlers = new Map<string, RegisteredHandler[]>();
  const providers: ({ prefix: string; provider: ContextProvider } & CommandHandlerOptions)[] = [];
  const capture: KeybindingRegistry["capture"] = {};

  const context = (event: KeyboardEvent): ContextLookup => {
    const cache = new Map<string, boolean>();
    return (key) => {
      const known = cache.get(key);
      if (known != undefined) {
        return known;
      }
      let value = domContextKey(key, event);
      if (value == undefined) {
        const owner = pickScoped(
          providers.filter(({ prefix }) => key.startsWith(prefix)),
          event,
        );
        value = owner === "out-of-scope" ? undefined : owner?.provider(key, event);
      }
      cache.set(key, value === true);
      return value === true;
    };
  };

  return {
    store,
    held,
    capture,
    contribute: (id, contribution) => {
      store.setState((state) => ({
        contributions: { ...state.contributions, [id]: contribution },
      }));
      return () => {
        store.setState((state) => {
          if (state.contributions[id] !== contribution) {
            return {};
          }
          const { [id]: _removed, ...rest } = state.contributions;
          return { contributions: rest };
        });
      };
    },
    setUserOverrides: (user) => {
      store.setState({ user });
    },
    registerHandler: (command, handler, options) => {
      const entry: RegisteredHandler = { ...handler, ...options };
      handlers.set(command, [...(handlers.get(command) ?? []), entry]);
      return () => {
        const rest = (handlers.get(command) ?? []).filter((other) => other !== entry);
        if (rest.length > 0) {
          handlers.set(command, rest);
        } else {
          handlers.delete(command);
        }
      };
    },
    registerContext: (prefix, provider, options) => {
      const entry = { prefix, provider, ...options };
      providers.push(entry);
      return () => {
        const index = providers.indexOf(entry);
        if (index >= 0) {
          providers.splice(index, 1);
        }
      };
    },
    context,
    candidates: (event) => {
      const lookup = context(event);
      return resolveKeybindings(store.getState())
        .bindings.filter((binding) => chordMatches(binding.chord, event))
        .filter((binding) => binding.when.evaluate(lookup))
        .sort(compareBindings);
    },
    handlerFor: (command, event) => pickScoped(handlers.get(command) ?? [], event),
    execute: (command) => {
      const event = new KeyboardEvent("keydown");
      const handler = pickScoped(handlers.get(command) ?? [], event);
      if (handler == undefined || handler === "out-of-scope") {
        return false;
      }
      return handler.run(event) !== false;
    },
  };
}

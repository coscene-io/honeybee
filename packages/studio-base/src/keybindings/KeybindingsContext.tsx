// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import { useShallowMemo } from "@foxglove/hooks";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";

import { APP_KEYBINDINGS } from "./appKeybindings";
import { currentPlatform, formatChord, type Chord, type ChordWords } from "./chord";
import { attachKeybindingDispatcher, dispatchInRegion } from "./dispatcher";
import {
  createKeybindingRegistry,
  resolveKeybindings,
  type KeybindingRegistry,
  type ResolvedKeybindings,
} from "./registry";
import type {
  CommandHandler,
  CommandHandlerOptions,
  ContextProvider,
  KeybindingContribution,
  TitleRef,
} from "./types";
import { parseUserKeybindings } from "./userKeybindings";

const KeybindingRegistryContext = createContext<KeybindingRegistry | undefined>(undefined);

/**
 * Owns the keybinding registry and its one document-level dispatcher for everything below it (the
 * Workspace mounts one). Contributes the app's own commands.
 */
export function KeybindingsProvider({
  children,
  registry: provided,
}: {
  children?: ReactNode;
  /** Tests pass their own registry to inspect it. */
  registry?: KeybindingRegistry;
}): React.JSX.Element {
  const [owned] = useState(createKeybindingRegistry);
  const registry = provided ?? owned;
  // Optional: components rendered on their own (tests, stories) have no app configuration.
  const appConfiguration = useContext(AppConfigurationContext);
  const shadowLogRef = useRef(false);
  useEffect(() => {
    if (!appConfiguration) {
      return undefined;
    }
    const updateShadowLog = (value: unknown) => {
      shadowLogRef.current = value === true;
    };
    // The user's layer applies as soon as the settings page changes it.
    const updateUser = (value: unknown) => {
      registry.setUserOverrides(parseUserKeybindings(value).overrides);
    };
    updateShadowLog(appConfiguration.get(AppSetting.KEYBINDINGS_SHADOW_LOG));
    updateUser(appConfiguration.get(AppSetting.KEYBINDINGS_USER));
    appConfiguration.addChangeListener(AppSetting.KEYBINDINGS_SHADOW_LOG, updateShadowLog);
    appConfiguration.addChangeListener(AppSetting.KEYBINDINGS_USER, updateUser);
    return () => {
      appConfiguration.removeChangeListener(AppSetting.KEYBINDINGS_SHADOW_LOG, updateShadowLog);
      appConfiguration.removeChangeListener(AppSetting.KEYBINDINGS_USER, updateUser);
    };
  }, [appConfiguration, registry]);

  useEffect(() => registry.contribute("app", APP_KEYBINDINGS), [registry]);
  useEffect(
    () => attachKeybindingDispatcher(registry, { shadowLog: () => shadowLogRef.current }),
    [registry],
  );

  return (
    <KeybindingRegistryContext.Provider value={registry}>
      {children}
    </KeybindingRegistryContext.Provider>
  );
}

/** The registry, or undefined outside a `KeybindingsProvider` (isolated panel tests). */
export function useKeybindingRegistry(): KeybindingRegistry | undefined {
  return useContext(KeybindingRegistryContext);
}

/** Keeps a feature's commands, default chords and help registered while mounted. */
export function useKeybindingContribution(
  id: string,
  contribution: KeybindingContribution | undefined,
): void {
  const registry = useKeybindingRegistry();
  useEffect(
    () =>
      registry == undefined || contribution == undefined
        ? undefined
        : registry.contribute(id, contribution),
    [registry, id, contribution],
  );
}

/**
 * Runs these commands while mounted. Handlers may change every render; the latest one runs.
 * Pass `undefined` for a command to leave it unhandled here.
 */
export function useCommandHandlers(
  handlers: Readonly<Record<string, CommandHandler | undefined>>,
  options?: CommandHandlerOptions,
): void {
  const registry = useKeybindingRegistry();
  const latest = useRef(handlers);
  latest.current = handlers;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const ids = useShallowMemo(Object.keys(handlers).filter((id) => handlers[id] != undefined));
  const holds = useShallowMemo(ids.filter((id) => handlers[id]?.up != undefined));
  const scoped = options?.scope != undefined;
  const hasFallback = options?.fallback != undefined;
  useEffect(() => {
    if (!registry || ids.length === 0) {
      return undefined;
    }
    const scopeOptions: CommandHandlerOptions = {
      ...(scoped && { scope: () => optionsRef.current?.scope?.() }),
      ...(hasFallback && { fallback: () => optionsRef.current?.fallback?.() === true }),
    };
    const removers = ids.map((id) =>
      registry.registerHandler(
        id,
        {
          run: (event) => {
            const handler = latest.current[id];
            return handler ? handler.run(event) : false;
          },
          up: holds.includes(id) ? (event) => latest.current[id]?.up?.(event) : undefined,
        },
        scopeOptions,
      ),
    );
    return () => {
      for (const remove of removers) {
        remove();
      }
    };
  }, [registry, ids, holds, scoped, hasFallback]);
}

/** Runs a command from a button or menu, as its key would; does nothing outside a provider. */
export function useCommandExecutor(): (command: string) => void {
  const registry = useKeybindingRegistry();
  return useCallback(
    (command: string) => {
      registry?.execute(command);
    },
    [registry],
  );
}

/**
 * Dispatches key presses inside this element at the element itself, so the commands that take
 * them stop them before document-level listeners see them. For regions that own their keys
 * (`inputOwnerProps`), as their own key handlers did before the registry.
 */
export function useKeybindingRegion(element: RefObject<HTMLElement | ReactNull>): void {
  const registry = useKeybindingRegistry();
  useEffect(() => {
    const root = element.current;
    if (!registry || !root) {
      return undefined;
    }
    const keydown = (event: KeyboardEvent) => {
      dispatchInRegion(registry, event);
    };
    root.addEventListener("keydown", keydown);
    return () => {
      root.removeEventListener("keydown", keydown);
    };
  }, [registry, element]);
}

/** Answers context keys under `prefix` while mounted; the latest provider answers. */
export function useKeybindingContext(
  prefix: string,
  provider: ContextProvider,
  options?: CommandHandlerOptions,
): void {
  const registry = useKeybindingRegistry();
  const latest = useRef(provider);
  latest.current = provider;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const scoped = options?.scope != undefined;
  const hasFallback = options?.fallback != undefined;
  useEffect(() => {
    if (!registry) {
      return undefined;
    }
    return registry.registerContext(prefix, (key, event) => latest.current(key, event), {
      ...(scoped && { scope: () => optionsRef.current?.scope?.() }),
      ...(hasFallback && { fallback: () => optionsRef.current?.fallback?.() === true }),
    });
  }, [registry, prefix, scoped, hasFallback]);
}

/** Outside a provider (a control rendered on its own), the app's default keys. */
const APP_DEFAULTS: ResolvedKeybindings = resolveKeybindings({
  contributions: { app: APP_KEYBINDINGS },
  org: [],
  user: [],
});
const noSubscribe = () => () => {};

/** Whether the key of a hold-to-use command is down now. */
export function useHeldCommand(command: string): boolean {
  const registry = useKeybindingRegistry();
  return useSyncExternalStore(
    registry ? registry.held.subscribe : noSubscribe,
    () => registry?.held.getState().commands.includes(command) ?? false,
  );
}

/** Commands and their chords after merging the layers; re-renders when they change. */
export function useResolvedKeybindings(): ResolvedKeybindings {
  const registry = useKeybindingRegistry();
  const state = useSyncExternalStore(registry ? registry.store.subscribe : noSubscribe, () =>
    registry?.store.getState(),
  );
  return state ? resolveKeybindings(state) : APP_DEFAULTS;
}

/**
 * Translates a command or help title. Titles name keys of the feature that owns them, which the
 * typed `t` of one namespace cannot know statically.
 */
export function useTitleTranslation(): (title: TitleRef) => string {
  const { t } = useTranslation();
  return useCallback(
    (title: TitleRef) =>
      (t as unknown as (key: string, options: { ns: string }) => string)(title.key, {
        ns: title.ns,
      }),
    [t],
  );
}

/** The words chord labels use in the current language. */
export function useChordWords(): ChordWords {
  const { t } = useTranslation("keybindings");
  return useMemo(() => ({ numpad: (digit: string) => t("numpadKey", { digit }) }), [t]);
}

/**
 * The chips commands show in tooltips and the help: their current chords, labelled for this
 * platform and language. Empty when they are unbound or unknown.
 */
export function useCommandShortcuts(
  commands: readonly string[],
  filter?: (chord: Chord) => boolean,
): readonly string[] {
  const { bindings } = useResolvedKeybindings();
  const words = useChordWords();
  const key = commands.join("\n");
  return useMemo(
    () =>
      key
        .split("\n")
        .flatMap((command) =>
          bindings.filter(
            (binding) => binding.command.id === command && (filter?.(binding.chord) ?? true),
          ),
        )
        .map((binding) => formatChord(binding.chord, currentPlatform(), words)),
    [bindings, key, filter, words],
  );
}

/** `useCommandShortcuts` of one command. */
export function useCommandShortcut(
  command: string,
  filter?: (chord: Chord) => boolean,
): readonly string[] {
  return useCommandShortcuts([command], filter);
}

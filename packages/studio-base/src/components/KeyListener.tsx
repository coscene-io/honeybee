// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2019-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { ReactElement, useCallback, useEffect, useRef } from "react";

import { isImeComposition } from "@foxglove/studio-base/keybindings/chord";
import { reportLegacyCommand } from "@foxglove/studio-base/keybindings/shadow";

import { inputOwnerPassesKey, isInputOwnedTarget } from "./inputOwnership";

// Invoke handler for matching key.
// By default, preventDefault() is invoked on the event. Return false to allow the default.
type KeyHandlers = Record<string, (event: KeyboardEvent) => void | boolean | undefined>;

/**
 * The keybinding command a handler ran, for the registry's shadow mode (see keybindings/shadow.ts):
 * an id, or a function of the event for handlers that run different commands.
 */
type CommandIds = Readonly<Record<string, string | ((event: KeyboardEvent) => string | undefined)>>;

type Props = {
  global?: boolean;
  /** Command ids of `keyDownHandlers`, keyed alike. */
  commands?: CommandIds;
  keyDownHandlers?: KeyHandlers;
  keyPressHandlers?: KeyHandlers;
  keyUpHandlers?: KeyHandlers;
};

// Several global listeners intentionally share a shortcut. Their default prevention must not hide
// it from peers; inside an input-owning region, prevention by the region (including a local
// KeyListener inside it) still owns the event, so only global listeners mark it.
const preventedByKeyListener = new WeakSet<KeyboardEvent>();

function callHandlers(
  handlers: KeyHandlers | undefined,
  event: KeyboardEvent,
  { global, commands }: { global: boolean; commands?: CommandIds },
): void {
  if (!handlers) {
    return;
  }

  const name = handlers[event.key] != undefined ? event.key : event.code;
  const handler = handlers[name];

  if (typeof handler === "function") {
    let preventDefault = true;
    try {
      preventDefault = handler(event) ?? true;
      const command = commands?.[name];
      const id = typeof command === "function" ? command(event) : command;
      if (id != undefined && preventDefault) {
        reportLegacyCommand(event, id);
      }
    } finally {
      if (preventDefault) {
        if (global) {
          preventedByKeyListener.add(event);
        }
        event.preventDefault();
      }
    }
  }
}

export default function KeyListener(props: Props): ReactElement {
  const element = useRef<HTMLDivElement>(ReactNull);

  const handleEvent = useCallback(
    (event: Event) => {
      if (!(event instanceof KeyboardEvent)) {
        return;
      }
      const { target, type } = event;
      if (isImeComposition(event)) {
        // Keys of an IME composition (Chinese input) build text; they are never shortcuts.
        return;
      }
      if (props.global === true && isInputOwnedTarget(target)) {
        // A region marked with data-owns-input (see inputOwnership.ts) owns its keys. Native
        // listeners can run before React's handlers in the region, so ownership is checked even
        // when the event has not been consumed yet. Keys the region passes through still reach
        // global shortcuts unless the region consumed them; when it stops propagation this
        // document listener never runs, and its own preventDefault is honoured here.
        if (
          !inputOwnerPassesKey(event) ||
          (event.defaultPrevented && !preventedByKeyListener.has(event))
        ) {
          return;
        }
      }
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        // The user is typing in an editable field; ignore the event.
        return;
      }

      switch (type) {
        case "keydown":
          callHandlers(props.keyDownHandlers, event, {
            global: props.global === true,
            commands: props.commands,
          });
          break;
        case "keypress":
          callHandlers(props.keyPressHandlers, event, { global: props.global === true });
          break;
        case "keyup":
          callHandlers(props.keyUpHandlers, event, { global: props.global === true });
          break;
        default:
          break;
      }
    },
    [
      props.global,
      props.commands,
      props.keyDownHandlers,
      props.keyPressHandlers,
      props.keyUpHandlers,
    ],
  );

  useEffect(() => {
    const target = props.global === true ? document : element.current?.parentElement;

    target?.addEventListener("keydown", handleEvent);
    target?.addEventListener("keypress", handleEvent);
    target?.addEventListener("keyup", handleEvent);

    return () => {
      target?.removeEventListener("keydown", handleEvent);
      target?.removeEventListener("keypress", handleEvent);
      target?.removeEventListener("keyup", handleEvent);
    };
  }, [handleEvent, props.global]);

  return <div style={{ display: "none" }} ref={element} />;
}

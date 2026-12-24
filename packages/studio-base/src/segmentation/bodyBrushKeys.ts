// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useEffect } from "react";

import { forwardLegacyReports } from "@foxglove/studio-base/keybindings/shadow";

import { activeCanvasViewport } from "./components/SegmentationTree/treeShortcuts";

const BRUSH_KEYS = new Set(["b", "B", "e", "E", "[", "]", "ArrowUp", "ArrowDown"]);

/** Whether a key press is a brush shortcut (B, E, numpad 1, [ ], up/down) without app modifiers. */
export function isBrushKey(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  return event.code === "Numpad1" || (!event.shiftKey && BRUSH_KEYS.has(event.key));
}

/**
 * Forwards a brush key pressed with nothing focused (page body) to the canvas being edited. Keys
 * from inputs, sliders, the tree, dialogs and menus are left alone: they have a focused element.
 * Returns true when the canvas consumed the key.
 */
export function forwardBodyBrushKey(event: KeyboardEvent): boolean {
  const body = globalThis.document.body;
  if (event.defaultPrevented || event.target !== body || !isBrushKey(event)) {
    return false;
  }
  const viewport = activeCanvasViewport();
  if (!viewport) {
    return false;
  }
  viewport.focus({ preventScroll: true });
  const forwarded = new KeyboardEvent("keydown", {
    key: event.key,
    code: event.code,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
    bubbles: true,
    cancelable: true,
  });
  viewport.dispatchEvent(forwarded);
  forwardLegacyReports(forwarded, event);
  if (forwarded.defaultPrevented) {
    event.preventDefault();
    return true;
  }
  return false;
}

/** While annotating, brush keys pressed on the empty page reach the edited canvas. */
export function useBodyBrushKeys({ active }: { active: boolean }): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    const listener = (event: KeyboardEvent) => {
      forwardBodyBrushKey(event);
    };
    window.addEventListener("keydown", listener);
    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, [active]);
}

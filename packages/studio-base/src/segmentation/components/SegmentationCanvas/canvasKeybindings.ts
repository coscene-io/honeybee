// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useMemo, useRef } from "react";

import {
  useCommandHandlers,
  useKeybindingContext,
  useKeybindingRegion,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { isEditable } from "@foxglove/studio-base/keybindings/contextKeys";

import { canvasCommandHandlers } from "./canvasKeyboard";
import type { CanvasContext } from "./canvasUi";
import { SegmentationContextKey as K } from "../../keybindings";
import { isSegmentationCanvasTarget } from "../../segmentationInput";

/** Marks the annotation tree, whose focus is the `segmentation.tree` context. */
export const SEGMENTATION_TREE_ATTRIBUTE = "data-segmentation-tree";

const POPUPS = 'dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

function targetOf(event: KeyboardEvent): Element | undefined {
  return event.target instanceof Element ? event.target : undefined;
}

/** The context keys of one canvas for a key press it serves. */
export function canvasContextKey(
  c: CanvasContext,
  key: string,
  event: KeyboardEvent,
): boolean | undefined {
  const target = targetOf(event);
  switch (key) {
    case K.canvas:
      return (
        target != undefined &&
        c.ui.root.current?.contains(target) === true &&
        isSegmentationCanvasTarget(target) &&
        target.closest(POPUPS) == undefined
      );
    case K.tree:
      return (
        !event.defaultPrevented &&
        target?.closest(`[${SEGMENTATION_TREE_ATTRIBUTE}]`) != undefined &&
        !isEditable(target) &&
        target.closest(POPUPS) == undefined
      );
    case K.editing:
      return c.state.editing;
    case K.drawing:
      return c.d.drawing != undefined;
    case K.locked:
      return c.d.locked;
    case K.brush:
      return c.d.brushActive && c.props.active !== false;
    case K.vertexSelected:
      return c.d.selectedEditable.length > 0;
    case K.spaceHeld:
      return c.ui.space.current;
    case K.peeking:
      return c.ui.peekOriginal;
    default:
      return undefined;
  }
}

/**
 * Registers the canvas with the keybinding registry: it answers the `segmentation.*` context and
 * runs the annotation commands for key presses inside it, and for presses outside every canvas
 * (the tree, the page body) while it is the one being edited.
 */
export function useCanvasKeybindings(c: CanvasContext): void {
  const { root } = c.ui;
  const latest = useRef(c);
  latest.current = c;
  const handlers = useMemo(() => canvasCommandHandlers(() => latest.current), []);
  const options = {
    scope: () => root.current ?? undefined,
    fallback: () => c.props.active !== false && root.current != undefined,
  };
  useKeybindingContext("segmentation.", (key, event) => canvasContextKey(c, key, event), options);
  useCommandHandlers(handlers, options);
  // The canvas owns its keys: they are dispatched (and stopped) at its root.
  useKeybindingRegion(root);
}

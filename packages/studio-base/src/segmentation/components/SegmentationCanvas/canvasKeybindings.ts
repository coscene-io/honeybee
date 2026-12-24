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

import { canvasCommandHandlers } from "./canvasKeyboard";
import type { CanvasContext } from "./canvasUi";
import { SegmentationContextKey as K } from "../../keybindings";
import { isSegmentationCanvasTarget } from "../../segmentationInput";

/**
 * The viewport of the canvas being edited: the focused camera's, else the first. Keys pressed
 * outside every canvas (the tree, the page body) act on it.
 */
export function activeCanvasViewport(): HTMLElement | undefined {
  return (
    globalThis.document.querySelector<HTMLElement>(
      '[data-canvas-focused="true"] [data-testid="segmentation-viewport"]',
    ) ??
    globalThis.document.querySelector<HTMLElement>('[data-testid="segmentation-viewport"]') ??
    undefined
  );
}

/** Marks the annotation tree, whose focus is the `segmentation.tree` context. */
export const SEGMENTATION_TREE_ATTRIBUTE = "data-segmentation-tree";

const TREE_CONTROLS =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]';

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
        target.closest("[role=dialog],[role=menu]") == undefined
      );
    case K.tree:
      return (
        target?.closest(`[${SEGMENTATION_TREE_ATTRIBUTE}]`) != undefined &&
        target.closest(TREE_CONTROLS) == undefined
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
  const { root, viewport } = c.ui;
  const latest = useRef(c);
  latest.current = c;
  const handlers = useMemo(() => canvasCommandHandlers(() => latest.current), []);
  const options = {
    scope: () => root.current ?? undefined,
    fallback: () => viewport.current != undefined && activeCanvasViewport() === viewport.current,
  };
  useKeybindingContext("segmentation.", (key, event) => canvasContextKey(c, key, event), options);
  useCommandHandlers(handlers, options);
  // The canvas owns its keys: they are dispatched (and stopped) at its root.
  useKeybindingRegion(root);
}

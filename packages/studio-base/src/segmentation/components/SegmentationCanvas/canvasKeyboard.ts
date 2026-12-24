// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { reportLegacyCommand } from "@foxglove/studio-base/keybindings/shadow";

import {
  cancelGesture,
  enterEditMode,
  finishDrawing,
  releaseDraftSession,
  run,
  setBrushRadiusByUser,
  switchTool,
} from "./canvasActions";
import { brushAfterKey, brushToggled, panKeyDelta, toScreen } from "./canvasMath";
import type { Drag } from "./canvasTypes";
import type { CanvasContext } from "./canvasUi";
import { requestQuickMask } from "./quickMask";
import { removeVertices, nudge } from "./vertexEditing";
import { fit, fitSelection, panelView, zoomAt } from "./viewControls";
import { deleteSelectedInCurrentFrame } from "../../deleteSelection";
import { redoSegmentationEdit, undoSegmentationEdit } from "../../editHistory";
import { isSegmentationCanvasTarget } from "../../segmentationInput";
import { undoShortcutLabel } from "../../shortcuts";

type KeyEvent = ReactKeyboardEvent<HTMLElement>;

/** A key handler returns true once the key is its own, whether or not it acted on it. */
type KeyHandler = (c: CanvasContext, event: KeyEvent) => boolean;

function consume(event: KeyEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

const isModified = (event: KeyEvent): boolean => event.ctrlKey || event.metaKey;

/** The context-menu key opens the menu at the active vertex, else the viewport center. */
const contextMenuKey: KeyHandler = (c, event) => {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
    return false;
  }
  consume(event);
  const bounds = c.ui.viewport.current?.getBoundingClientRect();
  if (c.d.navigationLocked || !bounds) {
    return true;
  }
  const target =
    c.d.activePoint && !c.ui.peekOriginal && !c.ui.panTool && !c.ui.space.current
      ? { type: "vertex" as const, ...c.d.activePoint }
      : undefined;
  const matrix = target ? c.ui.content.current?.getScreenCTM() : undefined;
  const at =
    target && matrix
      ? toScreen(matrix, target.point, c.ui.size.width, c.ui.size.height)
      : { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  c.ui.setContextMenu({ x: at.x, y: at.y, keyboard: true, target });
  return true;
};

const spaceKey: KeyHandler = (c, event) => {
  if (event.key !== " ") {
    return false;
  }
  consume(event);
  if (!c.d.navigationLocked && !event.repeat) {
    cancelGesture(c.ui);
    c.ui.space.current = true;
    c.ui.setSpaceHeld(true);
  }
  return true;
};

/**
 * Removes the newest point of the draft this canvas holds: a quick-annotation point (the mask is
 * asked for again, or cleared with the last point) or a polygon vertex. False when it holds none.
 */
export function removeLastDraftPoint(c: CanvasContext): boolean {
  const live = c.store.getState();
  if (live.drawing == undefined) {
    return false;
  }
  const quickMode = live.creationTool === "quick";
  const points = quickMode ? c.ui.quickPointsRef.current : c.ui.draftRef.current;
  if (points.length === 0) {
    return false;
  }
  if (quickMode) {
    requestQuickMask(c, c.ui.quickPointsRef.current.slice(0, -1));
  } else {
    c.ui.setDraft(c.ui.draftRef.current.slice(0, -1));
  }
  if (points.length === 1) {
    // An empty draft can start again on any camera.
    releaseDraftSession(c);
  }
  return true;
}

function hasActiveEditGesture(drag: Drag | undefined): boolean {
  return drag?.type === "stroke" || drag?.type === "polygon" || drag?.type === "vertices";
}

/**
 * History keys go through `editHistory`, like the app-bar buttons: while drawing they act on the
 * draft (wherever its canvas is), never on the staged edits of other cameras. An in-progress brush
 * stroke or polygon drag on this canvas is cancelled first, without touching staged history.
 */
function historyKey(c: CanvasContext, event: KeyEvent, step: "undo" | "redo"): boolean {
  consume(event);
  if (["running", "stopping"].includes(c.state.propagationStatus)) {
    return true;
  }
  // A canvas locked only because another camera holds the draft still forwards to that draft.
  if (c.d.locked && !c.d.draftElsewhere) {
    return true;
  }
  if (hasActiveEditGesture(c.ui.drag.current)) {
    if (step === "undo") {
      cancelGesture(c.ui);
    }
    return true;
  }
  run(c, () => {
    if (step === "redo") {
      redoSegmentationEdit(c.store);
    } else {
      undoSegmentationEdit(c.store, c.host.session);
    }
  });
  return true;
}

const undoKey: KeyHandler = (c, event) => {
  if (!isModified(event) || event.key.toLowerCase() !== "z") {
    return false;
  }
  return historyKey(c, event, event.shiftKey ? "redo" : "undo");
};

const redoKey: KeyHandler = (c, event) => {
  if (!isModified(event) || event.key.toLowerCase() !== "y") {
    return false;
  }
  return historyKey(c, event, "redo");
};

/** Other modified keys belong to the app. */
const modifiedKey: KeyHandler = (_c, event) => isModified(event) || event.altKey;

/** P / Q switch the creation tool; the draft of the other tool is discarded. */
const creationToolKey: KeyHandler = (c, event) => {
  if (!c.d.drawing || c.d.locked || !["p", "P", "q", "Q"].includes(event.key)) {
    return false;
  }
  consume(event);
  switchTool(c, event.key.toLowerCase() === "q" ? "quick" : "polygon");
  return true;
};

/** Keep the mode and radius fixed through a stroke: pointer-up applies them to every point. */
function canUseBrush(c: CanvasContext): boolean {
  const { peekOriginal, space, panTool, drag } = c.ui;
  return (
    c.d.brushActive &&
    c.props.active !== false &&
    !peekOriginal &&
    !space.current &&
    !panTool &&
    !drag.current
  );
}

const brushKey: KeyHandler = (c, event) => {
  // NumLock off reports End. The physical code distinguishes both cases from the top row.
  const toggle = event.code === "Numpad1" && !event.shiftKey;
  if (!toggle && !["b", "B", "e", "E", "[", "]"].includes(event.key)) {
    return false;
  }
  if (!c.d.brushActive || c.props.active === false) {
    return false;
  }
  consume(event);
  if (!canUseBrush(c)) {
    return true;
  }
  if (toggle) {
    if (!event.repeat) {
      c.ui.setBrush(brushToggled);
    }
  } else if (event.key === "[" || event.key === "]") {
    setBrushRadiusByUser(c, brushAfterKey(c.ui.brush, event.key).radius);
  } else {
    c.ui.setBrush((current) => brushAfterKey(current, event.key));
  }
  return true;
};

const VIEW_KEYS = ["+", "=", "-", "f", "F", "0", "h", "H", "?", "o", "O"];

/** Zoom, fit, pan tool, shortcuts help and hold-to-peek the original image. */
const viewKey: KeyHandler = (c, event) => {
  if (!VIEW_KEYS.includes(event.key)) {
    return false;
  }
  consume(event);
  if (c.d.navigationLocked) {
    return true;
  }
  const { zoom, screenScale } = c.ui;
  const key = event.key.toLowerCase();
  if (event.key === "?") {
    c.openShortcuts();
  } else if (event.key === "+" || event.key === "=") {
    zoomAt(c, zoom * 1.25);
  } else if (event.key === "-") {
    zoomAt(c, zoom / 1.25);
  } else if (event.key === "0") {
    zoomAt(c, zoom / screenScale);
  } else if (key === "f") {
    if (event.shiftKey) {
      fitSelection(c);
    } else {
      fit(c);
    }
  } else if (key === "h") {
    c.ui.setPanTool((v) => !v);
  } else {
    cancelGesture(c.ui);
    if (event.shiftKey) {
      if (!event.repeat) {
        c.store.getState().toggleOriginal();
      }
    } else {
      c.ui.setPeekOriginal(true);
    }
  }
  return true;
};

/** Pans the image (the panel's camera, or this canvas' own view) while Space is held. */
function panWithArrow(c: CanvasContext, key: string): void {
  const panel = panelView(c);
  if (panel) {
    const delta = panKeyDelta(key, 20);
    panel.panBy(delta.x, delta.y);
    return;
  }
  const step = 20 / (c.ui.screenScale / c.ui.zoom);
  const p = c.ui.view.current.pan;
  const delta = panKeyDelta(key, step);
  const next = { x: p.x + delta.x, y: p.y + delta.y };
  c.ui.view.current = { ...c.ui.view.current, pan: next };
  c.ui.setPan(next);
}

/**
 * Space panning and vertex nudging take priority over brush sizing. Unclaimed ←/→
 * step the editing camera's frames: let them reach the playback shortcuts.
 */
const arrowKey: KeyHandler = (c, event) => {
  if (!event.key.startsWith("Arrow")) {
    return false;
  }
  const { peekOriginal, space } = c.ui;
  if (!peekOriginal && !space.current && c.d.selectedEditable.length === 0) {
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      canUseBrush(c)
    ) {
      consume(event);
      setBrushRadiusByUser(c, brushAfterKey(c.ui.brush, event.key).radius);
    }
    return true;
  }
  consume(event);
  if (peekOriginal) {
    return true;
  }
  if (space.current && !c.d.navigationLocked) {
    panWithArrow(c, event.key);
  } else if (c.d.selectedEditable.length > 0) {
    // Selected points move directly; no separate "point editing" step is needed.
    nudge(c, event.key, event.shiftKey ? 10 : 1);
  }
  return true;
};

const enterKey: KeyHandler = (c, event) => {
  if (event.key !== "Enter") {
    return false;
  }
  if (c.ui.peekOriginal) {
    consume(event);
    return true;
  }
  consume(event);
  if (c.d.drawing) {
    finishDrawing(c);
  } else if (c.state.editing) {
    // Enter confirms the edit. Every change is already staged, so this leaves edit mode.
    if (!c.d.locked) {
      run(c, () => {
        c.state.setEditing(false);
      });
      c.ui.setSelectedVertices([]);
    }
  } else {
    enterEditMode(c);
  }
  return true;
};

/**
 * Clears the delete notice as soon as the staged edits change again: its "press ⌘+Z" is moot once
 * the user has undone the delete, and stale once they edit on.
 */
function dismissOnNextEdit(c: CanvasContext): void {
  const last = c.store.getState().stagedOperations.at(-1)?.id;
  const unsubscribe = c.store.subscribe((state) => {
    if (state.stagedOperations.at(-1)?.id !== last) {
      unsubscribe();
      c.ui.setNotice(undefined);
    }
  });
}

const deleteKey: KeyHandler = (c, event) => {
  if (
    (event.key !== "Delete" && event.key !== "Backspace") ||
    isModified(event) ||
    event.altKey ||
    c.d.locked
  ) {
    return false;
  }
  consume(event);
  const { drawing, selectedEditable } = c.d;
  if (drawing != undefined) {
    removeLastDraftPoint(c);
  } else if (!c.ui.panTool && !c.ui.peekOriginal && !c.ui.space.current) {
    if (c.state.editing && selectedEditable.length > 0) {
      removeVertices(c, selectedEditable, c.ui.preview);
    } else if (!event.repeat) {
      // Nothing finer is selected: the selected annotation goes from this frame, and the notice
      // says so with the way back.
      run(c, () => {
        const removed = deleteSelectedInCurrentFrame(c.store.getState());
        if (removed > 0) {
          c.ui.setNotice(
            c.t("deletedFrameAnnotations", { count: removed, undo: undoShortcutLabel() }),
          );
          dismissOnNextEdit(c);
        }
      });
    }
  }
  return true;
};

const escapeKey: KeyHandler = (c, event) => {
  if (event.key !== "Escape" || c.d.locked) {
    return false;
  }
  consume(event);
  const { ui } = c;
  if (ui.selectedVertices.length > 0 && !c.d.drawing) {
    ui.setSelectedVertices([]);
    return true;
  }
  ui.setDraft([]);
  ui.quickRequest.current?.abort();
  ui.setQuickPoints([]);
  ui.setQuickResult(undefined);
  ui.setQuickBusy(false);
  ui.setPreview(undefined);
  ui.setMarquee(undefined);
  ui.setStroke(undefined);
  ui.previewRef.current = undefined;
  ui.drag.current = undefined;
  ui.setPanning(false);
  releaseDraftSession(c);
  c.state.cancelDrawing();
  ui.setError(undefined);
  return true;
};

/** In order: the first handler that claims a key stops the rest. */
const KEY_HANDLERS: readonly KeyHandler[] = [
  contextMenuKey,
  spaceKey,
  undoKey,
  redoKey,
  modifiedKey,
  creationToolKey,
  brushKey,
  viewKey,
  arrowKey,
  enterKey,
  deleteKey,
  escapeKey,
];

const VIEW_COMMANDS: Readonly<Record<string, string>> = {
  "?": "segmentation.showShortcuts",
  "+": "segmentation.view.zoomIn",
  "=": "segmentation.view.zoomIn",
  "-": "segmentation.view.zoomOut",
  "0": "segmentation.view.actualSize",
  f: "segmentation.view.fit",
  "Shift+f": "segmentation.view.fitSelection",
  h: "segmentation.view.panTool",
  o: "segmentation.view.peekOriginal",
  "Shift+o": "segmentation.view.toggleOriginal",
};

/** The keybinding command a canvas handler ran, for the registry's shadow mode. */
function legacyCommand(handler: KeyHandler, event: KeyEvent): string | undefined {
  const key = event.key.toLowerCase();
  switch (handler) {
    case contextMenuKey:
      return "segmentation.canvas.contextMenu";
    case spaceKey:
      return "segmentation.view.temporaryPan";
    case undoKey:
      return event.shiftKey ? "segmentation.edit.redo" : "segmentation.edit.undo";
    case redoKey:
      return "segmentation.edit.redo";
    case creationToolKey:
      return key === "q" ? "segmentation.drawing.quick" : "segmentation.drawing.polygon";
    case brushKey:
      return event.code === "Numpad1"
        ? "segmentation.brush.toggle"
        : key === "b"
          ? "segmentation.brush.paint"
          : key === "e"
            ? "segmentation.brush.erase"
            : key === "["
              ? "segmentation.brush.smaller"
              : "segmentation.brush.larger";
    case viewKey:
      if (key === "f" || key === "o") {
        return VIEW_COMMANDS[event.shiftKey ? `Shift+${key}` : key];
      }
      return VIEW_COMMANDS[key];
    case enterKey:
      return "segmentation.edit.toggle";
    case deleteKey:
      return "segmentation.edit.delete";
    case escapeKey:
      return "segmentation.edit.cancel";
    default:
      return undefined;
  }
}

/** The keybinding command an arrow key ran on the canvas, for the registry's shadow mode. */
function arrowCommand(c: CanvasContext, event: KeyEvent): string | undefined {
  if (c.ui.peekOriginal) {
    return "segmentation.view.peekHoldsArrows";
  }
  if (c.ui.space.current) {
    return "segmentation.view.arrowPan";
  }
  if (c.d.selectedEditable.length > 0) {
    return event.shiftKey ? "segmentation.vertex.nudgeLarge" : "segmentation.vertex.nudge";
  }
  return event.key === "ArrowUp" ? "segmentation.brush.larger" : "segmentation.brush.smaller";
}

/** Keyboard shortcuts of the canvas, for keys pressed on it (not inside dialogs or menus). */
export function handleKeyDown(c: CanvasContext, event: KeyEvent): void {
  if (
    !isSegmentationCanvasTarget(event.target) ||
    (event.target instanceof Element && event.target.closest("[role=dialog],[role=menu]"))
  ) {
    return;
  }
  for (const handler of KEY_HANDLERS) {
    if (handler(c, event)) {
      const command = handler === arrowKey ? arrowCommand(c, event) : legacyCommand(handler, event);
      if (command != undefined && event.defaultPrevented) {
        reportLegacyCommand(event.nativeEvent, command);
      }
      return;
    }
  }
}

/** Releasing Space ends the temporary pan; releasing O ends the original-image peek. */
export function handleKeyUp(c: CanvasContext, event: KeyEvent): void {
  if (!isSegmentationCanvasTarget(event.target)) {
    return;
  }
  if (event.key === " ") {
    consume(event);
    c.ui.space.current = false;
    c.ui.setSpaceHeld(false);
    if (c.ui.drag.current?.type === "pan" && c.ui.drag.current.temporarySpace) {
      cancelGesture(c.ui);
    }
  }
  if (event.key.toLowerCase() === "o") {
    c.ui.setPeekOriginal(false);
  }
}

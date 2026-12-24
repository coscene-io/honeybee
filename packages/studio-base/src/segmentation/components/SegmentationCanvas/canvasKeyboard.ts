// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { CommandHandler } from "@foxglove/studio-base/keybindings/types";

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

/**
 * The canvas' annotation commands (`segmentation/keybindings.ts` binds keys to them and says where
 * they apply). A command runs on the canvas the key was pressed in, or on the one being edited for
 * keys from the tree or the page body. It owns its key even when it has nothing to do (a locked
 * view, a held Space), so the key does not fall through to the app.
 */
type CanvasCommand = (c: CanvasContext, event: KeyboardEvent) => void;

/** The context-menu key opens the menu at the active vertex, else the viewport center. */
const contextMenu: CanvasCommand = (c) => {
  const bounds = c.ui.viewport.current?.getBoundingClientRect();
  if (c.d.navigationLocked || !bounds) {
    return;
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
};

/** Holding Space pans with the pointer; releasing it ends the pan. */
const temporaryPan: CanvasCommand = (c, event) => {
  if (!c.d.navigationLocked && !event.repeat) {
    cancelGesture(c.ui);
    c.ui.space.current = true;
    c.ui.setSpaceHeld(true);
  }
};

function endTemporaryPan(c: CanvasContext): void {
  c.ui.space.current = false;
  c.ui.setSpaceHeld(false);
  if (c.ui.drag.current?.type === "pan" && c.ui.drag.current.temporarySpace) {
    cancelGesture(c.ui);
  }
}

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
function history(c: CanvasContext, step: "undo" | "redo"): void {
  if (["running", "stopping"].includes(c.state.propagationStatus)) {
    return;
  }
  // A canvas locked only because another camera holds the draft still forwards to that draft.
  if (c.d.locked && !c.d.draftElsewhere) {
    return;
  }
  if (hasActiveEditGesture(c.ui.drag.current)) {
    if (step === "undo") {
      cancelGesture(c.ui);
    }
    return;
  }
  run(c, () => {
    if (step === "redo") {
      redoSegmentationEdit(c.store);
    } else {
      undoSegmentationEdit(c.store, c.host.session);
    }
  });
}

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

/** B / E pick the brush or the eraser; [ ] and ↓ ↑ resize it. Not in the middle of a stroke. */
const brush =
  (key: "b" | "e" | "[" | "]"): CanvasCommand =>
  (c) => {
    if (!canUseBrush(c)) {
      return;
    }
    if (key === "b" || key === "e") {
      c.ui.setBrush((current) => brushAfterKey(current, key));
    } else {
      setBrushRadiusByUser(c, brushAfterKey(c.ui.brush, key).radius);
    }
  };

/** Numpad 1 swaps the brush and the eraser; holding it swaps once. */
const toggleBrush: CanvasCommand = (c, event) => {
  if (canUseBrush(c) && !event.repeat) {
    c.ui.setBrush(brushToggled);
  }
};

/** View commands do nothing while the view is locked (propagation). */
const view =
  (action: (c: CanvasContext, event: KeyboardEvent) => void): CanvasCommand =>
  (c, event) => {
    if (!c.d.navigationLocked) {
      action(c, event);
    }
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

/** Enter finishes the drawing, else leaves edit mode (every change is staged), else enters it. */
const toggleEditing: CanvasCommand = (c) => {
  if (c.ui.peekOriginal) {
    return;
  }
  if (c.d.drawing) {
    finishDrawing(c);
  } else if (c.state.editing) {
    if (!c.d.locked) {
      run(c, () => {
        c.state.setEditing(false);
      });
      c.ui.setSelectedVertices([]);
    }
  } else {
    enterEditMode(c);
  }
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

/**
 * Delete / Backspace remove the newest draft point while drawing, else the selected vertices,
 * else the selected annotation on this frame (with a notice that says how to undo it).
 */
const deleteSelection: CanvasCommand = (c, event) => {
  const { drawing, selectedEditable } = c.d;
  if (drawing != undefined) {
    removeLastDraftPoint(c);
  } else if (!c.ui.panTool && !c.ui.peekOriginal && !c.ui.space.current) {
    if (c.state.editing && selectedEditable.length > 0) {
      removeVertices(c, selectedEditable, c.ui.preview);
    } else if (!event.repeat) {
      run(c, () => {
        const removed = deleteSelectedInCurrentFrame(c.store.getState());
        if (removed > 0) {
          c.ui.setNotice(c.t("deletedFrameAnnotations", { count: removed, undo: c.undoLabel }));
          dismissOnNextEdit(c);
        }
      });
    }
  }
};

/** Esc deselects vertices, else cancels the drawing and any quick-annotation request. */
const cancel: CanvasCommand = (c) => {
  const { ui } = c;
  if (ui.selectedVertices.length > 0 && !c.d.drawing) {
    ui.setSelectedVertices([]);
    return;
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
};

const doNothing: CanvasCommand = () => {};

/** Every annotation command, by id. Hold commands also end on release. */
export function canvasCommandHandlers(
  canvas: () => CanvasContext,
): Readonly<Record<string, CommandHandler>> {
  const command = (action: CanvasCommand): CommandHandler => ({
    run: (event) => {
      action(canvas(), event);
    },
  });
  return {
    "segmentation.canvas.contextMenu": command(contextMenu),
    "segmentation.view.temporaryPan": {
      run: (event) => {
        temporaryPan(canvas(), event);
      },
      up: () => {
        endTemporaryPan(canvas());
      },
    },
    "segmentation.edit.undo": command((c) => {
      history(c, "undo");
    }),
    "segmentation.edit.redo": command((c) => {
      history(c, "redo");
    }),
    "segmentation.drawing.polygon": command((c) => {
      switchTool(c, "polygon");
    }),
    "segmentation.drawing.quick": command((c) => {
      switchTool(c, "quick");
    }),
    "segmentation.brush.paint": command(brush("b")),
    "segmentation.brush.erase": command(brush("e")),
    "segmentation.brush.toggle": command(toggleBrush),
    "segmentation.brush.smaller": command(brush("[")),
    "segmentation.brush.larger": command(brush("]")),
    "segmentation.view.fit": command(view(fit)),
    "segmentation.view.fitSelection": command(view(fitSelection)),
    "segmentation.view.actualSize": command(
      view((c) => {
        zoomAt(c, c.ui.zoom / c.ui.screenScale);
      }),
    ),
    "segmentation.view.zoomIn": command(
      view((c) => {
        zoomAt(c, c.ui.zoom * 1.25);
      }),
    ),
    "segmentation.view.zoomOut": command(
      view((c) => {
        zoomAt(c, c.ui.zoom / 1.25);
      }),
    ),
    "segmentation.view.panTool": command(
      view((c) => {
        c.ui.setPanTool((value) => !value);
      }),
    ),
    "segmentation.showShortcuts": command(
      view((c) => {
        c.openShortcuts();
      }),
    ),
    "segmentation.view.peekOriginal": {
      run: (event) => {
        view((c) => {
          cancelGesture(c.ui);
          c.ui.setPeekOriginal(true);
        })(canvas(), event);
      },
      up: () => {
        canvas().ui.setPeekOriginal(false);
      },
    },
    "segmentation.view.toggleOriginal": command(
      view((c, event) => {
        cancelGesture(c.ui);
        if (!event.repeat) {
          c.store.getState().toggleOriginal();
        }
      }),
    ),
    // Selected points move directly; no separate "point editing" step is needed.
    "segmentation.vertex.nudge": command((c, event) => {
      nudge(c, event.key, 1);
    }),
    "segmentation.vertex.nudgeLarge": command((c, event) => {
      nudge(c, event.key, 10);
    }),
    "segmentation.view.arrowPan": command(
      view((c, event) => {
        panWithArrow(c, event.key);
      }),
    ),
    "segmentation.view.peekHoldsArrows": command(doNothing),
    "segmentation.edit.toggle": command(toggleEditing),
    "segmentation.edit.delete": command(deleteSelection),
    "segmentation.edit.cancel": command(cancel),
  };
}

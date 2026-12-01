// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { StoreApi } from "zustand";

import type { SegmentationSession } from "./runtime";
import type { SegmentationStore } from "./types";

/**
 * The unfinished draft of a drawing: its points live in the canvas that received them, not in the
 * store's history. That canvas publishes this while it holds at least one point.
 */
export type DraftHistory = {
  /** Removes the newest point. False when there is none left to remove. */
  undo: () => boolean;
};

type HistoryState = Pick<SegmentationStore, "drawing" | "stagedOperations" | "canRedo">;

/** Undo has something to act on: a drawing in progress, or staged commands. */
export function canUndoSegmentationEdit(state: HistoryState): boolean {
  return state.drawing != undefined || state.stagedOperations.length > 0;
}

/** Redo restores staged commands only, and never while a drawing is in progress. */
export function canRedoSegmentationEdit(state: HistoryState): boolean {
  return state.drawing == undefined && state.canRedo;
}

/**
 * Undo for every entry point (canvas keys, keys forwarded from the tree, app-bar and panel
 * buttons). While drawing it acts on the draft only: the newest point goes, and once no point is
 * left the drawing ends. The staged history, which may hold edits on other cameras, is untouched
 * until the drawing has ended. Outside a drawing it undoes one staged command.
 */
export function undoSegmentationEdit(
  store: StoreApi<SegmentationStore>,
  session: SegmentationSession,
): void {
  const state = store.getState();
  if (state.drawing != undefined) {
    if (session.getState().draftHistory?.undo() !== true) {
      state.cancelDrawing();
    }
    return;
  }
  if (state.stagedOperations.length > 0) {
    state.undo();
  }
}

/** Redo for every entry point. A drawing in progress keeps its draft: redo waits until it ends. */
export function redoSegmentationEdit(store: StoreApi<SegmentationStore>): void {
  const state = store.getState();
  if (canRedoSegmentationEdit(state)) {
    state.redo();
  }
}

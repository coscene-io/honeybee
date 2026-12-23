// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useId, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi } from "zustand";

import { pinnedFirst, togglePin } from "./treePins";
import type { TreePins } from "./treePins";
import { useTreeState } from "./treeState";
import type { TreeEnv } from "./treeState";
import { useTreeIndex } from "./useTreeIndex";
import type { TreeIndex } from "./useTreeIndex";
import { segmentationErrorText } from "../../errors";
import { useSegmentationHost } from "../../segmentationHostContext";
import type { SegmentationStore } from "../../types";

const emptyPins: ReadonlySet<string> = new Set();

/** Keep the ordered array stable across playback so instancesByClass can reuse its index. */
function usePinnedList<T extends { id: string }>(
  recordId: string | undefined,
  items: readonly T[] | undefined,
) {
  const [state, setState] = useState({ recordId, ids: emptyPins });
  const ids = state.recordId === recordId ? state.ids : emptyPins;
  const list = useMemo(() => pinnedFirst(items ?? [], ids), [items, ids]);
  // Forget stale pins even if the user returns to the record or undoes a deletion.
  if (state.recordId !== recordId || state.ids !== list.ids) {
    setState({ recordId, ids: list.ids });
  }
  const toggle = (id: string) => {
    setState((previous) => ({ recordId, ids: togglePin(previous.ids, id) }));
  };
  return { list, toggle };
}

export type TreeShell = {
  env: TreeEnv;
  hintId: string;
  collapsed: string[];
  setCollapsed: Dispatch<SetStateAction<string[]>>;
  /** Temporary pins of the open record (memory only). */
  pins: TreePins;
  togglePinned: (type: "class" | "instance", id: string) => void;
  setSelecting: Dispatch<SetStateAction<boolean>>;
  error: string | undefined;
  setError: (message: string | undefined) => void;
  treeFrameIds: string[];
  cameraOrder: string[];
  overview: boolean;
  index: TreeIndex["index"];
};

/** The tree's state, derived data and the environment its commands read. */
export function useTreeShell({
  store,
  disabled,
  editLocked = false,
}: {
  store: StoreApi<SegmentationStore>;
  disabled: boolean;
  editLocked?: boolean;
}): TreeShell {
  const { t } = useTranslation("segmentation");
  const host = useSegmentationHost();
  const state = useTreeState(store);
  const { document, index, surfaces, treeFrameIds, cameraOrder, overview, selection, contextKey } =
    useTreeIndex(state);
  const hintId = useId();
  const hardLocked = disabled || ["running", "stopping"].includes(state.propagationStatus);
  const locked = hardLocked || editLocked;
  const [selecting, setSelecting] = useState(false);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const recordId = document?.record.id;
  const classes = usePinnedList(recordId, document?.classes);
  const instances = usePinnedList(recordId, document?.instances);
  const [error, setError] = useState<string>();
  const env: TreeEnv = {
    store,
    host,
    state,
    document,
    surfaces,
    selection,
    selecting,
    disabled,
    hardLocked,
    editLocked,
    locked,
    contextKey,
    t,
    setError,
    run: (action, options) => {
      if (hardLocked || (editLocked && options?.allowWhileImagePending !== true)) {
        return;
      }
      try {
        state.runTransaction("opLabelEditTree", action);
        setError(undefined);
      } catch (err) {
        setError(segmentationErrorText(err));
      }
    },
  };
  return {
    env,
    hintId,
    collapsed,
    setCollapsed,
    pins: { classes: classes.list, instances: instances.list },
    togglePinned: (type, id) => {
      (type === "class" ? classes : instances).toggle(id);
    },
    setSelecting,
    error,
    setError,
    treeFrameIds,
    cameraOrder,
    overview,
    index,
  };
}

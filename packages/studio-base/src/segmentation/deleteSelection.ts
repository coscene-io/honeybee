// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { compactSelection } from "./editorTree";
import { frameOfKey } from "./frameWindows";
import { polygonsOf, summaryHasGeometry } from "./maskGeometry";
import { frameInstanceKey } from "./service";
import type { SegmentationDocument, SegmentationNodeRef, SegmentationStore } from "./types";

/** Keys of every annotation (loaded, summarized or unreadable) on `frameIds`. */
export function frameAnnotationKeys(
  document: SegmentationDocument,
  frameIds: ReadonlySet<string>,
): string[] {
  return [
    ...new Set([
      ...Object.keys(document.annotations),
      ...Object.entries(document.annotationSummaries)
        .filter(([, summary]) => summaryHasGeometry(summary))
        .map(([key]) => key),
      ...Object.keys(document.unreadableObservations ?? {}),
    ]),
  ].filter((key) => frameIds.has(frameOfKey(key)));
}

type DeleteTarget = { polygons: string[]; instances: string[] };

/**
 * What the Delete key removes on `frameId`: the tree selection, else the focused node. Polygons
 * go one by one; classes and instances lose only their annotation on this frame, as with the
 * tree's "current frame" scope. Nodes with nothing on the frame are left out.
 */
export function selectedDeleteTarget(
  document: SegmentationDocument,
  selection: readonly SegmentationNodeRef[],
  focus: SegmentationNodeRef | undefined,
  frameId: string | undefined,
): DeleteTarget {
  const nodes = selection.length > 0 ? [...selection] : focus ? [focus] : [];
  if (frameId == undefined || nodes.length === 0) {
    return { polygons: [], instances: [] };
  }
  const compact = compactSelection(document, nodes);
  const instanceIds = [
    ...compact.instances,
    ...document.instances
      .filter((instance) => compact.classes.includes(instance.classId))
      .map((instance) => instance.id),
  ];
  const onFrame = (instanceId: string) => {
    const key = frameInstanceKey(frameId, instanceId);
    return (
      document.annotations[key] != undefined ||
      summaryHasGeometry(document.annotationSummaries[key]) ||
      document.unreadableObservations?.[key] != undefined
    );
  };
  const framePolygons = new Set(
    Object.values(document.annotations)
      .filter((annotation) => annotation.frameId === frameId)
      .flatMap((annotation) => polygonsOf(annotation).map((polygon) => polygon.id)),
  );
  return {
    polygons: compact.polygons.filter((id) => framePolygons.has(id)),
    instances: instanceIds.filter(onFrame),
  };
}

/** Deletes the selection's annotations on the current frame as one undo step. */
export function deleteSelectedInCurrentFrame(
  state: Pick<
    SegmentationStore,
    | "document"
    | "selection"
    | "focus"
    | "currentFrameId"
    | "deletePolygon"
    | "deleteInstance"
    | "runTransaction"
    | "setSelection"
  >,
): boolean {
  if (!state.document) {
    return false;
  }
  const target = selectedDeleteTarget(
    state.document,
    state.selection,
    state.focus,
    state.currentFrameId,
  );
  if (target.polygons.length === 0 && target.instances.length === 0) {
    return false;
  }
  state.runTransaction("opLabelDelete", () => {
    for (const id of target.polygons) {
      state.deletePolygon(id);
    }
    for (const id of target.instances) {
      state.deleteInstance(id, "frame");
    }
  });
  state.setSelection([]);
  return true;
}

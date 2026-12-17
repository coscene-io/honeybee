// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { compactSelection } from "./editorTree";
import { polygonsOf, summaryHasGeometry } from "./maskGeometry";
import { frameInstanceKey } from "./service";
import type { SegmentationDocument, SegmentationNodeRef, SegmentationStore } from "./types";

type DeleteTarget = { polygons: string[]; instances: string[] };

/**
 * What the Delete key removes on `frameId`: the selected nodes, and nothing else. Focus is not a
 * fallback: once a delete clears the selection, pressing Delete again must not widen to the
 * focused class or instance. Polygons
 * go one by one; classes and instances lose only their annotation on this frame, as with the
 * tree's "current frame" scope. Nodes with nothing on the frame are left out.
 */
export function selectedDeleteTarget(
  document: SegmentationDocument,
  selection: readonly SegmentationNodeRef[],
  frameId: string | undefined,
): DeleteTarget {
  if (frameId == undefined || selection.length === 0) {
    return { polygons: [], instances: [] };
  }
  const compact = compactSelection(document, [...selection]);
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

/**
 * Deletes the selection's annotations on the current frame as one undo step. Returns how many
 * polygons and instance observations it removed (0 when there was nothing to delete).
 */
export function deleteSelectedInCurrentFrame(
  state: Pick<
    SegmentationStore,
    | "document"
    | "selection"
    | "currentFrameId"
    | "deletePolygon"
    | "deleteInstance"
    | "runTransaction"
    | "setSelection"
  >,
): number {
  if (!state.document) {
    return 0;
  }
  const target = selectedDeleteTarget(state.document, state.selection, state.currentFrameId);
  if (target.polygons.length === 0 && target.instances.length === 0) {
    return 0;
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
  return target.polygons.length + target.instances.length;
}

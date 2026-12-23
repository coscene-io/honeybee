// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { WindowedView } from "@foxglove/studio-base/components/Events/WindowedList";

import type { DeleteScope, TreeDialog } from "./treeTypes";
import { canDropNode, compactSelection, nodeInstances, polygonInstance } from "../../editorTree";
import { polygonsOf, summaryHasGeometry } from "../../maskGeometry";
import type { SegmentationSurface } from "../../runtime";
import { frameInstanceKey } from "../../service";
import type { SegmentationDocument, SegmentationFrame, SegmentationNodeRef } from "../../types";

/** Instance and class merges need service support; polygons can always move between instances. */
export function canMergeNodes(
  nodes: readonly SegmentationNodeRef[],
  support: { supportsInstanceMerge: boolean },
): boolean {
  return (
    nodes.length > 0 &&
    (support.supportsInstanceMerge || nodes.every((node) => node.type === "polygon"))
  );
}

export function nodeExists(document: SegmentationDocument, node: SegmentationNodeRef): boolean {
  if (node.type === "class") {
    return document.classes.some((item) => item.id === node.id);
  }
  if (node.type === "instance") {
    return document.instances.some((item) => item.id === node.id);
  }
  return Object.values(document.annotations).some((annotation) =>
    polygonsOf(annotation).some((polygon) => polygon.id === node.id),
  );
}

/**
 * The frames the tree lists: every camera surface of an open session (or the preview frames),
 * else the current frame alone. One frame per camera, in the given camera order: panels
 * publish their frames in whatever order their effects run, and the tree's rows must not
 * reorder (or share a key) when that order changes from one frame to the next.
 */
export function treeFrameIdsOf(input: {
  sessionOpen: boolean;
  surfaces: Record<string, Pick<SegmentationSurface, "frameId">>;
  previewFrames: Record<string, string | undefined>;
  frameById: ReadonlyMap<string, SegmentationFrame> | undefined;
  currentFrameId: string | undefined;
  /** Video ids in the tree's camera order (see `cameraOrderOf`); others sort last, by id. */
  videoOrder?: readonly string[];
}): string[] {
  const { sessionOpen, surfaces, previewFrames, frameById, currentFrameId } = input;
  const published = [
    ...new Set(
      (sessionOpen
        ? Object.values(surfaces).map((surface) => surface.frameId)
        : Object.values(previewFrames)
      ).filter((id): id is string => id != undefined),
    ),
  ].filter((id) => frameById?.has(id) === true);
  const listed = oneFramePerCamera(published, frameById, currentFrameId, input.videoOrder);
  if (listed.length > 0) {
    return listed;
  }
  if (!sessionOpen && Object.keys(previewFrames).length > 0) {
    return [];
  }
  return currentFrameId ? [currentFrameId] : [];
}

function oneFramePerCamera(
  ids: readonly string[],
  frameById: ReadonlyMap<string, SegmentationFrame> | undefined,
  currentFrameId: string | undefined,
  videoOrder: readonly string[] = [],
): string[] {
  const cameraOf = (id: string) => frameById?.get(id)?.videoId ?? id;
  const byCamera = new Map<string, string>();
  for (const id of ids) {
    const camera = cameraOf(id);
    // Two panels on one camera: the edited (current) frame wins, else the first published.
    if (!byCamera.has(camera) || id === currentFrameId) {
      byCamera.set(camera, id);
    }
  }
  const rank = (camera: string) => {
    const position = videoOrder.indexOf(camera);
    return position === -1 ? videoOrder.length : position;
  };
  return [...byCamera.entries()]
    .sort(([a], [b]) => (rank(a) !== rank(b) ? rank(a) - rank(b) : a < b ? -1 : a > b ? 1 : 0))
    .map(([, id]) => id);
}

/** Everything a dialog acts on, whatever its kind. */
export function dialogNodesOf(dialog: TreeDialog | undefined): SegmentationNodeRef[] {
  if (!dialog) {
    return [];
  }
  if (dialog.type === "delete-class") {
    return [{ type: "class", id: dialog.id }];
  }
  return dialog.type === "merge" || dialog.type === "delete" ? dialog.nodes : [dialog.node];
}

/** Instances a delete or merge touches, directly, through polygons, or through their class. */
export function affectedInstancesOf(
  document: SegmentationDocument,
  affected: ReturnType<typeof compactSelection>,
): string[] {
  return [
    ...new Set([
      ...affected.instances,
      ...affected.polygons.flatMap((id) => {
        const owner = polygonInstance(document, id);
        return owner ? [owner] : [];
      }),
      ...document.instances
        .filter((instance) => affected.classes.includes(instance.classId))
        .map((instance) => instance.id),
    ]),
  ];
}

/** Instance ids a set of nodes stands for: its instances plus those of its classes. */
export function instancesOfCompact(
  document: SegmentationDocument,
  compact: ReturnType<typeof compactSelection>,
): string[] {
  return [
    ...compact.instances,
    ...document.instances
      .filter((instance) => compact.classes.includes(instance.classId))
      .map((instance) => instance.id),
  ];
}

/** The instance merges and polygon merges one merge into `targetInstanceId` needs. */
export function mergePlan(
  document: SegmentationDocument,
  nodes: SegmentationNodeRef[],
  targetInstanceId: string,
): { instances: string[]; polygons: string[] } {
  const compact = compactSelection(document, nodes);
  return {
    instances: instancesOfCompact(document, compact).filter((id) => id !== targetInstanceId),
    polygons: compact.polygons.filter((id) => polygonInstance(document, id) !== targetInstanceId),
  };
}

/** Instances a merge dialog may merge into: not the sources, and reachable by the dragged node. */
export function mergeTargetsOf(
  document: SegmentationDocument | undefined,
  dialog: TreeDialog | undefined,
  dragSource: SegmentationNodeRef | undefined,
  focus: SegmentationNodeRef | undefined,
): SegmentationDocument["instances"] {
  if (!document || dialog?.type !== "merge") {
    return [];
  }
  return document.instances.filter(
    (instance) =>
      !dialog.nodes.some((node) => node.type === "instance" && node.id === instance.id) &&
      (!dragSource ||
        canDropNode(document, dragSource, { type: "instance", id: instance.id }, focus)),
  );
}

/** The class a node belongs to (the node itself for a class). */
export function classOfNode(
  document: SegmentationDocument,
  node: SegmentationNodeRef,
): string | undefined {
  return node.type === "class"
    ? node.id
    : document.instances.find((instance) => instance.id === nodeInstances(document, node)[0])
        ?.classId;
}

/** Classes a move dialog offers: not the current one, and reachable by the dragged node. */
export function moveTargetsOf(
  document: SegmentationDocument,
  node: SegmentationNodeRef,
  dragSource: SegmentationNodeRef | undefined,
  focus: SegmentationNodeRef | undefined,
): SegmentationDocument["classes"] {
  return document.classes.filter(
    (category) =>
      classOfNode(document, node) !== category.id &&
      (!dragSource || canDropNode(document, dragSource, { type: "class", id: category.id }, focus)),
  );
}

/** Whether the dialog's targets still exist in the (possibly replaced) document. */
export function dialogStillValid(
  document: SegmentationDocument,
  dialog: TreeDialog,
  nodes: readonly SegmentationNodeRef[],
  target: string,
): boolean {
  return (
    nodes.every((node) => nodeExists(document, node)) &&
    !(dialog.type === "merge" && !nodeExists(document, { type: "instance", id: target })) &&
    !(dialog.type === "move" && !nodeExists(document, { type: "class", id: target }))
  );
}

export type DialogTitleKey =
  | "renameClass"
  | "renameInstance"
  | "mergeIntoInstanceTitle"
  | "moveClassTitle"
  | "deleteClassAllInstances"
  | "deleteSelectedAnnotations";

export function dialogTitleKey(dialog: TreeDialog | undefined): DialogTitleKey {
  switch (dialog?.type) {
    case "rename":
      return dialog.node.type === "class" ? "renameClass" : "renameInstance";
    case "merge":
      return "mergeIntoInstanceTitle";
    case "move":
      return "moveClassTitle";
    case "delete-class":
      return "deleteClassAllInstances";
    default:
      return "deleteSelectedAnnotations";
  }
}

/** Indentation and level guide lines for a row at `level` (1 = no indentation). */
export function indentStyle(level: number, guideColor: string): React.CSSProperties | undefined {
  if (level <= 1) {
    return undefined;
  }
  const depths = Array.from({ length: level - 1 }, (_, depth) => depth);
  return {
    paddingLeft: 25 * (level - 1),
    backgroundRepeat: "no-repeat",
    backgroundSize: "1px 100%",
    backgroundPosition: depths.map((depth) => `${12 + 25 * depth}px 0`).join(", "),
    backgroundImage: depths.map(() => `linear-gradient(${guideColor}, ${guideColor})`).join(", "),
  };
}

type PinnableRow = { classRow: number; instanceRow?: number };

/** The class and instance rows owning the first visible row, which stay pinned while scrolled. */
export function pinnedRowsOf(rows: readonly PinnableRow[], view: WindowedView): number[] {
  const pinned: number[] = [];
  const { scrollOffset, offsetOf } = view;
  if (scrollOffset <= 0 || rows.length === 0) {
    return pinned;
  }
  let firstVisible = Math.min(view.startIndex, rows.length - 1);
  while (firstVisible < rows.length - 1 && offsetOf(firstVisible + 1) <= scrollOffset) {
    firstVisible++;
  }
  const owner = rows[firstVisible]!;
  if (offsetOf(owner.classRow) < scrollOffset) {
    pinned.push(owner.classRow);
  }
  const classHeight = offsetOf(owner.classRow + 1) - offsetOf(owner.classRow);
  if (owner.instanceRow != undefined && offsetOf(owner.instanceRow) < scrollOffset + classHeight) {
    pinned.push(owner.instanceRow);
  }
  return pinned;
}

/** One character per frame around the current one: `.` outside the video, `1` present, `0` absent. */
export function presenceCellsOf(
  currentIndex: number,
  frameAt: (index: number) => { id: string } | undefined,
  hasGeometry: (frameId: string) => boolean,
): string {
  return Array.from({ length: 41 }, (_, cell) => {
    const adjacent = frameAt(currentIndex + cell - 20);
    if (!adjacent) {
      return ".";
    }
    return hasGeometry(adjacent.id) ? "1" : "0";
  }).join("");
}

export type DisabledReasonKey =
  | "classHasNoInstances"
  | "errorInstanceMergeUnsupported"
  | "mergeNeedsAnotherInstance"
  | "noAnnotationInCurrentFrame"
  | "noOtherClassToMoveTo"
  | "selectBeforeEdit"
  | "selectItemsToDelete"
  | "selectItemsToMerge"
  | "selectedClassesHaveNoInstances"
  | "waitingForImage";

export type ActionAvailability = {
  disabled: boolean;
  /** Translation key explaining why the action is disabled (omitted when hard-locked). */
  reasonKey?: DisabledReasonKey;
};

/** Whether an instance has any annotation (geometry, summary, or unreadable entry) on `frameId`. */
export function instanceHasAnnotationInFrame(
  document: SegmentationDocument,
  instanceId: string,
  frameId: string | undefined,
): boolean {
  if (frameId == undefined) {
    return false;
  }
  const key = frameInstanceKey(frameId, instanceId);
  return (
    document.annotations[key] != undefined ||
    summaryHasGeometry(document.annotationSummaries[key]) ||
    document.unreadableObservations?.[key] != undefined
  );
}

/** Whether deleting `nodes` in the current frame would actually remove anything. */
export function nodesHaveCurrentFrameAnnotation(
  document: SegmentationDocument,
  nodes: readonly SegmentationNodeRef[],
  frameId: string | undefined,
): boolean {
  const compact = compactSelection(document, [...nodes]);
  if (compact.polygons.length > 0) {
    return true;
  }
  return instancesOfCompact(document, compact).some((id) =>
    instanceHasAnnotationInFrame(document, id, frameId),
  );
}

/** Whether confirming `dialog` touches current-frame geometry and thus waits for the frame image. */
export function dialogRequiresImage(
  document: SegmentationDocument | undefined,
  dialog: TreeDialog | undefined,
  scope: DeleteScope,
): boolean {
  if (!document || !dialog) {
    return false;
  }
  if (dialog.type === "merge") {
    return compactSelection(document, dialog.nodes).polygons.length > 0;
  }
  if (dialog.type === "delete") {
    return scope !== "all" || compactSelection(document, dialog.nodes).polygons.length > 0;
  }
  return false;
}

/** Default scope when opening a delete dialog for `nodes` from the toolbar. */
export function defaultDeleteScope(input: {
  document: SegmentationDocument | undefined;
  nodes: readonly SegmentationNodeRef[];
  frameId: string | undefined;
  editLocked: boolean;
}): "frame" | "all" {
  const { document, nodes, frameId, editLocked } = input;
  if (!document) {
    return "frame";
  }
  const compact = compactSelection(document, [...nodes]);
  if (compact.polygons.length > 0 && instancesOfCompact(document, compact).length === 0) {
    return "frame";
  }
  return editLocked || !nodesHaveCurrentFrameAnnotation(document, nodes, frameId) ? "all" : "frame";
}

/** Whether the "Current frame" option in a delete dialog is semantically valid. */
export function deleteFrameScopeAvailability(input: {
  document: SegmentationDocument | undefined;
  nodes: readonly SegmentationNodeRef[];
  frameId: string | undefined;
  editLocked: boolean;
}): ActionAvailability {
  const { document, nodes, frameId, editLocked } = input;
  if (!document || !nodesHaveCurrentFrameAnnotation(document, nodes, frameId)) {
    return { disabled: true, reasonKey: "noAnnotationInCurrentFrame" };
  }
  if (editLocked) {
    return { disabled: true, reasonKey: "waitingForImage" };
  }
  return { disabled: false };
}

export type ToolbarAvailability = {
  newAction: ActionAvailability;
  mergeAction: ActionAvailability;
  deleteAction: ActionAvailability;
  /** Deleting the annotations of several frames; needs a current frame, not a selection. */
  deleteFramesAction: ActionAvailability;
  editAction: ActionAvailability;
};

/** Availability and disabled reasons for the tree toolbar's action buttons. */
export function toolbarActionAvailability(input: {
  document: SegmentationDocument | undefined;
  selection: readonly SegmentationNodeRef[];
  hasFocus: boolean;
  editing: boolean;
  creating: boolean;
  supportsInstanceMerge: boolean;
  hardLocked: boolean;
  editLocked: boolean;
  /** The frame the user is on; without one there is no span to delete. */
  currentFrameId?: string | undefined;
}): ToolbarAvailability {
  const {
    document,
    selection,
    hasFocus,
    editing,
    creating,
    supportsInstanceMerge,
    hardLocked,
    editLocked,
    currentFrameId,
  } = input;

  const newAction: ActionAvailability =
    hardLocked || !document || creating
      ? { disabled: true }
      : editLocked
        ? { disabled: true, reasonKey: "waitingForImage" }
        : { disabled: false };

  let mergeAction: ActionAvailability;
  if (hardLocked || !document) {
    mergeAction = { disabled: true };
  } else if (selection.length === 0) {
    mergeAction = { disabled: true, reasonKey: "selectItemsToMerge" };
  } else if (!canMergeNodes(selection, { supportsInstanceMerge })) {
    mergeAction = { disabled: true, reasonKey: "errorInstanceMergeUnsupported" };
  } else {
    const compact = compactSelection(document, [...selection]);
    const sourceInstances = instancesOfCompact(document, compact);
    if (compact.polygons.length === 0 && sourceInstances.length === 0) {
      mergeAction = { disabled: true, reasonKey: "selectedClassesHaveNoInstances" };
    } else if (compact.polygons.length > 0 && editLocked) {
      mergeAction = { disabled: true, reasonKey: "waitingForImage" };
    } else {
      const nodes = [...selection];
      const hasEffectiveTarget = mergeTargetsOf(
        document,
        { type: "merge", nodes },
        undefined,
        undefined,
      ).some((target) => {
        const plan = mergePlan(document, nodes, target.id);
        return plan.instances.length > 0 || plan.polygons.length > 0;
      });
      mergeAction = hasEffectiveTarget
        ? { disabled: false }
        : { disabled: true, reasonKey: "mergeNeedsAnotherInstance" };
    }
  }

  let deleteAction: ActionAvailability;
  if (hardLocked || !document) {
    deleteAction = { disabled: true };
  } else if (selection.length === 0) {
    deleteAction = { disabled: true, reasonKey: "selectItemsToDelete" };
  } else {
    const compact = compactSelection(document, [...selection]);
    const sourceInstances = instancesOfCompact(document, compact);
    if (compact.polygons.length === 0 && sourceInstances.length === 0) {
      deleteAction = { disabled: true, reasonKey: "selectedClassesHaveNoInstances" };
    } else if (compact.polygons.length > 0 && sourceInstances.length === 0 && editLocked) {
      deleteAction = { disabled: true, reasonKey: "waitingForImage" };
    } else {
      deleteAction = { disabled: false };
    }
  }

  let editAction: ActionAvailability;
  if (hardLocked) {
    editAction = { disabled: true };
  } else if (editing) {
    // Exiting edit mode never depends on the frame image.
    editAction = { disabled: false };
  } else if (!hasFocus) {
    editAction = { disabled: true, reasonKey: "selectBeforeEdit" };
  } else if (editLocked) {
    editAction = { disabled: true, reasonKey: "waitingForImage" };
  } else {
    editAction = { disabled: false };
  }

  // Like deleting an instance in all frames, this touches no frame image, so it stays available
  // while the edited camera waits for its picture.
  const deleteFramesAction: ActionAvailability =
    hardLocked || !document || currentFrameId == undefined
      ? { disabled: true }
      : { disabled: false };

  return { newAction, mergeAction, deleteAction, deleteFramesAction, editAction };
}

export type ContextMenuAvailability = {
  isFocused: boolean;
  showMerge: boolean;
  merge: ActionAvailability;
  move: ActionAvailability;
  drawAnother: ActionAvailability;
  deleteCurrentFrame: ActionAvailability;
  deleteAllFrames: ActionAvailability;
  deleteAllInstances: ActionAvailability;
  deleteClass: ActionAvailability;
  deletePolygon: ActionAvailability;
};

/** Per-item availability and disabled reasons for a tree node's `⋮` / right-click menu. */
export function contextMenuAvailability(input: {
  document: SegmentationDocument | undefined;
  node: SegmentationNodeRef;
  focus: SegmentationNodeRef | undefined;
  currentFrameId: string | undefined;
  supportsInstanceMerge: boolean;
  editLocked: boolean;
}): ContextMenuAvailability {
  const { document, node, focus, currentFrameId, supportsInstanceMerge, editLocked } = input;
  const isFocused = focus?.type === node.type && focus.id === node.id;
  const showMerge = canMergeNodes([node], { supportsInstanceMerge });
  const classEmpty =
    node.type === "class" && (!document || nodeInstances(document, node).length === 0);

  const merge: ActionAvailability = classEmpty
    ? { disabled: true, reasonKey: "classHasNoInstances" }
    : node.type === "polygon" && editLocked
      ? { disabled: true, reasonKey: "waitingForImage" }
      : { disabled: false };

  const move: ActionAvailability = classEmpty
    ? { disabled: true, reasonKey: "classHasNoInstances" }
    : !document || moveTargetsOf(document, node, undefined, undefined).length === 0
      ? { disabled: true, reasonKey: "noOtherClassToMoveTo" }
      : { disabled: false };

  const drawAnother: ActionAvailability = editLocked
    ? { disabled: true, reasonKey: "waitingForImage" }
    : { disabled: false };

  const deleteCurrentFrame: ActionAvailability =
    node.type !== "instance" ||
    !document ||
    !instanceHasAnnotationInFrame(document, node.id, currentFrameId)
      ? { disabled: true, reasonKey: "noAnnotationInCurrentFrame" }
      : editLocked
        ? { disabled: true, reasonKey: "waitingForImage" }
        : { disabled: false };

  const deleteAllInstances: ActionAvailability = classEmpty
    ? { disabled: true, reasonKey: "classHasNoInstances" }
    : { disabled: false };

  const deletePolygon: ActionAvailability = editLocked
    ? { disabled: true, reasonKey: "waitingForImage" }
    : { disabled: false };

  return {
    isFocused,
    showMerge,
    merge,
    move,
    drawAnother,
    deleteCurrentFrame,
    deleteAllFrames: { disabled: false },
    deleteAllInstances,
    deleteClass: { disabled: false },
    deletePolygon,
  };
}

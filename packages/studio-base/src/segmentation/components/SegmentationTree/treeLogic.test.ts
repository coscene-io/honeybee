// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  affectedInstancesOf,
  canMergeNodes,
  classOfNode,
  contextMenuAvailability,
  defaultDeleteScope,
  deleteFrameScopeAvailability,
  dialogNodesOf,
  dialogRequiresImage,
  dialogStillValid,
  dialogTitleKey,
  indentStyle,
  instanceHasAnnotationInFrame,
  mergePlan,
  mergeTargetsOf,
  moveTargetsOf,
  nodeExists,
  nodesHaveCurrentFrameAnnotation,
  pinnedRowsOf,
  presenceCellsOf,
  toolbarActionAvailability,
  treeFrameIdsOf,
} from "./treeLogic";
import type { TreeDialog } from "./treeTypes";
import { frameInstanceKey } from "../../service";
import { createSeedDocument } from "../../testing/mockService";
import type { SegmentationDocument, SegmentationFrame } from "../../types";

const document: SegmentationDocument = {
  ...createSeedDocument(),
  annotationSummaries: {},
  record: { id: "r", name: "record" },
  videos: [],
  frames: [],
  classes: [
    { id: "a", name: "A", color: "red" },
    { id: "b", name: "B", color: "blue" },
  ],
  instances: [
    { id: "i", classId: "a", name: "I" },
    { id: "j", classId: "a", name: "J" },
    { id: "k", classId: "b", name: "K" },
  ],
  annotations: {
    f: { frameId: "f", instanceId: "i", kind: "polygons", polygons: [{ id: "p", points: [] }] },
  },
};

const frame = (id: string) => ({ id }) as SegmentationFrame;

describe("tree frame listing", () => {
  const frameById = new Map([frame("f1"), frame("f2")].map((item) => [item.id, item]));

  it("lists the surfaces' frames of an open session, deduplicated and known", () => {
    expect(
      treeFrameIdsOf({
        sessionOpen: true,
        surfaces: { p1: { frameId: "f1" }, p2: { frameId: "f1" }, p3: { frameId: "gone" }, p4: {} },
        previewFrames: {},
        frameById,
        currentFrameId: "f2",
      }),
    ).toEqual(["f1"]);
  });

  it("orders cameras by the document, whatever order the panels published them in", () => {
    const camera = (id: string, videoId: string) => ({ id, videoId }) as SegmentationFrame;
    const frames = new Map(
      [camera("head-1", "head"), camera("head-2", "head"), camera("wrist-1", "wrist")].map(
        (item) => [item.id, item],
      ),
    );
    const list = (previewFrames: Record<string, string>, currentFrameId?: string) =>
      treeFrameIdsOf({
        sessionOpen: false,
        surfaces: {},
        previewFrames,
        frameById: frames,
        currentFrameId,
        videoOrder: ["head", "wrist"],
      });
    // A panel re-publishing its frame moves to the end of the record: the rows must not swap.
    expect(list({ head: "head-1", wrist: "wrist-1" })).toEqual(["head-1", "wrist-1"]);
    expect(list({ wrist: "wrist-1", head: "head-2" })).toEqual(["head-2", "wrist-1"]);
    // Two panels on one camera list it once (row keys are per camera), the current frame first.
    expect(list({ a: "head-1", b: "head-2", wrist: "wrist-1" })).toEqual(["head-1", "wrist-1"]);
    expect(list({ a: "head-1", b: "head-2", wrist: "wrist-1" }, "head-2")).toEqual([
      "head-2",
      "wrist-1",
    ]);
  });

  it("lists the preview frames while no session is open", () => {
    expect(
      treeFrameIdsOf({
        sessionOpen: false,
        surfaces: {},
        previewFrames: { camera: "f2", other: undefined },
        frameById,
        currentFrameId: "f1",
      }),
    ).toEqual(["f2"]);
  });

  it("lists nothing for a preview whose frames are unknown, else the current frame", () => {
    const base = { surfaces: {}, frameById, currentFrameId: "f1" };
    expect(
      treeFrameIdsOf({ ...base, sessionOpen: false, previewFrames: { camera: "gone" } }),
    ).toEqual([]);
    expect(treeFrameIdsOf({ ...base, sessionOpen: false, previewFrames: {} })).toEqual(["f1"]);
    expect(
      treeFrameIdsOf({
        ...base,
        sessionOpen: true,
        surfaces: {},
        previewFrames: {},
        currentFrameId: undefined,
      }),
    ).toEqual([]);
  });
});

describe("tree dialogs", () => {
  const merge: TreeDialog = { type: "merge", nodes: [{ type: "instance", id: "i" }] };

  it("names the nodes a dialog acts on", () => {
    expect(dialogNodesOf(undefined)).toEqual([]);
    expect(dialogNodesOf({ type: "delete-class", id: "a" })).toEqual([{ type: "class", id: "a" }]);
    expect(dialogNodesOf(merge)).toEqual([{ type: "instance", id: "i" }]);
    expect(dialogNodesOf({ type: "rename", node: { type: "class", id: "b" } })).toEqual([
      { type: "class", id: "b" },
    ]);
  });

  it("picks the dialog title", () => {
    expect(dialogTitleKey({ type: "rename", node: { type: "class", id: "a" } })).toBe(
      "renameClass",
    );
    expect(dialogTitleKey({ type: "rename", node: { type: "instance", id: "i" } })).toBe(
      "renameInstance",
    );
    expect(dialogTitleKey(merge)).toBe("mergeIntoInstanceTitle");
    expect(dialogTitleKey({ type: "move", node: { type: "instance", id: "i" } })).toBe(
      "moveClassTitle",
    );
    expect(dialogTitleKey({ type: "delete-class", id: "a" })).toBe("deleteClassAllInstances");
    expect(dialogTitleKey(undefined)).toBe("deleteSelectedAnnotations");
  });

  it("offers every other instance as a merge target, and other classes as move targets", () => {
    expect(mergeTargetsOf(document, merge, undefined, undefined).map((item) => item.id)).toEqual([
      "j",
      "k",
    ]);
    expect(mergeTargetsOf(document, undefined, undefined, undefined)).toEqual([]);
    expect(
      moveTargetsOf(document, { type: "instance", id: "i" }, undefined, undefined).map(
        (item) => item.id,
      ),
    ).toEqual(["b"]);
  });

  it("rejects a dialog whose targets vanished", () => {
    const move: TreeDialog = { type: "move", node: { type: "instance", id: "i" } };
    expect(dialogStillValid(document, move, [{ type: "instance", id: "i" }], "b")).toBe(true);
    expect(dialogStillValid(document, move, [{ type: "instance", id: "i" }], "zzz")).toBe(false);
    expect(dialogStillValid(document, merge, [{ type: "instance", id: "gone" }], "j")).toBe(false);
    expect(dialogStillValid(document, merge, [{ type: "instance", id: "i" }], "gone")).toBe(false);
  });

  it("collects the instances a delete touches through polygons and classes", () => {
    const compact = { classes: ["b"], instances: [], polygons: ["p"] };
    expect(affectedInstancesOf(document, compact).sort()).toEqual(["i", "k"]);
  });
});

describe("node helpers", () => {
  it("tells whether a node still exists", () => {
    expect(nodeExists(document, { type: "class", id: "a" })).toBe(true);
    expect(nodeExists(document, { type: "class", id: "z" })).toBe(false);
    expect(nodeExists(document, { type: "instance", id: "k" })).toBe(true);
    expect(nodeExists(document, { type: "polygon", id: "p" })).toBe(true);
    expect(nodeExists(document, { type: "polygon", id: "q" })).toBe(false);
  });

  it("finds the class of a node", () => {
    expect(classOfNode(document, { type: "class", id: "b" })).toBe("b");
    expect(classOfNode(document, { type: "instance", id: "k" })).toBe("b");
  });

  it("requires service support to merge instances but not polygons", () => {
    const instance = [{ type: "instance", id: "i" } as const];
    const polygon = [{ type: "polygon", id: "p" } as const];
    expect(canMergeNodes(instance, { supportsInstanceMerge: false })).toBe(false);
    expect(canMergeNodes(instance, { supportsInstanceMerge: true })).toBe(true);
    expect(canMergeNodes(polygon, { supportsInstanceMerge: false })).toBe(true);
    expect(canMergeNodes([], { supportsInstanceMerge: true })).toBe(false);
  });

  it("plans a merge, leaving out the target itself", () => {
    expect(
      mergePlan(
        document,
        [
          { type: "class", id: "a" },
          { type: "polygon", id: "p" },
        ],
        "i",
      ),
    ).toEqual({ instances: ["j"], polygons: [] });
    expect(mergePlan(document, [{ type: "polygon", id: "p" }], "j")).toEqual({
      instances: [],
      polygons: ["p"],
    });
  });
});

describe("row layout", () => {
  it("indents nested rows and draws one guide per level above the first", () => {
    expect(indentStyle(1, "grey")).toBeUndefined();
    expect(indentStyle(3, "grey")).toEqual({
      paddingLeft: 50,
      backgroundRepeat: "no-repeat",
      backgroundSize: "1px 100%",
      backgroundPosition: "12px 0, 37px 0",
      backgroundImage: "linear-gradient(grey, grey), linear-gradient(grey, grey)",
    });
  });

  it("pins the class and instance that own the first visible row", () => {
    const rows = [
      { classRow: 0 },
      { classRow: 0, instanceRow: 1 },
      { classRow: 0, instanceRow: 1 },
      { classRow: 0, instanceRow: 1 },
    ];
    const base = { startIndex: 0, offsetOf: (index: number) => 40 * index };
    expect(pinnedRowsOf(rows, { ...base, scrollOffset: 0 })).toEqual([]);
    expect(pinnedRowsOf(rows, { ...base, scrollOffset: 100 })).toEqual([0, 1]);
    expect(pinnedRowsOf([], { ...base, scrollOffset: 100 })).toEqual([]);
  });

  it("describes presence around the current frame", () => {
    const frames = new Map([
      [5, { id: "a" }],
      [6, { id: "b" }],
    ]);
    const cells = presenceCellsOf(
      6,
      (position) => frames.get(position),
      (id) => id === "b",
    );
    expect(cells).toHaveLength(41);
    expect(cells[20]).toBe("1");
    expect(cells[19]).toBe("0");
    expect(cells[21]).toBe(".");
  });
});

describe("semantic action availability", () => {
  const docWithFrames: SegmentationDocument = {
    ...document,
    classes: [
      { id: "a", name: "A", color: "red" },
      { id: "b", name: "B", color: "blue" },
      { id: "empty", name: "Empty", color: "green" },
    ],
    annotations: {
      [frameInstanceKey("f1", "i")]: {
        frameId: "f1",
        instanceId: "i",
        kind: "polygons",
        polygons: [{ id: "p", points: [] }],
      },
    },
    annotationSummaries: {
      [frameInstanceKey("f1", "i")]: { polygonCount: 1, pointCount: 3 },
      [frameInstanceKey("f1", "j")]: { polygonCount: 0, pointCount: 0, maskArea: 42 },
      [frameInstanceKey("f2", "k")]: { polygonCount: 1, pointCount: 3 },
    },
    unreadableObservations: {
      [frameInstanceKey("f1", "u-unreadable")]: {
        frameId: "f1",
        instanceId: "u-unreadable",
        reason: "unreadableNoGeometry",
      },
    },
  };

  it("detects current-frame annotations from geometry, summaries, or unreadable entries", () => {
    expect(instanceHasAnnotationInFrame(docWithFrames, "i", "f1")).toBe(true);
    expect(instanceHasAnnotationInFrame(docWithFrames, "j", "f1")).toBe(true);
    expect(instanceHasAnnotationInFrame(docWithFrames, "u-unreadable", "f1")).toBe(true);
    expect(instanceHasAnnotationInFrame(docWithFrames, "k", "f1")).toBe(false);
    expect(instanceHasAnnotationInFrame(docWithFrames, "k", "f2")).toBe(true);
    expect(instanceHasAnnotationInFrame(docWithFrames, "i", undefined)).toBe(false);

    expect(
      nodesHaveCurrentFrameAnnotation(docWithFrames, [{ type: "instance", id: "k" }], "f1"),
    ).toBe(false);
    expect(nodesHaveCurrentFrameAnnotation(docWithFrames, [{ type: "class", id: "b" }], "f1")).toBe(
      false,
    );
    expect(nodesHaveCurrentFrameAnnotation(docWithFrames, [{ type: "class", id: "a" }], "f1")).toBe(
      true,
    );
    expect(
      nodesHaveCurrentFrameAnnotation(docWithFrames, [{ type: "polygon", id: "p" }], "f1"),
    ).toBe(true);
  });

  it("picks delete scope and current-frame scope availability accurately", () => {
    expect(
      defaultDeleteScope({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "i" }],
        frameId: "f1",
        editLocked: false,
      }),
    ).toBe("frame");
    expect(
      defaultDeleteScope({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "k" }],
        frameId: "f1",
        editLocked: false,
      }),
    ).toBe("all");
    expect(
      defaultDeleteScope({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "i" }],
        frameId: "f1",
        editLocked: true,
      }),
    ).toBe("all");
    expect(
      defaultDeleteScope({
        document: docWithFrames,
        nodes: [{ type: "polygon", id: "p" }],
        frameId: "f1",
        editLocked: false,
      }),
    ).toBe("frame");

    expect(
      deleteFrameScopeAvailability({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "k" }],
        frameId: "f1",
        editLocked: false,
      }),
    ).toEqual({ disabled: true, reasonKey: "noAnnotationInCurrentFrame" });
    expect(
      deleteFrameScopeAvailability({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "k" }],
        frameId: "f1",
        editLocked: true,
      }),
    ).toEqual({ disabled: true, reasonKey: "noAnnotationInCurrentFrame" });
    expect(
      deleteFrameScopeAvailability({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "i" }],
        frameId: "f1",
        editLocked: true,
      }),
    ).toEqual({ disabled: true, reasonKey: "waitingForImage" });
    expect(
      deleteFrameScopeAvailability({
        document: docWithFrames,
        nodes: [{ type: "instance", id: "i" }],
        frameId: "f1",
        editLocked: false,
      }),
    ).toEqual({ disabled: false });
  });

  it("distinguishes frame-dependent dialogs from record-wide metadata dialogs", () => {
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "rename", node: { type: "instance", id: "i" } },
        "frame",
      ),
    ).toBe(false);
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "move", node: { type: "instance", id: "i" } },
        "frame",
      ),
    ).toBe(false);
    expect(dialogRequiresImage(docWithFrames, { type: "delete-class", id: "a" }, "all")).toBe(
      false,
    );
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "merge", nodes: [{ type: "instance", id: "k" }] },
        "all",
      ),
    ).toBe(false);
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "merge", nodes: [{ type: "polygon", id: "p" }] },
        "all",
      ),
    ).toBe(true);
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "delete", nodes: [{ type: "instance", id: "k" }] },
        "all",
      ),
    ).toBe(false);
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "delete", nodes: [{ type: "instance", id: "i" }] },
        "frame",
      ),
    ).toBe(true);
    expect(
      dialogRequiresImage(
        docWithFrames,
        { type: "delete", nodes: [{ type: "polygon", id: "p" }] },
        "all",
      ),
    ).toBe(true);
  });

  it("computes toolbar action availability for absent instances, waiting images, and empty classes", () => {
    const base = {
      document: docWithFrames,
      selection: [{ type: "instance", id: "k" } as const],
      hasFocus: true,
      editing: false,
      creating: false,
      supportsInstanceMerge: true,
      hardLocked: false,
      editLocked: false,
    };

    // Absent instance in editLocked: Done editing, Merge, and Delete stay enabled; New/Edit wait for image.
    const whileEditingPending = toolbarActionAvailability({
      ...base,
      editing: true,
      editLocked: true,
    });
    expect(whileEditingPending.newAction).toEqual({ disabled: true, reasonKey: "waitingForImage" });
    expect(whileEditingPending.mergeAction).toEqual({ disabled: false });
    expect(whileEditingPending.deleteAction).toEqual({ disabled: false });
    expect(whileEditingPending.editAction).toEqual({ disabled: false });

    const notEditingPending = toolbarActionAvailability({
      ...base,
      editing: false,
      editLocked: true,
    });
    expect(notEditingPending.editAction).toEqual({ disabled: true, reasonKey: "waitingForImage" });

    // Deleting several frames needs a current frame and no lock; not a selection or the image.
    expect(
      toolbarActionAvailability({ ...base, currentFrameId: "frame-0", editLocked: true })
        .deleteFramesAction,
    ).toEqual({ disabled: false });
    expect(toolbarActionAvailability({ ...base }).deleteFramesAction.disabled).toBe(true);
    expect(
      toolbarActionAvailability({ ...base, currentFrameId: "frame-0", hardLocked: true })
        .deleteFramesAction.disabled,
    ).toBe(true);

    // Empty class selection disables both Merge and Delete with a clear reason.
    const emptyClassSelected = toolbarActionAvailability({
      ...base,
      selection: [{ type: "class", id: "empty" }],
    });
    expect(emptyClassSelected.mergeAction).toEqual({
      disabled: true,
      reasonKey: "selectedClassesHaveNoInstances",
    });
    expect(emptyClassSelected.deleteAction).toEqual({
      disabled: true,
      reasonKey: "selectedClassesHaveNoInstances",
    });

    // Live service (supportsInstanceMerge: false) explains why instance merge is disabled.
    const noInstanceMerge = toolbarActionAvailability({
      ...base,
      supportsInstanceMerge: false,
    });
    expect(noInstanceMerge.mergeAction).toEqual({
      disabled: true,
      reasonKey: "errorInstanceMergeUnsupported",
    });

    // Selecting all instances leaves no merge target.
    const allSelected = toolbarActionAvailability({
      ...base,
      selection: [
        { type: "instance", id: "i" },
        { type: "instance", id: "j" },
        { type: "instance", id: "k" },
      ],
    });
    expect(allSelected.mergeAction).toEqual({
      disabled: true,
      reasonKey: "mergeNeedsAnotherInstance",
    });

    // Polygon-only selection during editLocked holds back frame edits.
    const polygonPending = toolbarActionAvailability({
      ...base,
      selection: [{ type: "polygon", id: "p" }],
      editLocked: true,
    });
    expect(polygonPending.deleteAction).toEqual({ disabled: true, reasonKey: "waitingForImage" });
    expect(polygonPending.mergeAction).toEqual({ disabled: true, reasonKey: "waitingForImage" });
  });

  it("computes per-item context menu availability across absent, pending, single-class, and empty-class states", () => {
    const absentMenu = contextMenuAvailability({
      document: docWithFrames,
      node: { type: "instance", id: "k" },
      focus: { type: "instance", id: "k" },
      currentFrameId: "f1",
      supportsInstanceMerge: true,
      editLocked: true,
    });
    expect(absentMenu.isFocused).toBe(true);
    expect(absentMenu.deleteCurrentFrame).toEqual({
      disabled: true,
      reasonKey: "noAnnotationInCurrentFrame",
    });
    expect(absentMenu.deleteAllFrames).toEqual({ disabled: false });
    expect(absentMenu.move).toEqual({ disabled: false });
    expect(absentMenu.merge).toEqual({ disabled: false });

    const presentPendingMenu = contextMenuAvailability({
      document: docWithFrames,
      node: { type: "instance", id: "i" },
      focus: undefined,
      currentFrameId: "f1",
      supportsInstanceMerge: true,
      editLocked: true,
    });
    expect(presentPendingMenu.deleteCurrentFrame).toEqual({
      disabled: true,
      reasonKey: "waitingForImage",
    });
    expect(presentPendingMenu.deleteAllFrames).toEqual({ disabled: false });

    const singleClassDoc: SegmentationDocument = {
      ...docWithFrames,
      classes: [{ id: "a", name: "A", color: "red" }],
      instances: [{ id: "i", classId: "a", name: "I" }],
    };
    const singleClassMenu = contextMenuAvailability({
      document: singleClassDoc,
      node: { type: "instance", id: "i" },
      focus: undefined,
      currentFrameId: "f1",
      supportsInstanceMerge: false,
      editLocked: false,
    });
    expect(singleClassMenu.move).toEqual({ disabled: true, reasonKey: "noOtherClassToMoveTo" });
    expect(singleClassMenu.showMerge).toBe(false);

    const emptyClassMenu = contextMenuAvailability({
      document: docWithFrames,
      node: { type: "class", id: "empty" },
      focus: undefined,
      currentFrameId: "f1",
      supportsInstanceMerge: true,
      editLocked: false,
    });
    expect(emptyClassMenu.merge).toEqual({ disabled: true, reasonKey: "classHasNoInstances" });
    expect(emptyClassMenu.move).toEqual({ disabled: true, reasonKey: "classHasNoInstances" });
    expect(emptyClassMenu.deleteAllInstances).toEqual({
      disabled: true,
      reasonKey: "classHasNoInstances",
    });
    expect(emptyClassMenu.deleteClass).toEqual({ disabled: false });

    const polygonPendingMenu = contextMenuAvailability({
      document: docWithFrames,
      node: { type: "polygon", id: "p" },
      focus: undefined,
      currentFrameId: "f1",
      supportsInstanceMerge: false,
      editLocked: true,
    });
    expect(polygonPendingMenu.showMerge).toBe(true);
    expect(polygonPendingMenu.merge).toEqual({ disabled: true, reasonKey: "waitingForImage" });
    expect(polygonPendingMenu.drawAnother).toEqual({
      disabled: true,
      reasonKey: "waitingForImage",
    });
    expect(polygonPendingMenu.deletePolygon).toEqual({
      disabled: true,
      reasonKey: "waitingForImage",
    });
  });
});

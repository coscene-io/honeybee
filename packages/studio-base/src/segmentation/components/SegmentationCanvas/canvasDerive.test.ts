// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { activePolygonOf, createCanvasDeriver, deriveCanvas } from "./canvasDerive";
import type { CanvasDeriveInput } from "./canvasDerive";
import type { CanvasState } from "./canvasState";
import { applySegmentationPatch, frameInstanceKey } from "../../service";
import { createSeedDocument } from "../../testing/mockService";
import type { SegmentationDocument } from "../../types";

const document: SegmentationDocument = createSeedDocument();
const frame = document.frames[0]!;
const polygonId = (instanceId: string) =>
  (document.annotations[frameInstanceKey(frame.id, instanceId)] as { polygons: { id: string }[] })
    .polygons[0]!.id;

// Shared so that inputs built twice compare equal, as a store's unchanged fields do.
const NO_SELECTION: [] = [];
const NO_VERTICES: [] = [];
const DECODED = { nativeView: {} } as CanvasDeriveInput["decodedFrame"];

function input(overrides: Partial<CanvasState> = {}, rest: Partial<CanvasDeriveInput> = {}) {
  const state = {
    document,
    currentFrameId: frame.id,
    drawing: undefined,
    editing: false,
    focus: undefined,
    selection: NO_SELECTION,
    creationTool: "polygon",
    propagationStatus: "idle",
    viewMode: "all",
    ...overrides,
  } as unknown as CanvasState;
  return {
    state,
    shownFrameId: undefined,
    imageUrl: "blob:image",
    decodedFrame: DECODED,
    disabled: false,
    panTool: false,
    selectedVertices: NO_VERTICES,
    strokeFrameId: undefined,
    ...rest,
  } satisfies CanvasDeriveInput;
}

describe("deriveCanvas", () => {
  it("follows the store's frame unless the canvas shows its own", () => {
    expect(deriveCanvas(input()).frameId).toBe(frame.id);
    const other = document.frames[1]!;
    const derived = deriveCanvas(input({}, { shownFrameId: other.id }));
    expect(derived.frameId).toBe(other.id);
    expect(derived.frame).toBe(other);
    expect(derived.activeFrameId).toBe(frame.id);
  });

  it("locks editing but not navigation while the image is not mapped yet", () => {
    const derived = deriveCanvas(input({}, { decodedFrame: undefined }));
    expect(derived.locked).toBe(true);
    expect(derived.navigationLocked).toBe(false);
    expect(derived.nativeView).toBeUndefined();
  });

  it("locks both while propagating or disabled", () => {
    const propagating = deriveCanvas(input({ propagationStatus: "running" }));
    expect(propagating.locked).toBe(true);
    expect(propagating.navigationLocked).toBe(true);
    expect(deriveCanvas(input({}, { disabled: true })).navigationLocked).toBe(true);
    expect(deriveCanvas(input()).locked).toBe(false);
  });

  it("holds editing back on a canvas whose camera is not the one being drawn on", () => {
    const derived = deriveCanvas(input({}, { shownFrameId: "side-0", strokeFrameId: frame.id }));
    expect(derived.draftElsewhere).toBe(true);
    expect(derived.locked).toBe(true);
  });

  it("resolves the focused instance from an instance or a polygon focus", () => {
    expect(
      deriveCanvas(input({ focus: { type: "instance", id: "instance-1" } })).focusedInstanceId,
    ).toBe("instance-1");
    expect(
      deriveCanvas(input({ focus: { type: "polygon", id: polygonId("instance-2") } }))
        .focusedInstanceId,
    ).toBe("instance-2");
    expect(deriveCanvas(input({ focus: { type: "class", id: "class-1" } })).focusedInstanceId).toBe(
      undefined,
    );
  });

  it("lists the scope's polygons and the vertices of the one being edited", () => {
    const id = polygonId("instance-1");
    const derived = deriveCanvas(
      input({ editing: true, focus: { type: "instance", id: "instance-1" } }),
    );
    expect(derived.scopePolygons).toEqual([id]);
    expect(derived.activePolygonId).toBe(id);
    expect(derived.vertices.map((v) => v.polygonId)).toEqual([id, id, id, id]);
    expect(derived.editsVertices("instance-1", id)).toBe(true);
    expect(derived.editsVertices("instance-2", polygonId("instance-2"))).toBe(false);
    expect(derived.brushActive).toBe(false);
  });

  it("offers no vertices while drawing or viewing the original", () => {
    const focus = { type: "instance", id: "instance-1" } as const;
    expect(deriveCanvas(input({ editing: true, focus, viewMode: "original" })).vertices).toEqual(
      [],
    );
    expect(deriveCanvas(input({ editing: false, focus })).vertices).toEqual([]);
  });

  it("keeps only the selected vertices that are still editable", () => {
    const id = polygonId("instance-1");
    const derived = deriveCanvas(
      input(
        { editing: true, focus: { type: "instance", id: "instance-1" } },
        {
          selectedVertices: [
            { polygonId: id, vertex: 1 },
            { polygonId: id, vertex: 9 },
            { polygonId: "gone", vertex: 0 },
          ],
        },
      ),
    );
    expect(derived.selectedEditable).toEqual([{ polygonId: id, vertex: 1 }]);
    expect(derived.activePoint).toBeUndefined();
  });

  it("is in quick mode only while drawing with the quick tool", () => {
    const drawing = { instanceId: "instance-1" } as unknown as CanvasState["drawing"];
    expect(deriveCanvas(input({ drawing, creationTool: "quick" })).quickMode).toBe(true);
    expect(deriveCanvas(input({ drawing, creationTool: "polygon" })).quickMode).toBe(false);
    expect(deriveCanvas(input({ creationTool: "quick" })).quickMode).toBe(false);
  });
});

describe("activePolygonOf", () => {
  it("prefers the focused polygon, then a single selected one, then the only one in scope", () => {
    expect(activePolygonOf({ type: "polygon", id: "a" }, [], ["a", "b"])).toBe("a");
    expect(activePolygonOf(undefined, [{ type: "polygon", id: "b" }], ["a", "b"])).toBe("b");
    expect(activePolygonOf(undefined, [], ["a"])).toBe("a");
    expect(activePolygonOf(undefined, [], ["a", "b"])).toBeUndefined();
    expect(
      activePolygonOf(
        undefined,
        [
          { type: "polygon", id: "a" },
          { type: "polygon", id: "b" },
        ],
        ["a", "b"],
      ),
    ).toBeUndefined();
    expect(activePolygonOf({ type: "polygon", id: "z" }, [], ["a"])).toBe("a");
  });
});

describe("createCanvasDeriver", () => {
  const triangle = [
    { x: 0.1, y: 0.1 },
    { x: 0.3, y: 0.1 },
    { x: 0.1, y: 0.3 },
  ];
  const write = (doc: SegmentationDocument, frameId: string) =>
    applySegmentationPatch(doc, {
      polygonChanges: {
        [frameInstanceKey(frameId, "instance-1")]: {
          frameId,
          instanceId: "instance-1",
          polygons: { added: { id: "added", points: triangle } },
        },
      },
    });

  it("reuses its view while only other frames change, and works it out again for this frame", () => {
    const derive = createCanvasDeriver();
    const focus = { type: "instance" as const, id: "instance-1" };
    const first = derive(input({ editing: true, focus }));
    // Propagated results land on other frames: a new document, the same view.
    const elsewhere = write(document, document.frames[3]!.id);
    expect(derive(input({ editing: true, focus, document: elsewhere }))).toBe(first);
    // A change on the shown frame is seen at once, as deriveCanvas sees it.
    const here = write(elsewhere, frame.id);
    const changed = derive(input({ editing: true, focus, document: here }));
    expect(changed).not.toBe(first);
    expect(changed.scopePolygons).toContain("added");
    expect(changed.vertices).toEqual(
      deriveCanvas(input({ editing: true, focus, document: here })).vertices,
    );
    // Any other input still counts.
    expect(derive(input({ editing: false, focus, document: here }))).not.toBe(changed);
  });

  it("does not reuse a view while a polygon is focused (it may live on another frame)", () => {
    const derive = createCanvasDeriver();
    const focus = { type: "polygon" as const, id: polygonId("instance-1") };
    const first = derive(input({ focus }));
    expect(derive(input({ focus, document: write(document, document.frames[3]!.id) }))).not.toBe(
      first,
    );
  });
});

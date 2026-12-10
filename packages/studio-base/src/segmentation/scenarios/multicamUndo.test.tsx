/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { SegmentationActionMenu } from "../components/SegmentationActionMenu";
import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { countsFromRuns, runsFromIntervals } from "../maskCodec";
import { maskArea, maskOf, polygonsOf } from "../maskGeometry";
import type { QuickSegmentRequest } from "../quickSegment";
import type { SegmentationRuntime } from "../runtime";
import { frameInstanceKey } from "../service";
import { createSegmentationStore } from "../store";
import { installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import { TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

const FRONT_KEY = (instanceId: string) => frameInstanceKey("frame-0", instanceId);
const SIDE_KEY = (instanceId: string) => frameInstanceKey("side-0", instanceId);

function rectMaskCounts(
  width: number,
  height: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): string {
  const intervals: number[] = [];
  for (let x = x0; x < x1; x++) {
    intervals.push(x * height + y0, x * height + y1);
  }
  return countsFromRuns(runsFromIntervals(Uint32Array.from(intervals), width, height));
}

async function setupTwoCameras(
  tool: "polygon" | "quick",
  options: { frontSourceReady?: boolean; withActionMenu?: boolean } = {},
) {
  const document = createSeedDocument();
  const service = createMockSegmentationService({ document, controls: { delayMs: 0 } });
  const requests: QuickSegmentRequest[] = [];
  service.segmentFrame = jest.fn(async (request: QuickSegmentRequest) => {
    requests.push(request);
    // Distinct mask per topic + point count so assertions can distinguish every step.
    const offset = request.topic === "/camera/side" ? 200 : 50;
    const extra = request.points.length * 10;
    return {
      mask: {
        width: request.width,
        height: request.height,
        counts: rectMaskCounts(
          request.width,
          request.height,
          offset,
          offset + 100 + extra,
          50,
          150,
        ),
      },
      score: 0.9,
    };
  });
  const store = createSegmentationStore(service);
  await store.getState().initialize();
  store.getState().setCreationTool(tool);
  store.getState().setCurrentFrame("frame-0");
  await store.getState().loadFrameWindow("video-side", 0, 0.8);
  Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
    configurable: true,
    value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  });
  Object.defineProperty(SVGElement.prototype, "setPointerCapture", {
    configurable: true,
    value: () => {},
  });
  Object.defineProperty(SVGElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: () => false,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => undefined,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
    configurable: true,
    value: () => "data:,",
  });
  const imageOf = (frameId: string) =>
    store.getState().document!.frames.find((frame) => frame.id === frameId)?.imageUrl;
  const frontReady = options.frontSourceReady ?? true;
  testHost().session.setState({
    open: true,
    panelId: "front",
    sourceReady: frontReady,
    runtime: { store } as unknown as SegmentationRuntime,
    surfaces: {
      front: { frameId: "frame-0", sourceReady: frontReady },
      side: { frameId: "side-0", sourceReady: true },
    },
  });
  const claimFocus = (panelId: "front" | "side") => () => {
    const live = testHost().session.getState();
    const ready = live.surfaces[panelId]?.sourceReady ?? false;
    if (live.panelId !== panelId || live.sourceReady !== ready) {
      testHost().session.setState({ panelId, sourceReady: ready });
    }
  };
  render(
    <>
      {options.withActionMenu === true && <SegmentationActionMenu />}
      <SegmentationTree store={store} />
      <div data-testid="front">
        <SegmentationCanvas
          decodedFrame={TEST_DECODED_FRAME}
          store={store}
          frameId="frame-0"
          imageUrl={imageOf("frame-0")}
          onClaimFocus={claimFocus("front")}
        />
      </div>
      <div data-testid="side">
        <SegmentationCanvas
          decodedFrame={TEST_DECODED_FRAME}
          store={store}
          frameId="side-0"
          imageUrl={imageOf("side-0")}
          onClaimFocus={claimFocus("side")}
        />
      </div>
    </>,
  );
  return { store, service, requests };
}

function canvasOf(camera: "front" | "side"): Element {
  return within(screen.getByTestId(camera)).getByRole("img", { name: "Frame polygons" });
}

function viewportOf(camera: "front" | "side"): Element {
  return within(screen.getByTestId(camera)).getByLabelText("Segmentation canvas");
}

function pointerEvent(
  camera: "front" | "side",
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
  init: MouseEventInit = {},
): void {
  fireEvent(
    canvasOf(camera),
    new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, ...init }),
  );
}

function draftVertices(camera: "front" | "side"): number {
  const points = canvasOf(camera).querySelector("polyline")?.getAttribute("points")?.trim();
  return points ? points.split(/\s+/).length : 0;
}

function quickPoints(camera: "front" | "side"): number {
  return canvasOf(camera).querySelectorAll("[data-quick-point]").length;
}

function annotateFromTree(name: string): void {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Annotate .*${name}$`) }));
}

function pressUndo(camera: "front" | "side"): void {
  fireEvent.keyDown(viewportOf(camera), { key: "z", ctrlKey: true });
}

function pressRedo(camera: "front" | "side", style: "ctrlShiftZ" | "ctrlY" = "ctrlShiftZ"): void {
  if (style === "ctrlY") {
    fireEvent.keyDown(viewportOf(camera), { key: "y", ctrlKey: true });
  } else {
    fireEvent.keyDown(viewportOf(camera), { key: "z", ctrlKey: true, shiftKey: true });
  }
}

afterEach(() => {
  cleanup();
  act(() => {
    testHost().session.setState({
      open: false,
      panelId: undefined,
      sourceReady: true,
      surfaces: {},
      runtime: undefined,
      strokeFrameId: undefined,
      draftHistory: undefined,
    });
  });
});

describe("multi-camera continuous annotation undo and redo", () => {
  it("quick annotation: undoes camera B draft points and staged masks without clearing camera A, then redoes in order", async () => {
    const { store, requests } = await setupTwoCameras("quick");

    // 1. Annotate same instance (instance-empty) on Camera A and confirm.
    annotateFromTree("Empty instance");
    pointerEvent("front", "pointerdown", 120, 100);
    await waitFor(() => {
      expect(requests).toHaveLength(1);
      expect(
        canvasOf("front").querySelector('[data-testid="quick-annotation"] image'),
      ).not.toBeNull();
    });
    fireEvent.keyDown(canvasOf("front"), { key: "Enter" });
    const frontMask = maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]);
    expect(frontMask).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(1);

    // 2. Continue annotating the same instance on Camera B with 2 clicks, then press Ctrl+Z twice.
    annotateFromTree("Empty instance");
    pointerEvent("side", "pointerdown", 220, 100);
    pointerEvent("side", "pointerdown", 260, 120);
    await waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(quickPoints("side")).toBe(2);

    // First Ctrl+Z removes only the second point on Camera B; Camera A stays intact.
    pressUndo("side");
    await waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    expect(requests[3]!.topic).toBe("/camera/side");
    expect(requests[3]!.points).toHaveLength(1);
    expect(quickPoints("side")).toBe(1);
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );

    // Second Ctrl+Z removes the last point on Camera B and clears its draft, still keeping Camera A.
    pressUndo("side");
    expect(quickPoints("side")).toBe(0);
    expect(canvasOf("side").querySelector('[data-testid="quick-annotation"] image')).toBeNull();
    expect(testHost().session.getState().strokeFrameId).toBeUndefined();
    expect(store.getState().drawing).toBeDefined();
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );

    // 3. Re-click Camera B and confirm: both cameras now have staged masks for instance-empty.
    pointerEvent("side", "pointerdown", 240, 110);
    await waitFor(() => {
      expect(requests).toHaveLength(5);
      expect(
        canvasOf("side").querySelector('[data-testid="quick-annotation"] image'),
      ).not.toBeNull();
    });
    fireEvent.keyDown(canvasOf("side"), { key: "Enter" });
    const sideMask = maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]);
    expect(sideMask).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(2);

    // 4. Two staged Ctrl+Z steps: first removes Camera B only, second removes Camera A.
    pressUndo("side");
    expect(
      maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]),
    ).toBeUndefined();
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );
    expect(store.getState().stagedOperations).toHaveLength(1);

    pressUndo("side");
    expect(
      maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]),
    ).toBeUndefined();
    expect(store.getState().stagedOperations).toHaveLength(0);

    // 5. Two Redo steps restore Camera A first, then Camera B, without cross-camera bleed.
    pressRedo("side");
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );
    expect(
      maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]),
    ).toBeUndefined();

    pressRedo("side");
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );
    expect(maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")])).toEqual(
      sideMask,
    );
    store.getState().dispose();
  });

  it("quick annotation: right-clicking camera B first retargets cleanly without deadlocking, and Ctrl+Z undoes only camera B", async () => {
    const { store, requests } = await setupTwoCameras("quick");

    // Stage an annotation on Camera A first.
    annotateFromTree("Empty instance");
    pointerEvent("front", "pointerdown", 120, 100);
    await waitFor(() => {
      expect(
        canvasOf("front").querySelector('[data-testid="quick-annotation"] image'),
      ).not.toBeNull();
    });
    fireEvent.keyDown(canvasOf("front"), { key: "Enter" });
    const frontMask = maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]);
    expect(frontMask).toBeDefined();

    // Start drawing for Camera B, but right-click (negative point) on Camera B first.
    annotateFromTree("Empty instance");
    expect(store.getState().drawing?.frameId).toBe("frame-0");
    pointerEvent("side", "pointerdown", 210, 90, { button: 2 });
    pointerEvent("side", "pointerup", 210, 90, { button: 2 });

    expect(store.getState().drawing?.frameId).toBe("side-0");
    expect(store.getState().currentFrameId).toBe("side-0");
    expect(testHost().session.getState().strokeFrameId).toBe("side-0");
    expect(quickPoints("side")).toBe(1);

    // Subsequent left-click on Camera B is NOT deadlocked and requests SAM on /camera/side.
    pointerEvent("side", "pointerdown", 240, 110);
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[1]!.topic).toBe("/camera/side");
    expect(requests[1]!.points).toHaveLength(2);
    expect(quickPoints("side")).toBe(2);

    // Undo removes the positive point, then the negative point, never touching Camera A.
    pressUndo("side");
    expect(quickPoints("side")).toBe(1);
    pressUndo("side");
    expect(quickPoints("side")).toBe(0);
    expect(testHost().session.getState().strokeFrameId).toBeUndefined();
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );
    store.getState().dispose();
  });

  it("polygon: handles rapid back-to-back Ctrl+Z on camera B for a different instance, keeping camera A intact", async () => {
    const { store } = await setupTwoCameras("polygon");

    // 1. Annotate Person 1 on Camera A and confirm.
    annotateFromTree("Person 1");
    pointerEvent("front", "pointerdown", 40, 40);
    pointerEvent("front", "pointerdown", 200, 40);
    pointerEvent("front", "pointerdown", 200, 180);
    fireEvent.keyDown(canvasOf("front"), { key: "Enter" });
    const frontCountAfterA = polygonsOf(
      store.getState().document!.annotations[FRONT_KEY("instance-1")],
    ).length;
    expect(store.getState().stagedOperations).toHaveLength(1);

    // 2. Start drawing Object 1 on Camera B, place 3 vertices, then fire 2 Ctrl+Z in one synchronous batch.
    annotateFromTree("Object 1");
    pointerEvent("side", "pointerdown", 50, 50);
    pointerEvent("side", "pointerdown", 250, 50);
    pointerEvent("side", "pointerdown", 250, 200);
    expect(draftVertices("side")).toBe(3);

    act(() => {
      viewportOf("side").dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      viewportOf("side").dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(draftVertices("side")).toBe(1);
    expect(store.getState().stagedOperations).toHaveLength(1);
    expect(polygonsOf(store.getState().document!.annotations[FRONT_KEY("instance-1")]).length).toBe(
      frontCountAfterA,
    );

    // One more Ctrl+Z clears the last vertex on Camera B without touching Camera A.
    pressUndo("side");
    expect(draftVertices("side")).toBe(0);
    expect(testHost().session.getState().strokeFrameId).toBeUndefined();
    expect(store.getState().drawing?.instanceId).toBe("instance-2");

    // 3. Draw a complete polygon on Camera B and confirm.
    pointerEvent("side", "pointerdown", 60, 60);
    pointerEvent("side", "pointerdown", 260, 60);
    pointerEvent("side", "pointerdown", 260, 210);
    fireEvent.keyDown(canvasOf("side"), { key: "Enter" });
    expect(polygonsOf(store.getState().document!.annotations[SIDE_KEY("instance-2")])).toHaveLength(
      1,
    );
    expect(store.getState().stagedOperations).toHaveLength(2);

    // 4. Undo twice: first removes Object 1 on Camera B, second removes Person 1 on Camera A.
    pressUndo("side");
    expect(polygonsOf(store.getState().document!.annotations[SIDE_KEY("instance-2")])).toHaveLength(
      0,
    );
    expect(polygonsOf(store.getState().document!.annotations[FRONT_KEY("instance-1")]).length).toBe(
      frontCountAfterA,
    );

    pressUndo("side");
    expect(polygonsOf(store.getState().document!.annotations[FRONT_KEY("instance-1")]).length).toBe(
      frontCountAfterA - 1,
    );

    // 5. Redo twice via Ctrl+Y and Ctrl+Shift+Z restores Camera A then Camera B.
    pressRedo("side", "ctrlY");
    expect(polygonsOf(store.getState().document!.annotations[FRONT_KEY("instance-1")]).length).toBe(
      frontCountAfterA,
    );
    expect(polygonsOf(store.getState().document!.annotations[SIDE_KEY("instance-2")])).toHaveLength(
      0,
    );

    pressRedo("side", "ctrlShiftZ");
    expect(polygonsOf(store.getState().document!.annotations[SIDE_KEY("instance-2")])).toHaveLength(
      1,
    );
    store.getState().dispose();
  });

  it("brush and eraser: Ctrl+Z mid-stroke cancels only the in-flight stroke on camera B, then steps back committed strokes without clearing camera A", async () => {
    const { store } = await setupTwoCameras("quick");

    // 1. Confirm a mask on Camera A -> leaves editing=true and focus=instance-empty, so brush is active on Camera B.
    annotateFromTree("Empty instance");
    pointerEvent("front", "pointerdown", 120, 100);
    await waitFor(() => {
      expect(
        canvasOf("front").querySelector('[data-testid="quick-annotation"] image'),
      ).not.toBeNull();
    });
    fireEvent.keyDown(canvasOf("front"), { key: "Enter" });
    const frontMask = maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]);
    expect(frontMask).toBeDefined();
    expect(store.getState().editing).toBe(true);

    // 2. Erasing empty Camera B does not push a phantom undo operation.
    fireEvent.keyDown(viewportOf("side"), { key: "e" });
    pointerEvent("side", "pointerdown", 300, 200);
    pointerEvent("side", "pointermove", 340, 200);
    pointerEvent("side", "pointerup", 340, 200);
    expect(store.getState().stagedOperations).toHaveLength(1);
    expect(
      maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]),
    ).toBeUndefined();

    // 3. Switch back to brush and paint two strokes on Camera B.
    fireEvent.keyDown(viewportOf("side"), { key: "b" });
    pointerEvent("side", "pointerdown", 200, 200);
    pointerEvent("side", "pointermove", 240, 200);
    pointerEvent("side", "pointerup", 240, 200);
    const sideAfterStroke1 = maskOf(
      store.getState().document!.annotations[SIDE_KEY("instance-empty")],
    );
    expect(sideAfterStroke1).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(2);

    pointerEvent("side", "pointerdown", 500, 300);
    pointerEvent("side", "pointermove", 560, 300);
    pointerEvent("side", "pointerup", 560, 300);
    const sideAfterStroke2 = maskOf(
      store.getState().document!.annotations[SIDE_KEY("instance-empty")],
    );
    expect(maskArea(sideAfterStroke2!.counts)).toBeGreaterThan(maskArea(sideAfterStroke1!.counts));
    expect(store.getState().stagedOperations).toHaveLength(3);

    // 4. Start a third brush stroke on Camera B and press Ctrl+Z mid-stroke: cancels ONLY the in-flight stroke.
    pointerEvent("side", "pointerdown", 700, 400);
    pointerEvent("side", "pointermove", 740, 400);
    expect(canvasOf("side").querySelector('[data-testid="brush-stroke"]')).not.toBeNull();
    pressUndo("side");
    expect(canvasOf("side").querySelector('[data-testid="brush-stroke"]')).toBeNull();
    // Releasing pointer after cancel must not commit the cancelled stroke.
    pointerEvent("side", "pointerup", 740, 400);
    expect(store.getState().stagedOperations).toHaveLength(3);
    expect(maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")])).toEqual(
      sideAfterStroke2,
    );
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );

    // 5. Undo steps back stroke 2, then stroke 1 (emptying Camera B), then Camera A.
    pressUndo("side");
    expect(maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")])).toEqual(
      sideAfterStroke1,
    );
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );

    pressUndo("side");
    expect(
      maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]),
    ).toBeUndefined();
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );

    pressUndo("side");
    expect(
      maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]),
    ).toBeUndefined();
    expect(store.getState().stagedOperations).toHaveLength(0);

    // 6. Redo restores Camera A, then stroke 1, then stroke 2 in order.
    pressRedo("side");
    expect(maskOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")])).toEqual(
      frontMask,
    );
    expect(
      maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")]),
    ).toBeUndefined();

    pressRedo("side");
    expect(maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")])).toEqual(
      sideAfterStroke1,
    );

    pressRedo("side");
    expect(maskOf(store.getState().document!.annotations[SIDE_KEY("instance-empty")])).toEqual(
      sideAfterStroke2,
    );
    store.getState().dispose();
  });

  it("app-bar Undo/Redo buttons stay in sync after switching to a ready camera and match Ctrl+Z / Ctrl+Shift+Z", async () => {
    const { store } = await setupTwoCameras("polygon", {
      frontSourceReady: false,
      withActionMenu: true,
    });

    // Stage an annotation on Camera A via store, then start drawing on Camera B while front is not ready.
    act(() => {
      store.getState().addPolygon("instance-empty", [
        { x: 0.1, y: 0.1 },
        { x: 0.3, y: 0.1 },
        { x: 0.2, y: 0.3 },
      ]);
      store.getState().setEditing(false);
    });
    // Front camera is not ready yet -> app-bar Undo is disabled until Camera B claims focus.
    expect(screen.getByRole("button", { name: "Undo annotation" })).toHaveProperty(
      "disabled",
      true,
    );

    act(() => {
      store.getState().startDrawing("instance-empty", "polygon");
    });
    pointerEvent("side", "pointerdown", 60, 60);
    pointerEvent("side", "pointerdown", 240, 60);
    expect(testHost().session.getState().panelId).toBe("side");
    expect(testHost().session.getState().sourceReady).toBe(true);

    const undoButton = screen.getByRole("button", { name: "Undo annotation" });
    const redoButton = screen.getByRole("button", { name: "Redo annotation" });
    expect(undoButton).toHaveProperty("disabled", false);
    expect(redoButton).toHaveProperty("disabled", true);

    // App-bar Undo removes Camera B's draft vertices first, never touching Camera A.
    fireEvent.click(undoButton);
    expect(draftVertices("side")).toBe(1);
    expect(store.getState().stagedOperations).toHaveLength(1);
    fireEvent.click(undoButton);
    expect(draftVertices("side")).toBe(0);
    expect(store.getState().drawing).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(1);

    // Next click ends drawing, still preserving Camera A.
    fireEvent.click(undoButton);
    expect(store.getState().drawing).toBeUndefined();
    expect(store.getState().stagedOperations).toHaveLength(1);

    // Next click undoes Camera A; Redo button enables and restores it.
    fireEvent.click(undoButton);
    expect(store.getState().stagedOperations).toHaveLength(0);
    expect(redoButton).toHaveProperty("disabled", false);

    fireEvent.click(redoButton);
    expect(store.getState().stagedOperations).toHaveLength(1);
    expect(
      polygonsOf(store.getState().document!.annotations[FRONT_KEY("instance-empty")]),
    ).toHaveLength(1);
    store.getState().dispose();
  });
});

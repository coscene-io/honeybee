/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { countsFromRuns, runsFromIntervals } from "../maskCodec";
import { polygonsOf } from "../maskGeometry";
import type { QuickSegmentRequest } from "../quickSegment";
import { frameInstanceKey } from "../service";
import { createSegmentationStore } from "../store";
import { installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import { TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

/**
 * Two cameras on screen, as in the five-camera viewer: the front camera holds the current frame
 * and the side camera shows its own frame. Drawing starts from the tree, on the current frame.
 */
async function twoCameras(tool: "polygon" | "quick") {
  const document = createSeedDocument();
  const service = createMockSegmentationService({ document, controls: { delayMs: 0 } });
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
  // jsdom has no 2D canvas; the quick-mask preview image is cosmetic.
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => undefined,
  });
  const imageOf = (frameId: string) =>
    store.getState().document!.frames.find((frame) => frame.id === frameId)?.imageUrl;
  testHost().session.setState({
    open: true,
    panelId: "front",
    surfaces: {
      front: { frameId: "frame-0", sourceReady: true },
      side: { frameId: "side-0", sourceReady: true },
    },
  });
  render(
    <>
      <SegmentationTree store={store} />
      <div data-testid="front">
        <SegmentationCanvas
          decodedFrame={TEST_DECODED_FRAME}
          store={store}
          frameId="frame-0"
          imageUrl={imageOf("frame-0")}
        />
      </div>
      <div data-testid="side">
        <SegmentationCanvas
          decodedFrame={TEST_DECODED_FRAME}
          store={store}
          frameId="side-0"
          imageUrl={imageOf("side-0")}
        />
      </div>
    </>,
  );
  return { store, service };
}

function canvasOf(camera: "front" | "side"): Element {
  return within(screen.getByTestId(camera)).getByRole("img", { name: "Frame polygons" });
}

function click(camera: "front" | "side", x: number, y: number): void {
  fireEvent(
    canvasOf(camera),
    new MouseEvent("pointerdown", { clientX: x, clientY: y, button: 0, bubbles: true }),
  );
}

function draftVertices(camera: "front" | "side"): number {
  const points = canvasOf(camera).querySelector("polyline")?.getAttribute("points")?.trim();
  return points ? points.split(/\s+/).length : 0;
}

function quickPoints(camera: "front" | "side"): number {
  return canvasOf(camera).querySelectorAll("[data-quick-point]").length;
}

/** The tree's + on an instance row, which starts (or restarts) a drawing of that instance. */
function annotateFromTree(name: string): void {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Annotate .*${name}$`) }));
}

function lockedByOtherCamera(camera: "front" | "side"): boolean {
  return within(screen.getByTestId(camera)).queryByTitle(/other canvas/) != undefined;
}

afterEach(() => {
  cleanup();
  act(() => {
    testHost().session.setState({
      open: false,
      panelId: undefined,
      surfaces: {},
      runtime: undefined,
      strokeFrameId: undefined,
      draftHistory: undefined,
    });
  });
});

describe("drawing on another camera than the current one", () => {
  it("keeps the first polygon vertex placed on the other camera", async () => {
    const { store } = await twoCameras("polygon");
    annotateFromTree("Person 1");
    expect(store.getState().drawing?.frameId).toBe("frame-0");

    // The first click both moves the drawing to the side camera and places its first vertex.
    click("side", 40, 40);
    expect(store.getState().drawing?.frameId).toBe("side-0");
    expect(testHost().session.getState().strokeFrameId).toBe("side-0");
    expect(draftVertices("side")).toBe(1);

    click("side", 300, 40);
    click("side", 300, 200);
    expect(draftVertices("side")).toBe(3);
    fireEvent.keyDown(canvasOf("side"), { key: "Enter" });
    const saved = polygonsOf(
      store.getState().document!.annotations[frameInstanceKey("side-0", "instance-1")],
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]!.points).toHaveLength(3);
    store.getState().dispose();
  });

  it("sends SegmentFrame for the first quick point on the other camera and keeps the point", async () => {
    const { store, service } = await twoCameras("quick");
    const requests: QuickSegmentRequest[] = [];
    service.segmentFrame = jest.fn(async (request: QuickSegmentRequest) => {
      requests.push(request);
      return {
        mask: {
          width: 960,
          height: 540,
          counts: countsFromRuns(
            runsFromIntervals(Uint32Array.from([100 * 540 + 50, 100 * 540 + 150]), 960, 540),
          ),
        },
        score: 0.9,
      };
    });
    annotateFromTree("Person 1");

    click("side", 200, 100);
    await waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    expect(requests[0]!.topic).toBe("/camera/side");
    expect(requests[0]!.points).toHaveLength(1);
    expect(quickPoints("side")).toBe(1);
    await waitFor(() => {
      expect(
        canvasOf("side").querySelector('[data-testid="quick-annotation"] image'),
      ).not.toBeNull();
    });
    store.getState().dispose();
  });
});

describe("starting a drawing again while a draft is open", () => {
  it("drops the draft and releases its camera, so another camera takes the next click", async () => {
    const { store } = await twoCameras("polygon");
    annotateFromTree("Person 1");
    click("side", 40, 40);
    click("side", 300, 40);
    expect(draftVertices("side")).toBe(2);
    expect(lockedByOtherCamera("front")).toBe(true);

    // The user starts over from the tree: the draft goes, and no camera stays locked by it.
    annotateFromTree("Person 1");
    expect(draftVertices("side")).toBe(0);
    expect(testHost().session.getState().strokeFrameId).toBeUndefined();
    expect(lockedByOtherCamera("front")).toBe(false);

    click("front", 40, 40);
    expect(store.getState().drawing?.frameId).toBe("frame-0");
    expect(draftVertices("front")).toBe(1);
    expect(testHost().session.getState().strokeFrameId).toBe("frame-0");
    store.getState().dispose();
  });

  it("releases the camera when another instance starts drawing too", async () => {
    const { store } = await twoCameras("polygon");
    annotateFromTree("Person 1");
    click("side", 40, 40);
    expect(testHost().session.getState().strokeFrameId).toBe("side-0");

    annotateFromTree("Object 1");
    expect(store.getState().drawing?.instanceId).toBe("instance-2");
    expect(draftVertices("side")).toBe(0);
    expect(testHost().session.getState().strokeFrameId).toBeUndefined();
    expect(lockedByOtherCamera("front")).toBe(false);
    store.getState().dispose();
  });
});

describe("switching the tool with focus still on the tree's +", () => {
  it("P and Q reach the drawing, as the drawing help says", async () => {
    const { store } = await twoCameras("quick");
    annotateFromTree("Person 1");
    const plus = screen.getByRole("button", { name: /^Annotate .*Person 1$/ });
    fireEvent.keyDown(plus, { key: "p" });
    expect(store.getState().creationTool).toBe("polygon");
    expect(store.getState().drawing?.instanceId).toBe("instance-1");
    fireEvent.keyDown(plus, { key: "q" });
    expect(store.getState().creationTool).toBe("quick");
    store.getState().dispose();
  });
});

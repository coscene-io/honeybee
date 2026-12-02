/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { SegmentationActionMenu } from "../components/SegmentationActionMenu";
import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import { SubmissionControls } from "../components/WorkflowControls";
import { redoSegmentationEdit, undoSegmentationEdit } from "../editHistory";
import { countsFromRuns, runsFromIntervals } from "../maskCodec";
import type { QuickSegmentRequest } from "../quickSegment";
import type { SegmentationRuntime } from "../runtime";
import { frameInstanceKey } from "../service";
import { createSegmentationStore } from "../store";
import { render, testHost } from "../testing/host";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import { TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";
import { draftVertexCount, editor, pointer, triangle } from "./fixtures/canvas";

allowSlowRunner();

// Camera A is the side camera (edited first, staged); camera B is the front camera on the canvas.
const A_KEY = frameInstanceKey("side-0", "instance-side");
const B_KEY = frameInstanceKey("frame-0", "instance-empty");

type Editor = Awaited<ReturnType<typeof editor>>;

/** A staged polygon on camera A, then a drawing of an empty instance on camera B. */
async function twoCameras(tool: "polygon" | "quick"): Promise<Editor> {
  const result = await editor(createSeedDocument());
  const { store } = result;
  await act(async () => {
    await store.getState().loadFrameWindow("video-side", 0, 0.8);
  });
  act(() => {
    store.getState().setCurrentFrame("side-0");
    store.getState().addPolygon("instance-side", triangle);
    store.getState().setEditing(false);
    store.getState().setCurrentFrame("frame-0");
    store.getState().startDrawing("instance-empty", tool);
  });
  return result;
}

function canvas(): Element {
  return screen.getByRole("img", { name: "Frame polygons" });
}

function polygonCount(observation: unknown): number {
  const value = observation as { kind?: string; polygons?: unknown[] } | undefined;
  return value?.kind === "polygons" ? value.polygons!.length : 0;
}

function quickPoints(): number {
  return canvas().querySelectorAll("[data-quick-point]").length;
}

const triggers = {
  "Ctrl+Z": () => {
    fireEvent.keyDown(screen.getByLabelText("Segmentation canvas"), { key: "z", ctrlKey: true });
  },
  "Cmd+Z": () => {
    fireEvent.keyDown(screen.getByLabelText("Segmentation canvas"), { key: "z", metaKey: true });
  },
  "tree Ctrl+Z": () => {
    // Focus in the instance tree: the shortcut is forwarded to the canvas.
    fireEvent.keyDown(screen.getByRole("treeitem", { name: /Person side/ }), {
      key: "z",
      ctrlKey: true,
    });
  },
  "app-bar Undo": () => {
    fireEvent.click(screen.getByRole("button", { name: "Undo annotation" }));
  },
  "panel Undo": () => {
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  },
} as const;
type Trigger = keyof typeof triggers;

/** Mounts the control the trigger uses: the app-bar menu or the panel's submission controls. */
function mountControls(trigger: Trigger, result: Editor): void {
  if (trigger === "app-bar Undo") {
    act(() => {
      testHost().session.setState({
        open: true,
        sourceReady: true,
        runtime: { store: result.store } as unknown as SegmentationRuntime,
      });
    });
    render(<SegmentationActionMenu />);
  } else if (trigger === "panel Undo") {
    render(<SubmissionControls store={result.store} />);
  }
}

afterEach(() => {
  cleanup();
  act(() => {
    testHost().session.setState({
      open: false,
      runtime: undefined,
      strokeFrameId: undefined,
      draftHistory: undefined,
    });
  });
});

describe("undo while drawing", () => {
  it.each(Object.keys(triggers) as Trigger[])(
    "%s removes the newest polygon vertex on B and leaves A's staged edit alone",
    async (trigger) => {
      const result = await twoCameras("polygon");
      const { store } = result;
      mountControls(trigger, result);
      const staged = store.getState().stagedOperations;
      const aObservation = store.getState().document!.annotations[A_KEY];
      expect(staged).toHaveLength(1);
      // The seed's polygon plus the staged one.
      expect(polygonCount(aObservation)).toBe(2);
      for (const [x, y] of [
        [96, 54],
        [288, 54],
        [288, 162],
      ]) {
        pointer(canvas(), "pointerdown", x!, y!);
      }
      expect(draftVertexCount()).toBe(3);
      expect(testHost().session.getState().strokeFrameId).toBe("frame-0");

      act(triggers[trigger]);
      expect(draftVertexCount()).toBe(2);
      expect(store.getState().drawing).toEqual({
        instanceId: "instance-empty",
        frameId: "frame-0",
      });
      expect(store.getState().stagedOperations).toBe(staged);
      expect(store.getState().document!.annotations[A_KEY]).toBe(aObservation);

      act(triggers[trigger]);
      act(triggers[trigger]);
      expect(draftVertexCount()).toBe(0);
      expect(store.getState().drawing).toBeDefined();
      // An empty draft no longer claims a camera.
      expect(testHost().session.getState().strokeFrameId).toBeUndefined();
      expect(store.getState().stagedOperations).toBe(staged);

      // The draft is empty: the next undo only leaves drawing, history unchanged.
      act(triggers[trigger]);
      expect(store.getState().drawing).toBeUndefined();
      expect(store.getState().stagedOperations).toBe(staged);
      expect(store.getState().canRedo).toBe(false);
      expect(store.getState().document!.annotations[A_KEY]).toBe(aObservation);

      // Out of drawing, undo reaches the staged history again: A's polygon, one step.
      act(triggers[trigger]);
      expect(store.getState().stagedOperations).toHaveLength(0);
      expect(polygonCount(store.getState().document!.annotations[A_KEY])).toBe(1);
      expect(store.getState().canRedo).toBe(true);
      store.getState().dispose();
    },
  );

  it("Backspace removes the newest polygon vertex like undo", async () => {
    const { store } = await twoCameras("polygon");
    pointer(canvas(), "pointerdown", 96, 54);
    pointer(canvas(), "pointerdown", 288, 54);
    fireEvent.keyDown(screen.getByLabelText("Segmentation canvas"), { key: "Backspace" });
    expect(draftVertexCount()).toBe(1);
    expect(store.getState().stagedOperations).toHaveLength(1);
    store.getState().dispose();
  });

  it.each(["Ctrl+Z", "Cmd+Z", "app-bar Undo"] as const)(
    "%s removes the newest quick point on B, asks for the mask again, and clears it with the last point",
    async (trigger) => {
      const result = await twoCameras("quick");
      const { store, service } = result;
      // jsdom has no 2D canvas; the preview image is cosmetic.
      Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
        configurable: true,
        value: () => undefined,
      });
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
      mountControls(trigger, result);
      const staged = store.getState().stagedOperations;
      const aObservation = store.getState().document!.annotations[A_KEY];
      pointer(canvas(), "pointerdown", 200, 100);
      pointer(canvas(), "pointerdown", 220, 110);
      await waitFor(() => {
        expect(requests).toHaveLength(2);
      });
      await waitFor(() => {
        expect(canvas().querySelector("image")).not.toBeNull();
      });
      expect(quickPoints()).toBe(2);

      act(triggers[trigger]);
      await waitFor(() => {
        expect(requests).toHaveLength(3);
      });
      expect(requests[2]!.points).toHaveLength(1);
      expect(quickPoints()).toBe(1);
      expect(store.getState().drawing).toBeDefined();
      expect(store.getState().stagedOperations).toBe(staged);
      expect(store.getState().document!.annotations[A_KEY]).toBe(aObservation);

      // The last point goes without a request, and the draft mask with it.
      act(triggers[trigger]);
      expect(requests).toHaveLength(3);
      expect(quickPoints()).toBe(0);
      expect(canvas().querySelector("image")).toBeNull();
      expect(store.getState().drawing).toBeDefined();

      act(triggers[trigger]);
      expect(store.getState().drawing).toBeUndefined();
      expect(store.getState().stagedOperations).toBe(staged);
      expect(store.getState().document!.annotations[B_KEY]).toBeUndefined();
      store.getState().dispose();
    },
  );

  it("redo while drawing keeps the draft and the history", async () => {
    const { store } = await twoCameras("polygon");
    act(() => {
      // Something to redo: undo A's edit before drawing again.
      store.getState().cancelDrawing();
      undoSegmentationEdit(store, testHost().session);
      store.getState().startDrawing("instance-empty", "polygon");
    });
    expect(store.getState().canRedo).toBe(true);
    pointer(canvas(), "pointerdown", 96, 54);
    pointer(canvas(), "pointerdown", 288, 54);
    const viewport = screen.getByLabelText("Segmentation canvas");
    fireEvent.keyDown(viewport, { key: "z", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(viewport, { key: "y", ctrlKey: true });
    fireEvent.keyDown(viewport, { key: "z", metaKey: true, shiftKey: true });
    expect(draftVertexCount()).toBe(2);
    expect(store.getState().drawing).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(0);
    expect(store.getState().canRedo).toBe(true);
    store.getState().dispose();
  });

  it("undo on another camera's canvas reaches the draft where it is drawn", async () => {
    const store = createSegmentationStore(
      createMockSegmentationService({
        document: createSeedDocument(),
        controls: { delayMs: 0, streamDelayMs: 0 },
      }),
    );
    await store.getState().initialize();
    await store.getState().loadFrameWindow("video-side", 0, 0.8);
    store.getState().setCreationTool("polygon");
    store.getState().setCurrentFrame("frame-0");
    store.getState().addPolygon("instance-empty", triangle);
    store.getState().setEditing(false);
    // The drawing starts on the side camera's canvas.
    store.getState().setCurrentFrame("side-0");
    store.getState().startDrawing("instance-1");
    Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
      configurable: true,
      value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    });
    const sideUrl = store
      .getState()
      .document!.frames.find((frame) => frame.id === "side-0")!.imageUrl;
    render(
      <>
        <SegmentationCanvas decodedFrame={TEST_DECODED_FRAME} store={store} frameId="frame-0" />
        <SegmentationCanvas
          decodedFrame={TEST_DECODED_FRAME}
          store={store}
          frameId="side-0"
          imageUrl={sideUrl}
        />
      </>,
    );
    const [front, side] = screen.getAllByRole("img", { name: "Frame polygons" });
    pointer(side!, "pointerdown", 20, 20);
    pointer(side!, "pointerdown", 60, 20);
    const vertices = () =>
      side!.querySelector("polyline")?.getAttribute("points")?.trim().split(/\s+/).length ?? 0;
    expect(vertices()).toBe(2);
    const staged = store.getState().stagedOperations;
    expect(front).toBeDefined();
    fireEvent.keyDown(screen.getAllByLabelText("Segmentation canvas")[0]!, {
      key: "z",
      ctrlKey: true,
    });
    expect(vertices()).toBe(1);
    expect(store.getState().stagedOperations).toBe(staged);
    store.getState().dispose();
  });
});

describe("undo without a draft", () => {
  it("steps back one staged edit at a time, newest first, across cameras", async () => {
    const store = createSegmentationStore(
      createMockSegmentationService({
        document: createSeedDocument(),
        controls: { delayMs: 0, streamDelayMs: 0 },
      }),
    );
    await store.getState().initialize();
    await store.getState().loadFrameWindow("video-side", 0, 0.8);
    const { session } = testHost();
    const count = (key: string) => {
      const observation = store.getState().document!.annotations[key];
      return observation?.kind === "polygons" ? observation.polygons.length : 0;
    };
    store.getState().setCurrentFrame("frame-0");
    store.getState().addPolygon("instance-empty", triangle);
    store.getState().setCurrentFrame("side-0");
    store.getState().addPolygon("instance-side", triangle);
    store.getState().setCurrentFrame("frame-0");
    store.getState().addPolygon("instance-empty", [
      { x: 0.5, y: 0.5 },
      { x: 0.7, y: 0.5 },
      { x: 0.7, y: 0.7 },
    ]);
    store.getState().setEditing(false);
    const steps = [[count(B_KEY), count(A_KEY), store.getState().stagedOperations.length]];
    for (let i = 0; i < 3; i++) {
      undoSegmentationEdit(store, session);
      steps.push([count(B_KEY), count(A_KEY), store.getState().stagedOperations.length]);
    }
    // [front polygons, side polygons, staged]: newest (front) first, then side, then front.
    expect(steps).toEqual([
      [2, 2, 3],
      [1, 2, 2],
      [1, 1, 1],
      [0, 1, 0],
    ]);
    redoSegmentationEdit(store);
    expect([count(B_KEY), count(A_KEY)]).toEqual([1, 1]);
    store.getState().dispose();
  });
});

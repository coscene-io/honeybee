/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";

import { countsFromRuns, runsFromIntervals } from "../maskCodec";
import { maskArea, maskOf, polygonsOf } from "../maskGeometry";
import { frameInstanceKey } from "../service";
import type { SegmentationDocument } from "../types";
import { editor, fixture, pointer } from "./fixtures/canvas";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

afterEach(cleanup);

const key = frameInstanceKey("frame-0", "instance-1");

/** Column-major intervals of rectangles [x0, x1) × [y0, y1), minus optional holes. */
function maskCounts(
  width: number,
  height: number,
  rects: [number, number, number, number][],
  holes: [number, number, number, number][] = [],
): string {
  const bits = new Uint8Array(width * height);
  for (const [value, list] of [
    [1, rects],
    [0, holes],
  ] as const) {
    for (const [x0, x1, y0, y1] of list) {
      for (let x = x0; x < x1; x++) {
        for (let y = y0; y < y1; y++) {
          bits[x * height + y] = value;
        }
      }
    }
  }
  const intervals: number[] = [];
  for (let index = 0; index < bits.length; index++) {
    if (bits[index] === 1 && (index === 0 || bits[index - 1] !== 1)) {
      intervals.push(index);
    }
    if (bits[index] === 1 && (index === bits.length - 1 || bits[index + 1] !== 1)) {
      intervals.push(index + 1);
    }
  }
  return countsFromRuns(runsFromIntervals(Uint32Array.from(intervals), width, height));
}

function withMask(
  rects: [number, number, number, number][],
  holes: [number, number, number, number][] = [],
): { document: SegmentationDocument; counts: string } {
  const document = fixture();
  const width = document.videos[0]!.width!;
  const height = document.videos[0]!.height!;
  const counts = maskCounts(width, height, rects, holes);
  document.annotations[key] = {
    frameId: "frame-0",
    instanceId: "instance-1",
    kind: "mask",
    mask: { counts, width, height },
  };
  document.annotationSummaries[key] = {
    polygonCount: 0,
    pointCount: 0,
    maskArea: maskArea(counts),
  };
  return { document, counts };
}

function canvas() {
  return screen.getByRole("img", { name: "Frame polygons" });
}

describe("mask edit", () => {
  it("double-clicking a mask edits it with the brush and keeps it a mask", async () => {
    const { document } = withMask([[100, 400, 100, 300]]);
    const { store } = await editor(document);
    const original = store.getState().document!.annotations[key]!;

    act(() => {
      pointer(canvas(), "dblclick", 200, 200);
    });

    expect(store.getState().editing).toBe(true);
    expect(store.getState().focus).toEqual({ type: "instance", id: "instance-1" });
    // Opening a mask converts nothing: the observation, and the staged history, are untouched.
    expect(store.getState().document!.annotations[key]).toEqual(original);
    expect(store.getState().stagedOperations).toHaveLength(0);
    const tools = screen.getByTestId("edit-tools");
    expect(within(tools).getByRole("button", { name: /Brush/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(tools).getByRole("button", { name: /Convert to polygons/ })).toBeDefined();
    expect(canvas().style.cursor).toBe("none");
    // Only the double-clicked instance is affected.
    expect(
      maskOf(store.getState().document!.annotations[frameInstanceKey("frame-0", "instance-2")]),
    ).toBeUndefined();
  });

  it("toggles the original without losing a stroke, the frame or instance scope", async () => {
    const { document } = withMask([[100, 400, 100, 300]]);
    const { store } = await editor(document);
    expect(screen.getByText(/Double-click a mask/)).toBeDefined();
    pointer(canvas(), "dblclick", 200, 200);
    act(() => {
      store.getState().setViewMode("instance");
    });
    pointer(canvas(), "pointerdown", 600, 400);
    pointer(canvas(), "pointerup", 600, 400);
    const { currentFrameId, stagedOperations, document: painted } = store.getState();
    expect(stagedOperations).toHaveLength(1);
    const toggle = { key: "O", shiftKey: true };
    fireEvent.keyDown(canvas(), toggle);
    fireEvent.keyDown(canvas(), { ...toggle, repeat: true });
    fireEvent.keyUp(canvas(), toggle);
    expect(store.getState().viewMode).toBe("original");
    expect(screen.queryByTestId("edit-tools")).toBeNull();
    fireEvent.keyDown(canvas(), toggle);
    expect(store.getState().viewMode).toBe("instance");
    expect(screen.getByTestId("edit-tools")).toBeDefined();
    expect(store.getState().currentFrameId).toBe(currentFrameId);
    expect(store.getState().document).toBe(painted);
    expect(store.getState().stagedOperations).toBe(stagedOperations);
  });

  it("paints and erases after moving the toolbar and resizing, one undo step each", async () => {
    const { document, counts } = withMask([[100, 400, 100, 300]]);
    const { store } = await editor(document);
    act(() => {
      pointer(canvas(), "dblclick", 200, 200);
    });
    const area = () => maskArea(maskOf(store.getState().document!.annotations[key])!.counts);
    const before = area();
    const handle = screen.getByTitle("Move brush toolbar");
    Object.defineProperty(handle, "setPointerCapture", { value: jest.fn() });
    const drag = (type: string, clientX: number, clientY: number) => {
      const event = new MouseEvent(type, { clientX, clientY, bubbles: true });
      Object.defineProperty(event, "pointerId", { value: 1 });
      fireEvent(handle, event);
    };
    drag("pointerdown", 10, 20);
    drag("pointermove", 110, 220);
    drag("pointerup", 110, 220);
    fireEvent.lostPointerCapture(handle);
    drag("pointermove", 210, 320);
    expect(screen.getByTestId("edit-tools").style.transform).toMatch(/100px.*200px/);
    fireEvent.change(screen.getByRole("slider", { name: "Brush size" }), {
      target: { value: "18" },
    });
    expect(screen.getByText("18px")).toBeDefined();

    pointer(canvas(), "pointerdown", 600, 400);
    pointer(canvas(), "pointermove", 650, 400);
    expect(canvas().querySelector('[data-testid="brush-stroke"]')).not.toBeNull();
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1" });
    fireEvent.keyDown(canvas(), { key: "ArrowUp" });
    expect(screen.getByText("18px")).toBeDefined();
    pointer(canvas(), "pointerup", 650, 400);
    const painted = area();
    expect(painted).toBeGreaterThan(before);
    expect(store.getState().stagedOperations).toHaveLength(1);
    expect(store.getState().document!.annotations[key]!.kind).toBe("mask");

    fireEvent.click(screen.getByRole("button", { name: /Eraser/ }));
    pointer(canvas(), "pointerdown", 200, 200);
    pointer(canvas(), "pointerup", 200, 200);
    expect(area()).toBeLessThan(painted);
    expect(store.getState().stagedOperations).toHaveLength(2);

    act(() => {
      store.getState().undo();
      store.getState().undo();
    });
    expect(maskOf(store.getState().document!.annotations[key])?.counts).toBe(counts);
  });

  it("converting a mask with a hole shows what is lost, and Undo restores the mask", async () => {
    const { document, counts } = withMask([[100, 400, 100, 300]], [[200, 250, 150, 200]]);
    const { store } = await editor(document);
    act(() => {
      pointer(canvas(), "dblclick", 120, 120);
    });
    fireEvent.click(screen.getByRole("button", { name: /Convert to polygons/ }));
    const loss = screen.getByTestId("mask-conversion-loss");
    expect(loss.textContent).toContain("1 hole(s) will be filled");
    // Nothing changes until the user confirms.
    expect(store.getState().document!.annotations[key]!.kind).toBe("mask");
    fireEvent.click(screen.getByTestId("confirm-mask-conversion"));

    const converted = store.getState().document!.annotations[key]!;
    expect(converted.kind).toBe("polygons");
    expect(polygonsOf(converted).length).toBeGreaterThan(0);
    expect(store.getState().stagedOperations).toHaveLength(1);

    act(() => {
      store.getState().undo();
    });
    expect(maskOf(store.getState().document!.annotations[key])?.counts).toBe(counts);
  });

  it("rejects a lossy mask confirmation when playback changes the source frame", async () => {
    const { document } = withMask([[100, 400, 100, 300]], [[200, 250, 150, 200]]);
    const original = document.annotations[key]!;
    const next = frameInstanceKey("frame-1", "instance-1");
    document.annotations[next] = { ...original, frameId: "frame-1" };
    document.annotationSummaries[next] = document.annotationSummaries[key]!;
    const { store } = await editor(document);
    act(() => {
      pointer(canvas(), "dblclick", 120, 120);
    });
    fireEvent.click(screen.getByRole("button", { name: /Convert to polygons/ }));
    act(() => {
      store.getState().setCurrentFrame("frame-1");
    });
    fireEvent.click(screen.getByTestId("confirm-mask-conversion"));
    expect(store.getState().document?.annotations[key]).toEqual(original);
    expect(store.getState().document?.annotations[next]).toEqual(document.annotations[next]);
    expect(store.getState().stagedOperations).toHaveLength(0);
  });

  it("keeps editing a converted mask when one of its polygons is picked", async () => {
    // Two separate rectangles: two connected components, so two polygons.
    const { document } = withMask([
      [100, 200, 100, 200],
      [400, 500, 100, 200],
    ]);
    const { store } = await editor(document);
    act(() => {
      pointer(canvas(), "dblclick", 150, 150);
      store.getState().convertToPolygons("instance-1");
    });
    const polygons = polygonsOf(store.getState().document!.annotations[key]);
    expect(polygons).toHaveLength(2);
    act(() => {
      store.getState().setFocus({ type: "polygon", id: polygons[1]!.id });
    });
    expect(store.getState().editing).toBe(true);
    expect(polygonsOf(store.getState().document!.annotations[key])).toHaveLength(2);
    // Polygon observations offer the reverse conversion instead of the brush.
    expect(screen.queryByRole("button", { name: /Brush/ })).toBeNull();
    const convert = globalThis.document.querySelector<HTMLButtonElement>(
      '[data-tool="convert-to-mask"]',
    )!;
    act(() => {
      convert.focus();
    });
    fireEvent.click(convert);
    expect(globalThis.document.activeElement).toBe(screen.getByTestId("segmentation-viewport"));
    expect(store.getState().document!.annotations[key]!.kind).toBe("mask");
  });

  it("forwards view and history shortcuts from the tree to the canvas", async () => {
    const { store, container } = await editor(fixture());
    const viewportKeys: string[] = [];
    screen
      .getByTestId("segmentation-viewport")
      .addEventListener("keydown", (event) =>
        viewportKeys.push(`${event.shiftKey ? "Shift+" : ""}${event.key}`),
      );
    const row = container.querySelector('[data-node-id="instance-1"]')!;
    act(() => {
      store.getState().renameInstance("instance-1", "renamed");
    });
    expect(store.getState().stagedOperations).toHaveLength(1);
    fireEvent.keyDown(row, { key: "F", shiftKey: true });
    fireEvent.keyDown(row, { key: "z", metaKey: true });
    // Arrows and Enter stay with the tree and the app.
    fireEvent.keyDown(row, { key: "ArrowRight" });
    expect(viewportKeys).toEqual(["Shift+F", "z"]);
    expect(store.getState().stagedOperations).toHaveLength(0);
  });
});

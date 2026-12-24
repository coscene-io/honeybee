/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import i18n from "i18next";

import KeyListener from "@foxglove/studio-base/components/KeyListener";
import { KeyboardShortcutsDialog } from "@foxglove/studio-base/components/PlaybackControls/KeyboardShortcutsDialog";

import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import { SubmissionControls } from "../components/WorkflowControls";
import { polygonsOf } from "../maskGeometry";
import { frameInstanceKey } from "../service";
import { createSegmentationStore } from "../store";
import { render, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import { scaledFrame, TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";
import { openViewTools } from "../testing/viewTools";

allowSlowRunner();

installSegmentationTestHost();

function pointer(
  target: Element,
  type: string,
  x: number,
  y: number,
  button = 0,
  modifiers: MouseEventInit = {},
): void {
  fireEvent(
    target,
    new MouseEvent(type, { clientX: x, clientY: y, button, bubbles: true, ...modifiers }),
  );
}
/** Click (press + release without moving) on a vertex handle. */
function clickVertex(
  canvas: Element,
  handle: Element,
  x: number,
  y: number,
  modifiers: MouseEventInit = {},
): void {
  pointer(handle, "pointerdown", x, y, 0, modifiers);
  pointer(canvas, "pointerup", x, y, 0, modifiers);
}

/** Indices of the selected vertices, in drawing order. */
function selectedVertices(): number[] {
  return screen
    .getAllByTestId("vertex-handle-visible")
    .flatMap((handle, index) => (handle.getAttribute("data-selected") === "true" ? [index] : []));
}

async function setup(fitScale = 0.5) {
  localStorage.clear();
  const document = createSeedDocument();
  document.frames = document.frames.slice(0, 2);
  document.annotations = Object.fromEntries(
    Object.entries(document.annotations).filter(([, a]) =>
      document.frames.some((f) => f.id === a.frameId),
    ),
  );
  const store = createSegmentationStore(
    createMockSegmentationService({ document, controls: { delayMs: 0 } }),
  );
  await store.getState().initialize();
  // These tests draw polygons; the default tool is quick annotation.
  store.getState().setCreationTool("polygon");
  store.getState().setFocus({ type: "instance", id: "instance-1" });
  store.getState().setEditing(true);
  // Model the real SVG viewBox's fit matrix, including letterbox offset and the current content transform.
  Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
    configurable: true,
    value(this: SVGElement) {
      // The native view's matrix(a b c d e f) carries the Image panel's zoom and pan.
      const matrix = this.getAttribute("transform")
        ?.match(/matrix\(([^)]*)\)/)?.[1]
        ?.split(/\s+/)
        .map(Number);
      const zoom = matrix?.[0] ?? 1;
      return {
        a: fitScale * zoom,
        b: 0,
        c: 0,
        d: fitScale * zoom,
        e: 100 + (matrix?.[4] ?? 0) * fitScale,
        f: 50 + (matrix?.[5] ?? 0) * fitScale,
      };
    },
  });
  Object.defineProperty(SVGElement.prototype, "setPointerCapture", {
    configurable: true,
    value: jest.fn(),
  });
  Object.defineProperty(SVGElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: () => true,
  });
  Object.defineProperty(SVGElement.prototype, "releasePointerCapture", {
    configurable: true,
    value: jest.fn(function (this: SVGElement) {
      this.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
    }),
  });
  const result = render(<SegmentationCanvas decodedFrame={TEST_DECODED_FRAME} store={store} />);
  const viewport = screen.getByRole("group", { name: "Annotation viewport" });
  Object.defineProperty(viewport, "getBoundingClientRect", {
    value: () => ({ x: 100, y: 50, width: 480, height: 270 }),
  });
  const canvas = screen.getByRole("img", { name: "Frame polygons" });
  const content = () => canvas.querySelector("g[transform]")!;
  const transform = () => content().getAttribute("transform");
  const points = () =>
    polygonsOf(
      store.getState().document!.annotations[frameInstanceKey("frame-0", "instance-1")],
    )[0]!.points;
  const handle = () =>
    screen.getByRole("button", { name: "Vertex 1 of polygon instance-1-polygon-0" });
  return { ...result, store, viewport, canvas, content, transform, points, handle };
}

it.each(["space", "middle", "right"])(
  "pans over a vertex with %s without geometry edits or history",
  async (gesture) => {
    const { viewport, canvas, handle, store } = await setup();
    const before = store.getState().document;
    if (gesture === "space") {
      fireEvent.keyDown(viewport, { key: " " });
      pointer(canvas, "pointermove", 175, 125);
      fireEvent.pointerEnter(handle());
      expect(canvas.style.cursor).toBe("grab");
    }
    const button = gesture === "middle" ? 1 : gesture === "right" ? 2 : 0;
    pointer(handle(), "pointerdown", 180, 130, button);
    pointer(canvas, "pointermove", 230, 160, button);
    pointer(canvas, "pointerup", 230, 160, button);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(store.getState().document).toBe(before);
    expect(store.getState().stagedOperations).toHaveLength(0);
    fireEvent.keyUp(window, { key: " " });
  },
);

it("opens a contextual vertex menu for a right click and never for a right drag returning to origin", async () => {
  const { canvas, handle, points, store } = await setup();
  const x = points()[0]!.x * 480 + 100,
    y = points()[0]!.y * 270 + 50;
  pointer(handle(), "pointerdown", x, y, 2);
  pointer(canvas, "pointerup", x + 1, y, 2);
  expect(screen.getByRole("menuitem", { name: "Delete vertex" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  pointer(handle(), "pointerdown", x, y, 2);
  pointer(canvas, "pointermove", x + 10, y, 2);
  pointer(canvas, "pointermove", x, y, 2);
  pointer(canvas, "pointerup", x, y, 2);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(store.getState().stagedOperations).toHaveLength(0);
});

it.each(["pointercancel", "blur", "visibility"])(
  "discards geometry preview after %s and accepts the next gesture",
  async (cancel) => {
    const { canvas, handle, points, store } = await setup();
    const original = points();
    pointer(handle(), "pointerdown", 180, 130);
    pointer(canvas, "pointermove", 230, 160);
    if (cancel === "blur") {
      fireEvent.blur(window);
    } else if (cancel === "visibility") {
      const hidden = jest.spyOn(document, "hidden", "get").mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      hidden.mockRestore();
    } else {
      fireEvent(canvas, new Event(cancel, { bubbles: true }));
    }
    pointer(canvas, "pointerup", 230, 160);
    expect(points()).toEqual(original);
    expect(store.getState().stagedOperations).toHaveLength(0);
    pointer(handle(), "pointerdown", 180, 130);
    pointer(canvas, "pointermove", 230, 160);
    pointer(canvas, "pointerup", 230, 160);
    expect(store.getState().stagedOperations).toHaveLength(1);
  },
);

it("clears a stale preview when a drag returns inside the click threshold", async () => {
  const { canvas, handle, points, store } = await setup();
  const original = points();
  pointer(handle(), "pointerdown", 180, 130);
  pointer(canvas, "pointermove", 230, 160);
  pointer(canvas, "pointermove", 181, 130);
  pointer(canvas, "pointerup", 181, 130);
  expect(points()).toEqual(original);
  expect(store.getState().stagedOperations).toHaveLength(0);
});

it("commits a vertex drag when pointer capture is lost before pointerup", async () => {
  const { canvas, handle, points, store } = await setup();
  const original = points();
  pointer(handle(), "pointerdown", 180, 130);
  pointer(canvas, "pointermove", 230, 160);
  await act(async () => {
    handle().dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
  });
  expect(points()).not.toEqual(original);
  expect(store.getState().stagedOperations).toHaveLength(1);
  pointer(canvas, "pointerup", 230, 160);
  expect(store.getState().stagedOperations).toHaveLength(1);
});

it("preserves a drawing draft through temporary pan, peek, cancellation and contextual navigation", async () => {
  const { store, viewport, canvas, content, rerender } = await setup();
  act(() => {
    store.getState().startDrawing("instance-1");
  });
  pointer(canvas, "pointerdown", 150, 100);
  pointer(canvas, "pointerdown", 250, 100);
  pointer(canvas, "pointerdown", 200, 200);
  const expectDraftStyle = () => {
    const scale = (content() as SVGGraphicsElement).getScreenCTM()!.a;
    const outline = canvas.querySelector("polyline")!;
    expect(Number(outline.getAttribute("stroke-width")) * scale).toBeCloseTo(4 / 3);
    const dots = outline.parentElement!.querySelectorAll("circle");
    expect(dots).toHaveLength(3);
    for (const dot of dots) {
      expect(Number(dot.getAttribute("r")) * 2 * scale).toBeCloseTo(10.5);
    }
  };
  expectDraftStyle();
  rerender(<SegmentationCanvas decodedFrame={scaledFrame(1.25)} store={store} />);
  expectDraftStyle();
  const count = store.getState().stagedOperations.length;
  fireEvent.keyDown(viewport, { key: " " });
  pointer(canvas, "pointerdown", 150, 100);
  pointer(canvas, "pointermove", 170, 120);
  fireEvent.blur(window);
  fireEvent.keyDown(viewport, { key: "o" });
  pointer(canvas, "pointerdown", 220, 220);
  fireEvent.keyUp(window, { key: "o" });
  pointer(canvas, "pointerdown", 150, 100, 2);
  pointer(canvas, "pointerup", 150, 100, 2);
  expect(screen.queryByRole("menuitem", { name: "Delete vertex" })).toBeNull();
  expect(
    screen.getByRole("menuitem", { name: "Finish polygon" }).getAttribute("aria-disabled"),
  ).not.toBe("true");
  expect(store.getState().stagedOperations).toHaveLength(count);
  fireEvent.click(screen.getByRole("menuitem", { name: "Finish polygon" }));
  const polygons = polygonsOf(
    store.getState().document!.annotations[frameInstanceKey("frame-0", "instance-1")],
  );
  expect(polygons.at(-1)!.points).toHaveLength(3);
});

it("uses a single composite Tab entry, constant 10.5px dots, no keyboard ring and 1/10 image pixel nudges", async () => {
  const { viewport, canvas, content, handle, points, store, rerender } = await setup();
  const original = points()[0]!;
  expect(viewport.tabIndex).toBe(0);
  expect(canvas.querySelectorAll('[tabindex="0"]')).toHaveLength(0);
  expect(handle().getAttribute("tabindex")).toBe("-1");
  const core = screen.getAllByTestId("vertex-handle-visible")[0]!;
  const scale = () => (content() as SVGGraphicsElement).getScreenCTM()!.a;
  const visualDiameter = () =>
    (Number(core.getAttribute("r")) * 2 + Number(core.getAttribute("stroke-width"))) * scale();
  expect(core.getAttribute("data-selected")).toBe("false");
  expect(visualDiameter()).toBeCloseTo(10.5);
  // Arrow keys never select a point; a click does.
  fireEvent.keyDown(viewport, { key: "ArrowRight" });
  expect(core.getAttribute("data-selected")).toBe("false");
  expect(points()[0]).toEqual(original);
  clickVertex(canvas, handle(), 180, 130);
  expect(core.getAttribute("data-selected")).toBe("true");
  expect(visualDiameter()).toBeCloseTo(10.5);
  fireEvent.pointerEnter(handle());
  expect(core.getAttribute("data-highlighted")).toBe("true");
  expect(visualDiameter()).toBeCloseTo(10.5);
  expect(screen.queryByTestId("vertex-focus-ring")).toBeNull();
  const expectHitArea = () => {
    expect(visualDiameter()).toBeCloseTo(10.5);
    expect(Number(handle().getAttribute("r")) * scale() * 2).toBeCloseTo(16);
  };
  expectHitArea();
  rerender(<SegmentationCanvas decodedFrame={scaledFrame(1.25)} store={store} />);
  expectHitArea();
  // The selected point moves directly, with no Enter / point-editing step.
  fireEvent.keyDown(viewport, { key: "ArrowRight" });
  fireEvent.keyDown(viewport, { key: "ArrowRight" });
  fireEvent.keyDown(viewport, { key: "ArrowUp" });
  expect(points()[0]!.y).toBeCloseTo(original.y - 1 / 540);
  fireEvent.keyDown(viewport, { key: "ArrowDown", shiftKey: true });
  expect(points()[0]!.x).toBeCloseTo(original.x + 2 / 960);
  expect(points()[0]!.y).toBeCloseTo(original.y + 9 / 540);
  expect(core.getAttribute("data-selected")).toBe("true");
  fireEvent.keyDown(viewport, { key: "Escape" });
  const history = store.getState().stagedOperations.length;
  fireEvent.keyDown(viewport, { key: "ArrowRight" });
  expect(store.getState().stagedOperations).toHaveLength(history);
  expect(fireEvent.keyDown(viewport, { key: "Tab" })).toBe(true);
});

it.each([
  { key: "F10", shiftKey: true, direction: "ArrowRight", removed: 0, next: 0 },
  { key: "ContextMenu", shiftKey: false, direction: "ArrowLeft", removed: 3, next: 2 },
])(
  "deletes the selected vertex via the $key menu key and keeps the neighbouring point selected",
  async (keys) => {
    const { viewport, points, store } = await setup();
    const square = [
      { x: 0.1, y: 0.1 },
      { x: 0.4, y: 0.1 },
      { x: 0.4, y: 0.4 },
      { x: 0.1, y: 0.4 },
    ];
    act(() => {
      store.getState().setPolygonPoints("instance-1-polygon-0", square);
      viewport.focus();
    });
    const history = store.getState().stagedOperations.length;
    const canvas = screen.getByRole("img", { name: "Frame polygons" });
    clickVertex(
      canvas,
      screen.getByRole("button", {
        name: `Vertex ${keys.removed + 1} of polygon instance-1-polygon-0`,
      }),
      148,
      keys.removed === 0 ? 77 : 158,
    );
    expect(selectedVertices()).toEqual([keys.removed]);
    fireEvent.keyDown(viewport, { key: keys.key, shiftKey: keys.shiftKey });
    const focus = screen.getByRole("menuitem", { name: "Focus polygon" });
    await waitFor(() => {
      expect(document.activeElement).toBe(focus);
    });
    fireEvent.keyDown(focus, { key: "ArrowDown" });
    const remove = screen.getByRole("menuitem", { name: "Delete vertex" });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(remove, { key: "Enter" });
    await waitFor(() => {
      expect(document.activeElement).toBe(viewport);
    });
    expect(points()).toEqual(square.filter((_point, i) => i !== keys.removed));
    expect(store.getState().stagedOperations).toHaveLength(history + 1);
    expect(selectedVertices()).toEqual([keys.next]);
    // Arrows move the selected point instead of selecting another one.
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(selectedVertices()).toEqual([keys.next]);
    expect(store.getState().stagedOperations).toHaveLength(history + 2);
  },
);

it.each(["minimum", "draft", "running", "stopping"] as const)(
  "keeps the keyboard vertex menu safe during %s",
  async (mode) => {
    const { viewport, points, store } = await setup();
    act(() => {
      store.getState().setPolygonPoints("instance-1-polygon-0", [
        { x: 0.1, y: 0.1 },
        { x: 0.4, y: 0.1 },
        { x: 0.4, y: 0.4 },
      ]);
      viewport.focus();
    });
    clickVertex(
      screen.getByRole("img", { name: "Frame polygons" }),
      screen.getByRole("button", { name: "Vertex 1 of polygon instance-1-polygon-0" }),
      148,
      77,
    );
    act(() => {
      if (mode === "draft") {
        store.getState().startDrawing("instance-1");
      } else if (mode === "running" || mode === "stopping") {
        store.setState({ propagation: { status: mode, processedFrames: 0 } });
      }
    });
    const before = points();
    const history = store.getState().stagedOperations;
    fireEvent.keyDown(viewport, { key: "F10", shiftKey: true });
    if (mode === "minimum") {
      expect(
        screen.getByRole("menuitem", { name: "Delete vertex" }).getAttribute("aria-disabled"),
      ).toBe("true");
    } else {
      expect(screen.queryByRole("menuitem", { name: "Delete vertex" })).toBeNull();
    }
    if (mode === "running" || mode === "stopping") {
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(points()).toEqual(before);
    expect(store.getState().stagedOperations).toBe(history);
  },
);

it("routes canvas undo/redo and the visible Redo button while leaving inputs and toolbar keys alone", async () => {
  const { store, viewport, points, handle } = await setup();
  const original = points();
  render(<SubmissionControls store={store} />);
  expect(screen.getByRole("button", { name: "Redo" })).toHaveProperty("disabled", true);
  clickVertex(screen.getByRole("img", { name: "Frame polygons" }), handle(), 180, 130);
  fireEvent.keyDown(viewport, { key: "ArrowRight" });
  const edited = points();
  fireEvent.keyDown(viewport, { key: "z", metaKey: true });
  expect(points()).toEqual(original);
  expect(screen.getByRole("button", { name: "Redo" })).toHaveProperty("disabled", false);
  fireEvent.keyDown(within(openViewTools()).getByLabelText("Overlay opacity"), {
    key: "z",
    metaKey: true,
    shiftKey: true,
  });
  expect(points()).toEqual(original);
  fireEvent.keyDown(viewport, { key: "z", metaKey: true, shiftKey: true });
  expect(points()).toEqual(edited);
  fireEvent.keyDown(viewport, { key: "z", ctrlKey: true });
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  expect(points()).toEqual(edited);
  expect(
    fireEvent.keyDown(within(openViewTools()).getByRole("button", { name: "Pan" }), { key: " " }),
  ).toBe(true);
});

it("contains canvas key events while native controls retain normal event ownership", async () => {
  const { viewport } = await setup();
  const native = jest.fn();
  document.addEventListener("keydown", native);
  try {
    fireEvent.keyDown(viewport, { key: " " });
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(native).not.toHaveBeenCalled();
    fireEvent.keyUp(viewport, { key: " " });
    fireEvent.keyDown(within(openViewTools()).getByRole("button", { name: "Pan" }), { key: " " });
    fireEvent.keyDown(within(openViewTools()).getByLabelText("Overlay opacity"), {
      key: "ArrowRight",
    });
    expect(native).toHaveBeenCalledTimes(2);
  } finally {
    document.removeEventListener("keydown", native);
  }
});

it.each(["fill", "edge", "background"])(
  "temporary Space pans over %s without selecting or editing",
  async (region) => {
    const { canvas, viewport, store } = await setup();
    const target =
      region === "fill"
        ? canvas.querySelector('[data-instance-id="instance-2"] path')!
        : region === "edge"
          ? canvas.querySelector('[data-instance-id="instance-1"] path[stroke]')!
          : canvas;
    const focus = store.getState().focus,
      selection = store.getState().selection;
    fireEvent.keyDown(viewport, { key: " " });
    pointer(target, "pointerdown", 250, 150);
    pointer(canvas, "pointermove", 290, 170);
    pointer(canvas, "pointerup", 290, 170);
    expect(store.getState().focus).toEqual(focus);
    expect(store.getState().selection).toEqual(selection);
    expect(store.getState().stagedOperations).toHaveLength(0);
    fireEvent.keyUp(window, { key: " " });
  },
);

it("keeps annotation context menu portal events out of global playback", async () => {
  const { canvas, handle, points, store } = await setup();
  const playback = jest.fn();
  render(
    <KeyListener
      global
      keyDownHandlers={{ " ": playback, ArrowDown: playback }}
      keyUpHandlers={{ " ": playback }}
    />,
  );
  const x = points()[0]!.x * 480 + 100,
    y = points()[0]!.y * 270 + 50;
  pointer(handle(), "pointerdown", x, y, 2);
  pointer(canvas, "pointerup", x, y, 2);
  const menu = screen.getByRole("menu");
  fireEvent.keyDown(menu, { key: "ArrowDown" });
  expect(playback).not.toHaveBeenCalled();
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
  });
  expect(store.getState().stagedOperations).toHaveLength(0);
});

it("closes annotation portals and disables navigation when propagation locks the editor", async () => {
  const { store, canvas, handle, points, transform } = await setup();
  const x = points()[0]!.x * 480 + 100,
    y = points()[0]!.y * 270 + 50;
  pointer(handle(), "pointerdown", x, y, 2);
  pointer(canvas, "pointerup", x, y, 2);
  expect(screen.getByRole("menu")).toBeTruthy();
  act(() => {
    store.setState({ propagation: { status: "running", processedFrames: 0 } });
  });
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
  });
  expect(within(openViewTools()).getByRole("button", { name: "Pan" })).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.wheel(canvas, { deltaY: -100, clientX: 200, clientY: 150 });
  expect(transform()).toBe("matrix(1 0 0 1 0 0)");
  expect(store.getState().stagedOperations).toHaveLength(0);
});

describe("Studio keyboard shortcuts dialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("opens from ? on the focused canvas without any annotation-owned dialog", async () => {
    const { viewport } = await setup();
    render(<KeyboardShortcutsDialog />);
    expect(screen.queryByRole("dialog")).toBeNull();
    viewport.focus();
    fireEvent.keyDown(viewport, { key: "?" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    expect(screen.queryByText("标注操作")).toBeNull();
  });

  it("opens from the view popover and the canvas context menu", async () => {
    const { canvas, handle, points } = await setup();
    render(<KeyboardShortcutsDialog />);
    fireEvent.click(within(openViewTools()).getByRole("button", { name: "Keyboard shortcuts" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Keyboard shortcuts" }), {
      key: "Escape",
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const x = points()[0]!.x * 480 + 100,
      y = points()[0]!.y * 270 + 50;
    pointer(handle(), "pointerdown", x, y, 2);
    pointer(canvas, "pointerup", x, y, 2);
    fireEvent.click(screen.getByRole("menuitem", { name: "Keyboard shortcuts" }));
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
  });
});

describe("polygon editing keys and multi-point selection", () => {
  // Five points in the empty top band of the frame. Screen = (100 + 480x, 50 + 270y).
  const outline = [
    { x: 0.1, y: 0.1 },
    { x: 0.4, y: 0.1 },
    { x: 0.4, y: 0.2 },
    { x: 0.25, y: 0.22 },
    { x: 0.1, y: 0.2 },
  ];
  const screenOf = (p: { x: number; y: number }) => ({ x: 100 + 480 * p.x, y: 50 + 270 * p.y });
  async function outlined() {
    const result = await setup();
    act(() => {
      result.store.getState().setPolygonPoints("instance-1-polygon-0", outline);
    });
    const vertex = (index: number) =>
      screen.getByRole("button", {
        name: `Vertex ${index + 1} of polygon instance-1-polygon-0`,
      });
    const click = (index: number, modifiers: MouseEventInit = {}) => {
      const at = screenOf(outline[index]!);
      clickVertex(result.canvas, vertex(index), at.x, at.y, modifiers);
    };
    const selected = () =>
      screen
        .getAllByTestId("vertex-handle-visible")
        .map((el, index) => [index, el.getAttribute("data-selected")] as const)
        .filter(([, value]) => value === "true")
        .map(([index]) => index);
    return { ...result, vertex, click, selected };
  }

  it("Enter starts editing a selected polygon and Enter again finishes without losing edits", async () => {
    const { store, viewport, points } = await setup();
    act(() => {
      store.getState().setSelection([{ type: "polygon", id: "instance-1-polygon-0" }]);
      store.getState().setEditing(false);
    });
    expect(screen.queryAllByRole("button", { name: /^Vertex/ })).toHaveLength(0);
    fireEvent.keyDown(viewport, { key: "Enter" });
    expect(store.getState().editing).toBe(true);
    expect(screen.queryAllByRole("button", { name: /^Vertex/ }).length).toBeGreaterThan(0);
    clickVertex(
      screen.getByRole("img", { name: "Frame polygons" }),
      screen.getByRole("button", { name: "Vertex 1 of polygon instance-1-polygon-0" }),
      180,
      130,
    );
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    const edited = points();
    fireEvent.keyDown(viewport, { key: "Enter" });
    expect(store.getState().editing).toBe(false);
    expect(screen.queryAllByRole("button", { name: /^Vertex/ })).toHaveLength(0);
    expect(points()).toEqual(edited);
    // The point selection does not survive leaving edit mode.
    fireEvent.keyDown(viewport, { key: "Enter" });
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(points()).toEqual(edited);
  });

  it("Enter does nothing without a selected polygon, and focuses the owner of a selected polygon", async () => {
    const { store, viewport } = await setup();
    act(() => {
      store.getState().setEditing(false);
    });
    fireEvent.keyDown(viewport, { key: "Enter" });
    expect(store.getState().editing).toBe(false);
    act(() => {
      store.getState().setFocus(undefined);
      store.getState().setSelection([{ type: "polygon", id: "instance-2-polygon-0" }]);
    });
    fireEvent.keyDown(viewport, { key: "Enter" });
    expect(store.getState().editing).toBe(true);
    expect(store.getState().focus).toEqual({ type: "instance", id: "instance-2" });
  });

  it("Shift+click builds a multi-selection and arrows move every selected point together", async () => {
    const { viewport, click, selected, points, store } = await outlined();
    click(0);
    expect(selected()).toEqual([0]);
    click(1, { shiftKey: true });
    click(3, { shiftKey: true });
    expect(selected()).toEqual([0, 1, 3]);
    click(1, { shiftKey: true });
    expect(selected()).toEqual([0, 3]);
    const history = store.getState().stagedOperations.length;
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    fireEvent.keyDown(viewport, { key: "ArrowDown", shiftKey: true });
    const moved = points();
    for (const index of [0, 3]) {
      expect(moved[index]!.x).toBeCloseTo(outline[index]!.x + 1 / 960);
      expect(moved[index]!.y).toBeCloseTo(outline[index]!.y + 10 / 540);
    }
    for (const index of [1, 2, 4]) {
      expect(moved[index]).toEqual(outline[index]);
    }
    expect(store.getState().stagedOperations).toHaveLength(history + 2);
    // Selection stays after moving; a plain click collapses it to one point.
    expect(selected()).toEqual([0, 3]);
    click(2);
    expect(selected()).toEqual([2]);
  });

  it("stops a group nudge at the image edge without distorting the shape", async () => {
    const { viewport, click, points } = await outlined();
    click(0);
    click(1, { shiftKey: true });
    // Push left: point 0 is at x=0.1 (96px), so 10 presses of Shift+Left would exceed it.
    for (let i = 0; i < 12; i++) {
      fireEvent.keyDown(viewport, { key: "ArrowLeft", shiftKey: true });
    }
    const moved = points();
    expect(moved[0]!.x).toBeCloseTo(0);
    expect(moved[1]!.x - moved[0]!.x).toBeCloseTo(outline[1]!.x - outline[0]!.x);
  });

  it("drag-selects points with a rectangle over empty canvas, then moves and deletes them together", async () => {
    const { canvas, viewport, selected, points, store } = await outlined();
    const history = store.getState().stagedOperations.length;
    pointer(canvas, "pointerdown", 110, 56);
    expect(screen.queryByTestId("selection-rectangle")).toBeNull();
    pointer(canvas, "pointermove", 300, 90);
    expect(screen.getByTestId("selection-rectangle")).toBeTruthy();
    pointer(canvas, "pointerup", 300, 90);
    expect(screen.queryByTestId("selection-rectangle")).toBeNull();
    // Rectangle covers x 0.02–0.42 and y 0.02–0.15: the two top points.
    expect(selected()).toEqual([0, 1]);
    expect(store.getState().stagedOperations).toHaveLength(history);
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(points()[0]!.x).toBeCloseTo(outline[0]!.x + 1 / 960);
    expect(points()[1]!.x).toBeCloseTo(outline[1]!.x + 1 / 960);
    fireEvent.keyDown(viewport, { key: "Delete" });
    expect(points()).toHaveLength(3);
    expect(points().map((p) => p.y)).toEqual([0.2, 0.22, 0.2]);
  });

  it("Shift+rectangle adds to the selection and a plain click on empty canvas clears it", async () => {
    const { canvas, click, selected } = await outlined();
    click(4);
    pointer(canvas, "pointerdown", 110, 56, 0, { shiftKey: true });
    pointer(canvas, "pointermove", 300, 90, 0, { shiftKey: true });
    pointer(canvas, "pointerup", 300, 90, 0, { shiftKey: true });
    expect(selected()).toEqual([0, 1, 4]);
    pointer(canvas, "pointerdown", 110, 56);
    pointer(canvas, "pointerup", 110, 56);
    expect(selected()).toEqual([]);
  });

  it("dragging one selected point moves every selected point by the same delta in one undo step", async () => {
    const { canvas, click, vertex, points, store } = await outlined();
    click(0);
    click(1, { shiftKey: true });
    const history = store.getState().stagedOperations.length;
    const start = screenOf(outline[0]!);
    pointer(vertex(0), "pointerdown", start.x, start.y);
    pointer(canvas, "pointermove", start.x + 24, start.y + 27);
    pointer(canvas, "pointerup", start.x + 24, start.y + 27);
    const moved = points();
    for (const index of [0, 1]) {
      expect(moved[index]!.x).toBeCloseTo(outline[index]!.x + 24 / 480);
      expect(moved[index]!.y).toBeCloseTo(outline[index]!.y + 27 / 270);
    }
    for (const index of [2, 3, 4]) {
      expect(moved[index]).toEqual(outline[index]);
    }
    expect(store.getState().stagedOperations).toHaveLength(history + 1);
  });

  it("refuses to delete selected points when fewer than three would remain", async () => {
    const { canvas, viewport, points, store } = await outlined();
    const history = store.getState().stagedOperations.length;
    pointer(canvas, "pointerdown", 110, 56);
    pointer(canvas, "pointermove", 320, 120);
    pointer(canvas, "pointerup", 320, 120);
    fireEvent.keyDown(viewport, { key: "Delete" });
    expect(points()).toEqual(outline);
    expect(store.getState().stagedOperations).toHaveLength(history);
    expect(screen.getByText(/at least 3 vertices/)).toBeTruthy();
  });
});

describe("Delete with nothing finer selected", () => {
  const key = (frameId: string, instanceId: string) => frameInstanceKey(frameId, instanceId);
  const select = (store: Awaited<ReturnType<typeof setup>>["store"], ids: string[]) => {
    act(() => {
      store.getState().setSelection(ids.map((id) => ({ type: "instance" as const, id })));
    });
  };

  it("deletes the selected instance on this frame only, tells how to undo, as one undo step", async () => {
    const { store, viewport } = await setup();
    select(store, ["instance-1"]);
    const history = store.getState().stagedOperations.length;
    fireEvent.keyDown(viewport, { key: "Delete" });
    const annotations = store.getState().document!.annotations;
    expect(annotations[key("frame-0", "instance-1")]).toBeUndefined();
    expect(annotations[key("frame-1", "instance-1")]).toBeDefined();
    expect(annotations[key("frame-0", "instance-2")]).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(history + 1);
    expect(store.getState().editing).toBe(false);
    expect(screen.getByTestId("geometry-notice").textContent).toMatch(
      /Deleted 1 annotation on this frame\. Press (⌘|Ctrl) \+ Z to undo\./,
    );
    act(() => {
      store.getState().undo();
    });
    expect(store.getState().document!.annotations[key("frame-0", "instance-1")]).toBeDefined();
    // The "press undo" notice is moot once the delete is undone.
    expect(screen.queryByTestId("geometry-notice")).toBeNull();
  });

  it("deletes every selected instance on this frame with Backspace", async () => {
    const { store, viewport } = await setup();
    act(() => {
      store.getState().setEditing(false);
    });
    select(store, ["instance-1", "instance-2"]);
    fireEvent.keyDown(viewport, { key: "Backspace" });
    const annotations = store.getState().document!.annotations;
    expect(annotations[key("frame-0", "instance-1")]).toBeUndefined();
    expect(annotations[key("frame-0", "instance-2")]).toBeUndefined();
    expect(annotations[key("frame-1", "instance-2")]).toBeDefined();
  });

  it("does not fall back to the focused node: a second press after the selection is spent does nothing", async () => {
    const { store, viewport } = await setup();
    select(store, ["instance-2"]);
    fireEvent.keyDown(viewport, { key: "Delete" });
    const history = store.getState().stagedOperations.length;
    // instance-1 is still focused, but nothing is selected any more.
    expect(store.getState().focus).toEqual({ type: "instance", id: "instance-1" });
    fireEvent.keyDown(viewport, { key: "Delete" });
    expect(store.getState().stagedOperations).toHaveLength(history);
    expect(store.getState().document!.annotations[key("frame-0", "instance-1")]).toBeDefined();
  });

  it("does nothing while Space pans, with a modifier held, or without a selection", async () => {
    const { store, viewport } = await setup();
    select(store, ["instance-1"]);
    const history = store.getState().stagedOperations.length;
    fireEvent.keyDown(viewport, { key: " " });
    fireEvent.keyDown(viewport, { key: "Delete" });
    fireEvent.keyUp(viewport, { key: " " });
    fireEvent.keyDown(viewport, { key: "Backspace", metaKey: true });
    fireEvent.keyDown(viewport, { key: "Backspace", ctrlKey: true });
    fireEvent.keyDown(viewport, { key: "Backspace", altKey: true });
    expect(store.getState().stagedOperations).toHaveLength(history);
    select(store, []);
    fireEvent.keyDown(viewport, { key: "Delete" });
    expect(store.getState().stagedOperations).toHaveLength(history);
  });
});

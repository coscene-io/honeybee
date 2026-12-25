/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";

import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import type { DecodedSegmentationFrame } from "../runtime";
import { render, testKeybindings } from "../testing/host";
import { TEST_DECODED_FRAME, scaledFrame } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";
import { setup } from "./fixtures/canvas";

allowSlowRunner();

afterEach(cleanup);

/** The mock record's camera is 960×540; the canvas shows it 1:1 unless zoomed. */
async function brushEditor(frame: DecodedSegmentationFrame = TEST_DECODED_FRAME) {
  const result = await setup();
  Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
    configurable: true,
    value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  });
  const view = (shown: DecodedSegmentationFrame) => (
    <SegmentationCanvas decodedFrame={shown} store={result.store} />
  );
  const rendered = render(view(frame));
  return {
    ...result,
    ...rendered,
    show: (shown: DecodedSegmentationFrame) => {
      act(() => {
        rendered.rerender(view(shown));
      });
    },
    /** Focus an instance with nothing on the frame: editing it paints with the brush. */
    enterBrush: () => {
      act(() => {
        result.store.getState().setFocus({ type: "instance", id: "instance-empty" });
        result.store.getState().setEditing(true);
      });
    },
    leaveBrush: () => {
      act(() => {
        result.store.getState().setEditing(false);
      });
    },
  };
}

/** The radius in source pixels, as the size slider shows it. */
function radius(): number {
  const tools = screen.getByTestId("edit-tools");
  return Number(within(tools).getByRole("slider").getAttribute("value"));
}

function canvas() {
  return screen.getByRole("img", { name: "Frame polygons" });
}

describe("initial brush size", () => {
  it("starts at about 2% of the canvas on screen, converted at the current zoom", async () => {
    const plain = await brushEditor();
    plain.enterBrush();
    // 2% of 540 CSS px = 10.8, one source pixel per CSS px.
    expect(radius()).toBe(11);
    plain.unmount();

    const zoomed = await brushEditor(scaledFrame(4));
    zoomed.enterBrush();
    // Four CSS px per source pixel: the same 10.8 CSS px on screen is 3 source pixels.
    expect(radius()).toBe(3);
  });

  it("does not change while zooming, so a stroke keeps its size", async () => {
    const { enterBrush, show } = await brushEditor();
    enterBrush();
    expect(radius()).toBe(11);
    show(scaledFrame(4));
    expect(radius()).toBe(11);
    show(scaledFrame(0.5));
    expect(radius()).toBe(11);
  });

  it("keeps the size the user chose, and is not re-sized when the brush shows again", async () => {
    const { enterBrush, leaveBrush, show } = await brushEditor();
    enterBrush();
    fireEvent.keyDown(canvas(), { key: "]" });
    expect(radius()).toBe(14);
    fireEvent.change(within(screen.getByTestId("edit-tools")).getByRole("slider"), {
      target: { value: "30" },
    });
    expect(radius()).toBe(30);

    show(scaledFrame(2));
    leaveBrush();
    enterBrush();
    expect(radius()).toBe(30);
  });

  it("is sized once: leaving and re-entering the brush after zooming keeps the first size", async () => {
    const { enterBrush, leaveBrush, show } = await brushEditor();
    enterBrush();
    expect(radius()).toBe(11);
    leaveBrush();
    show(scaledFrame(4));
    enterBrush();
    expect(radius()).toBe(11);
  });

  it("remembers the user's choice on screen, and a new canvas converts it at its zoom", async () => {
    const first = await brushEditor();
    first.enterBrush();
    fireEvent.change(within(screen.getByTestId("edit-tools")).getByRole("slider"), {
      target: { value: "40" },
    });
    // The canvas is unmounted, the app configuration (per test) is not.
    first.unmount();

    const second = await brushEditor(scaledFrame(2));
    second.enterBrush();
    // 40 CSS px remembered; at two CSS px per source pixel that is 20 source pixels.
    expect(radius()).toBe(20);
  });
});

describe("brush keyboard shortcuts", () => {
  const mode = () =>
    screen
      .getByTestId("edit-tools")
      .querySelector("[data-brush-mode][aria-pressed=true]")
      ?.getAttribute("data-brush-mode");

  it("toggles the brush and the eraser with numpad 1, not with the main row's 1", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    expect(mode()).toBe("paint");
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1" });
    expect(mode()).toBe("erase");
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1" });
    expect(mode()).toBe("paint");
    // NumLock off: the key is "End", the code is still Numpad1.
    fireEvent.keyDown(canvas(), { key: "End", code: "Numpad1" });
    expect(mode()).toBe("erase");
    fireEvent.keyDown(canvas(), { key: "1", code: "Digit1" });
    expect(mode()).toBe("erase");
    // A held key toggles once; Alt+numpad 1 belongs to the app.
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1", repeat: true });
    expect(mode()).toBe("erase");
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1", altKey: true });
    expect(mode()).toBe("erase");
  });

  it("returns focus after picking an eraser and keeps the slider's native keys", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const slider = within(screen.getByTestId("edit-tools")).getByRole("slider");
    act(() => {
      slider.focus();
    });
    expect(fireEvent.keyDown(slider, { key: "ArrowUp" })).toBe(true);
    // Numpad 1 (End with NumLock off) is not a slider key here.
    expect(fireEvent.keyDown(slider, { key: "End", code: "Numpad1" })).toBe(false);
    expect(radius()).toBe(11);
    expect(mode()).toBe("paint");
    expect(document.activeElement).toBe(slider);
    fireEvent.click(screen.getByRole("button", { name: /Eraser/ }));
    expect(mode()).toBe("erase");
    expect(document.activeElement).toBe(screen.getByTestId("segmentation-viewport"));
    fireEvent.keyDown(document.activeElement!, { key: "End", code: "Numpad1" });
    expect(mode()).toBe("paint");
  });

  it("passes only Alt+Digit1 to the global marker shortcut, including on Option layouts", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const mark = jest.fn();
    testKeybindings().registerHandler("moments.create", { run: mark });
    const digit = { key: "1", code: "Digit1" };
    fireEvent.keyDown(canvas(), digit);
    fireEvent.keyDown(canvas(), { ...digit, altKey: true, shiftKey: true });
    fireEvent.keyDown(canvas(), { ...digit, altKey: true, code: "Numpad1" });
    fireEvent.keyDown(screen.getByRole("slider"), { ...digit, altKey: true });
    expect(mark).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas(), { ...digit, altKey: true });
    fireEvent.keyDown(canvas(), { ...digit, altKey: true, repeat: true });
    fireEvent.keyDown(canvas(), { key: "¡", code: "Digit1", altKey: true });
    expect(mark).toHaveBeenCalledTimes(2);
    expect(mode()).toBe("paint");
  });

  it("reserves arrows for panning and original preview and suspends brush changes", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    for (const key of [" ", "o", "h"]) {
      fireEvent.keyDown(canvas(), { key });
      fireEvent.keyDown(canvas(), { key: "ArrowUp" });
      fireEvent.keyDown(canvas(), { key: "End", code: "Numpad1" });
      expect(radius()).toBe(11);
      expect(mode()).toBe("paint");
      if (key === "h") {
        fireEvent.keyDown(canvas(), { key });
      } else {
        expect(fireEvent.keyDown(canvas(), { key: "ArrowRight" })).toBe(false);
        fireEvent.keyUp(canvas(), { key });
      }
    }
    for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"]) {
      expect(fireEvent.keyDown(canvas(), { key: "ArrowUp", [modifier]: true })).toBe(true);
      expect(fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1", [modifier]: true })).toBe(
        true,
      );
    }
    expect(mode()).toBe("paint");
    expect(radius()).toBe(11);
    fireEvent.keyDown(canvas(), { key: "ArrowUp", repeat: true });
    expect(radius()).toBe(14);
  });

  it("grows with ↑ and shrinks with ↓, within 1-200 px", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    expect(radius()).toBe(11);
    fireEvent.keyDown(canvas(), { key: "ArrowUp" });
    expect(radius()).toBe(14);
    fireEvent.keyDown(canvas(), { key: "ArrowDown" });
    expect(radius()).toBe(11);
    for (let i = 0; i < 40; i++) {
      fireEvent.keyDown(canvas(), { key: "ArrowDown" });
    }
    expect(radius()).toBe(1);
    for (let i = 0; i < 60; i++) {
      fireEvent.keyDown(canvas(), { key: "ArrowUp" });
    }
    expect(radius()).toBe(200);
  });

  it("leaves ←/→ to the playback shortcuts, which step the edited camera's frames", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const step = jest.fn();
    testKeybindings().registerHandler("playback.stepBackward", { run: step });
    testKeybindings().registerHandler("playback.stepForward", { run: step });
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      fireEvent.keyDown(canvas(), { key, code: key });
    }
    expect(step).toHaveBeenCalledTimes(2);
    expect(radius()).toBe(11);
  });

  it("does nothing outside brush editing or from a text field", async () => {
    const { enterBrush, leaveBrush } = await brushEditor();
    enterBrush();
    leaveBrush();
    expect(fireEvent.keyDown(canvas(), { key: "ArrowUp" })).toBe(true);
    expect(fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1" })).toBe(true);
    enterBrush();
    const input = document.createElement("input");
    canvas().parentElement?.appendChild(input);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "1", code: "Numpad1" })).toBe(true);
    expect(radius()).toBe(11);
    expect(mode()).toBe("paint");
  });
});

describe("brush keys and focus", () => {
  const mode = () =>
    screen
      .getByTestId("edit-tools")
      .querySelector("[data-brush-mode][aria-pressed=true]")
      ?.getAttribute("data-brush-mode");

  it("returns focus to the viewport after the size slider is released", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const slider = within(screen.getByTestId("edit-tools")).getByRole("slider");
    act(() => {
      slider.focus();
      fireEvent.pointerUp(slider);
    });
    expect(document.activeElement).toBe(screen.getByTestId("segmentation-viewport"));
  });

  it("does not let numpad 1 with NumLock off (End) drag the slider to its maximum", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const slider = within(screen.getByTestId("edit-tools")).getByRole("slider");
    const notPrevented = fireEvent.keyDown(slider, { key: "End", code: "Numpad1" });
    expect(notPrevented).toBe(false);
    expect(fireEvent.keyDown(slider, { key: "End", code: "End" })).toBe(true);
  });

  it("sends brush keys pressed on the empty page to the edited canvas, and nothing else", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const press = (init: KeyboardEventInit, target: HTMLElement = document.body) => {
      act(() => {
        fireEvent.keyDown(target, init);
      });
    };
    expect(mode()).toBe("paint");
    press({ key: "e", code: "KeyE" });
    expect(mode()).toBe("erase");
    press({ key: "1", code: "Numpad1" });
    expect(mode()).toBe("paint");
    const before = radius();
    press({ key: "ArrowUp", code: "ArrowUp" });
    expect(radius()).toBeGreaterThan(before);
    // Keys from controls are not forwarded.
    const slider = within(screen.getByTestId("edit-tools")).getByRole("slider");
    press({ key: "e", code: "KeyE" }, slider);
    expect(mode()).toBe("paint");
    // Modified keys and unrelated keys are not brush keys.
    press({ key: "e", code: "KeyE", metaKey: true });
    press({ key: "x", code: "KeyX" });
    expect(mode()).toBe("paint");
  });

  it("releases remapped pan on its own key, not the old Space key", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    act(() => {
      testKeybindings().setUserOverrides([
        { command: "segmentation.view.temporaryPan", chords: [{ key: "g" }] },
      ]);
    });
    fireEvent.keyDown(canvas(), { key: "g", code: "KeyG" });
    fireEvent.keyUp(window, { key: " ", code: "Space" });
    fireEvent.keyDown(canvas(), { key: "ArrowUp", code: "ArrowUp" });
    expect(radius()).toBe(11);
    fireEvent.keyUp(window, { key: "g", code: "KeyG" });
    fireEvent.keyDown(canvas(), { key: "ArrowUp", code: "ArrowUp" });
    expect(radius()).toBe(14);
  });
});

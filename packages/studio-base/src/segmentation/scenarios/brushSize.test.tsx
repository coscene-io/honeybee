/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";

import KeyListener from "@foxglove/studio-base/components/KeyListener";

import { forwardBodyBrushKey, useBodyBrushKeys } from "../bodyBrushKeys";
import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import type { DecodedSegmentationFrame } from "../runtime";
import { render } from "../testing/host";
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

  it("toggles the brush and the eraser with numpad 0 or backquote, not with numpad 1", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    expect(mode()).toBe("paint");
    fireEvent.keyDown(canvas(), { key: "0", code: "Numpad0" });
    expect(mode()).toBe("erase");
    fireEvent.keyDown(canvas(), { key: "0", code: "Numpad0" });
    expect(mode()).toBe("paint");
    // NumLock off: the key is "Insert", the code is still Numpad0.
    fireEvent.keyDown(canvas(), { key: "Insert", code: "Numpad0" });
    expect(mode()).toBe("erase");
    // Backquote, whatever character the layout types for it.
    fireEvent.keyDown(canvas(), { key: "`", code: "Backquote" });
    expect(mode()).toBe("paint");
    fireEvent.keyDown(canvas(), { key: "·", code: "Backquote" });
    expect(mode()).toBe("erase");
    // Numpad 1 (also End with NumLock off), the main row's 0 and 1 and Shift+` (~) do nothing.
    fireEvent.keyDown(canvas(), { key: "1", code: "Numpad1" });
    fireEvent.keyDown(canvas(), { key: "End", code: "Numpad1" });
    fireEvent.keyDown(canvas(), { key: "0", code: "Digit0" });
    fireEvent.keyDown(canvas(), { key: "1", code: "Digit1" });
    fireEvent.keyDown(canvas(), { key: "~", code: "Backquote", shiftKey: true });
    expect(mode()).toBe("erase");
    // A held key toggles once; Alt, Ctrl and Meta chords belong to the app.
    fireEvent.keyDown(canvas(), { key: "0", code: "Numpad0", repeat: true });
    fireEvent.keyDown(canvas(), { key: "`", code: "Backquote", repeat: true });
    fireEvent.keyDown(canvas(), { key: "0", code: "Numpad0", altKey: true });
    fireEvent.keyDown(canvas(), { key: "`", code: "Backquote", metaKey: true });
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
    // The slider keeps its native keys; the toggle keys are not forwarded from it.
    expect(fireEvent.keyDown(slider, { key: "0", code: "Numpad0" })).toBe(true);
    expect(mode()).toBe("paint");
    expect(radius()).toBe(11);
    expect(mode()).toBe("paint");
    expect(document.activeElement).toBe(slider);
    fireEvent.click(screen.getByRole("button", { name: /Eraser/ }));
    expect(mode()).toBe("erase");
    expect(document.activeElement).toBe(screen.getByTestId("segmentation-viewport"));
    fireEvent.keyDown(document.activeElement!, { key: "Insert", code: "Numpad0" });
    expect(mode()).toBe("paint");
  });

  it("passes only Alt+Digit1 to the global marker shortcut, including on Option layouts", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const mark = jest.fn();
    render(<KeyListener global keyDownHandlers={{ Digit1: mark, Numpad0: mark }} />);
    const digit = { key: "1", code: "Digit1" };
    fireEvent.keyDown(canvas(), digit);
    fireEvent.keyDown(canvas(), { ...digit, altKey: true, shiftKey: true });
    fireEvent.keyDown(canvas(), { ...digit, altKey: true, code: "Numpad0" });
    fireEvent.keyDown(screen.getByRole("slider"), { ...digit, altKey: true });
    expect(mark).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas(), { ...digit, altKey: true });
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
      fireEvent.keyDown(canvas(), { key: "0", code: "Numpad0" });
      fireEvent.keyDown(canvas(), { key: "`", code: "Backquote" });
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
      for (const key of [
        { key: "Insert", code: "Numpad0" },
        { key: "`", code: "Backquote" },
      ]) {
        expect(fireEvent.keyDown(canvas(), { ...key, [modifier]: true })).toBe(true);
      }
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
    render(<KeyListener global keyDownHandlers={{ ArrowLeft: step, ArrowRight: step }} />);
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      fireEvent.keyDown(canvas(), { key });
    }
    expect(step).toHaveBeenCalledTimes(2);
    expect(radius()).toBe(11);
  });

  it("does nothing outside brush editing or from a text field", async () => {
    const { enterBrush, leaveBrush } = await brushEditor();
    enterBrush();
    leaveBrush();
    expect(fireEvent.keyDown(canvas(), { key: "ArrowUp" })).toBe(true);
    expect(fireEvent.keyDown(canvas(), { key: "Insert", code: "Numpad0" })).toBe(true);
    expect(fireEvent.keyDown(canvas(), { key: "`", code: "Backquote" })).toBe(true);
    enterBrush();
    const input = document.createElement("input");
    canvas().parentElement?.appendChild(input);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "0", code: "Numpad0" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Insert", code: "Numpad0" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "`", code: "Backquote" })).toBe(true);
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

  it("sends brush keys pressed on the empty page to the edited canvas, and nothing else", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const press = (init: KeyboardEventInit, target: HTMLElement = document.body) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      act(() => {
        target.dispatchEvent(event);
        forwardBodyBrushKey(event);
      });
    };
    expect(mode()).toBe("paint");
    press({ key: "e", code: "KeyE" });
    expect(mode()).toBe("erase");
    press({ key: "0", code: "Numpad0" });
    expect(mode()).toBe("paint");
    press({ key: "`", code: "Backquote" });
    expect(mode()).toBe("erase");
    press({ key: "1", code: "Numpad1" });
    press({ key: "~", code: "Backquote", shiftKey: true });
    expect(mode()).toBe("erase");
    press({ key: "`", code: "Backquote" });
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
});

describe("backquote on the empty page", () => {
  function BodyKeys() {
    useBodyBrushKeys({ active: true });
    return undefined;
  }

  it("toggles the brush without showing the panel quick actions, and leaves ~ to them", async () => {
    const { enterBrush } = await brushEditor();
    enterBrush();
    const mode = () =>
      screen
        .getByTestId("edit-tools")
        .querySelector("[data-brush-mode][aria-pressed=true]")
        ?.getAttribute("data-brush-mode");
    const quickActions = jest.fn();
    render(<BodyKeys />);
    render(<KeyListener global keyDownHandlers={{ Backquote: quickActions, "~": quickActions }} />);
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "`",
          code: "Backquote",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(mode()).toBe("erase");
    expect(quickActions).not.toHaveBeenCalled();
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "~",
          code: "Backquote",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(mode()).toBe("erase");
    expect(quickActions).toHaveBeenCalledTimes(1);
  });
});

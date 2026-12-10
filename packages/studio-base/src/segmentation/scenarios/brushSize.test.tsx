/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";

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

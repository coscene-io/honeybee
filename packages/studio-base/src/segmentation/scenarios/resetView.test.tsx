/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";

import { GlobalPropagationLock } from "../components/GlobalPropagationLock";
import { SegmentationPanelOverlay } from "../components/SegmentationPanelOverlay";
import { SegmentationWorkbench } from "../components/SegmentationWorkbench";
import type { DecodedSegmentationFrame } from "../runtime";
import { createTestBridge, installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { scaledFrame, TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";
import { openViewTools } from "../testing/viewTools";

allowSlowRunner();

installSegmentationTestHost();

afterEach(() => {
  cleanup();
  testHost().session.setState({ runtime: undefined, open: false });
});

const reset = jest.fn();
const viewControls = {
  reset,
  hasModifiedView: () => false,
  zoom: jest.fn(),
  panBy: jest.fn(),
  wheel: jest.fn(),
  mouseDown: jest.fn(),
};

/** The Image panel's frame as the entry publishes it, zoomed or at fit. */
function panelFrame(view: "zoomed" | "fit"): DecodedSegmentationFrame {
  const zoomed = view === "zoomed";
  return { ...(zoomed ? scaledFrame(2) : TEST_DECODED_FRAME), viewControls, viewModified: zoomed };
}

async function setup() {
  reset.mockClear();
  const runtime = createMockSegmentationRuntime();
  await runtime.initialize();
  testHost().session.setState({ runtime, open: true });
  const view = (frame: DecodedSegmentationFrame, source: "ready" | "loading" = "ready") => (
    <SegmentationWorkbench
      runtime={runtime}
      decodedFrame={frame}
      sourceReady={source === "ready"}
    />
  );
  const result = render(view(panelFrame("fit")));
  return { ...result, runtime, view };
}

const resetButton = () => screen.queryByRole("button", { name: "Reset view" });

/** Hovers the button's wrapper (a disabled button gets no pointer events) and reads the tooltip. */
async function hoverHint(): Promise<string> {
  fireEvent.mouseOver(resetButton()!.parentElement!);
  return (await screen.findByRole("tooltip")).textContent;
}

describe("reset view over the Image panel", () => {
  it("shows only while the panel's view is zoomed, resets the panel's camera and agrees with the toolbox", async () => {
    const { rerender, view } = await setup();
    expect(resetButton()).toBeNull();
    expect(within(openViewTools()).getByText(/^Fit · /)).toBeTruthy();

    rerender(view(panelFrame("zoomed")));
    // The toolbox no longer claims the view is fitted.
    expect(within(openViewTools()).queryByText(/^Fit · /)).toBeNull();
    // One name for the control: the tooltip repeats it with the Fit shortcut it shares.
    expect(await hoverHint()).toBe("Reset viewF");
    fireEvent.click(resetButton()!);
    expect(reset).toHaveBeenCalledTimes(1);

    // The panel reports the reset with its next frame.
    rerender(view(panelFrame("fit")));
    expect(resetButton()).toBeNull();
  });

  it("is disabled under the global propagation lock, which explains itself", async () => {
    const { rerender, view, runtime } = await setup();
    const lockedView = (frame: DecodedSegmentationFrame) => (
      <>
        {view(frame)}
        <GlobalPropagationLock />
      </>
    );
    rerender(lockedView(panelFrame("zoomed")));
    act(() => {
      runtime.store.setState({ propagation: { status: "running", processedFrames: 0 } });
    });
    const button = resetButton()!;
    expect(button).toHaveProperty("disabled", true);
    // The whole app sits under the lock's dialog, which names what runs and offers Stop.
    const lock = screen.getByRole("dialog", { name: "Live propagation lock" });
    expect(within(lock).getByRole("button", { name: /Stop/ })).toBeTruthy();
    let root: HTMLElement = button;
    while (root.parentElement !== document.body) {
      root = root.parentElement!;
    }
    expect(root.inert).toBe(true);
    // So the button adds no tooltip of its own.
    fireEvent.mouseOver(button.parentElement!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(button);
    expect(reset).not.toHaveBeenCalled();
  });

  it("explains a frame still loading, locked exactly when the canvas's navigation is", async () => {
    const { rerender, view } = await setup();
    rerender(view(panelFrame("zoomed"), "loading"));
    expect(resetButton()).toHaveProperty("disabled", true);
    expect(within(openViewTools()).getByRole("button", { name: "Fit" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(await hoverHint()).toBe("Available once the frame finishes loading");
    fireEvent.click(resetButton()!);
    expect(reset).not.toHaveBeenCalled();

    rerender(view(panelFrame("zoomed")));
    expect(resetButton()).toHaveProperty("disabled", false);
    expect(within(openViewTools()).getByRole("button", { name: "Fit" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("stays reachable beside the submit queue panel, which covers the view tools", async () => {
    const { rerender, view } = await setup();
    rerender(view(panelFrame("zoomed")));
    expect(resetButton()!.parentElement!.dataset.beside).toBe("toolbox");
    act(() => {
      testHost().session.setState((session) => ({
        workflow: { ...session.workflow, open: true },
      }));
    });
    expect(resetButton()!.parentElement!.dataset.beside).toBe("queue");
    fireEvent.click(resetButton()!);
    expect(reset).toHaveBeenCalledTimes(1);
  });
});

it("tells the panel bridge while the overlay covers the panel", async () => {
  const runtime = createMockSegmentationRuntime();
  await runtime.initialize();
  const bridge = createTestBridge();
  render(<SegmentationPanelOverlay panelId="panel-1" coverPanel={bridge.coverPanel} />);
  expect(bridge.overlayCovers()).toBe(false);
  act(() => {
    testHost().session.setState({
      runtime,
      open: true,
      surfaces: { "panel-1": { imageUrl: "data:image/png;base64,x", sourceReady: true } },
    });
  });
  expect(bridge.overlayCovers()).toBe(true);
  act(() => {
    testHost().session.setState({ open: false });
  });
  expect(bridge.overlayCovers()).toBe(false);
});

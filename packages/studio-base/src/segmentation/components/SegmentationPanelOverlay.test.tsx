/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, screen } from "@testing-library/react";

import { SegmentationPanelOverlay } from "./SegmentationPanelOverlay";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

jest.mock("@foxglove/studio-base/components/PanelToolbar", () => ({
  PANEL_TOOLBAR_MIN_HEIGHT: 30,
}));
const mockSubscribePipeline = () => () => {};
jest.mock("@foxglove/studio-base/components/MessagePipeline", () => ({
  useMessagePipelineGetter: () => () => ({ playerState: {} }),
  // A stable no-op: effects depend on its identity.
  useMessagePipelineSubscribe: () => mockSubscribePipeline,
}));
jest.mock("./SegmentationWorkbench", () => ({
  SegmentationWorkbench: ({
    imageUrl,
    onClaimFocus,
  }: {
    imageUrl?: string;
    onClaimFocus?: () => void;
  }) => (
    <div
      role="img"
      aria-label="Workbench"
      data-image={imageUrl ?? "pending"}
      onClick={onClaimFocus}
    />
  ),
}));

describe("SegmentationPanelOverlay", () => {
  it("sits below the panel header and withholds mismatched pixels", async () => {
    const runtime = createMockSegmentationRuntime();
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    testHost().session.setState({
      runtime,
      panelId: "image-panel",
      open: true,
      surfaces: { "image-panel": { imageUrl: "data:image/png;base64,decoded", sourceReady: true } },
    });
    const { container, unmount } = render(<SegmentationPanelOverlay panelId="image-panel" />);
    expect(getComputedStyle(container.querySelector("div")!).getPropertyValue("inset")).toMatch(
      /^30px\s/,
    );
    expect(screen.getByRole("img", { name: "Workbench" }).getAttribute("data-image")).toContain(
      "decoded",
    );
    act(() => {
      testHost().session.setState({
        surfaces: {
          "image-panel": { imageUrl: "data:image/png;base64,decoded", sourceReady: false },
        },
      });
    });
    expect(screen.getByRole("img", { name: "Workbench" }).getAttribute("data-image")).toBe(
      "pending",
    );
    unmount();
    runtime.dispose();
    testHost().session.setState({
      runtime: undefined,
      panelId: undefined,
      open: false,
      surfaces: {},
    });
  });

  it("mounts a workbench on every open camera, not only the focused one", async () => {
    const runtime = createMockSegmentationRuntime();
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    testHost().session.setState({
      runtime,
      open: true,
      panelId: "left",
      surfaces: {
        left: { frameId: "frame-0", imageUrl: "data:image/png;base64,left", sourceReady: true },
        right: { frameId: "side-0", imageUrl: "data:image/png;base64,right", sourceReady: true },
      },
    });
    const { unmount } = render(
      <>
        <SegmentationPanelOverlay panelId="left" />
        <SegmentationPanelOverlay panelId="right" />
      </>,
    );
    const images = screen.getAllByRole("img", { name: "Workbench" }).map((button) => {
      return button.getAttribute("data-image");
    });
    expect(images).toEqual([expect.stringContaining("left"), expect.stringContaining("right")]);
    unmount();
    runtime.dispose();
    testHost().session.setState({
      runtime: undefined,
      panelId: undefined,
      open: false,
      surfaces: {},
    });
  });

  it("syncs sourceReady to the claimed camera's surface when switching focus between panels", async () => {
    const runtime = createMockSegmentationRuntime();
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    testHost().session.setState({
      runtime,
      open: true,
      panelId: "left",
      sourceReady: false,
      surfaces: {
        left: { frameId: "frame-0", imageUrl: "data:image/png;base64,left", sourceReady: false },
        right: { frameId: "side-0", imageUrl: "data:image/png;base64,right", sourceReady: true },
      },
    });
    const { unmount } = render(
      <>
        <SegmentationPanelOverlay panelId="left" />
        <SegmentationPanelOverlay panelId="right" />
      </>,
    );
    const workbenches = screen.getAllByRole("img", { name: "Workbench" });
    act(() => {
      workbenches[1]!.click();
    });
    expect(testHost().session.getState().panelId).toBe("right");
    expect(testHost().session.getState().sourceReady).toBe(true);
    unmount();
    runtime.dispose();
    testHost().session.setState({
      runtime: undefined,
      panelId: undefined,
      open: false,
      sourceReady: true,
      surfaces: {},
    });
  });
});

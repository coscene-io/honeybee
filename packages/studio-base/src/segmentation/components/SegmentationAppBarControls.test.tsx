/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { ThemeProvider } from "@mui/material/styles";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { CoreDataContext } from "@foxglove/studio-base/context/CoreDataContext";
import MockCurrentLayoutProvider from "@foxglove/studio-base/providers/CurrentLayoutProvider/MockCurrentLayoutProvider";
import { createMuiTheme } from "@foxglove/theme";

import { SEGMENTATION_FEATURE_FLAG } from "../featureFlag";
import { registerSegmentationCanvas, type SegmentationCanvasEntry } from "../segmentationChrome";
import { SegmentationAppBarControls } from "./SegmentationAppBarControls";
import { createCoreDataSourceStore } from "../testing/coreDataSource";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument, setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

const theme = createMuiTheme("light", "en");

function canvas(
  panelId: string,
  topic: string,
): SegmentationCanvasEntry & { inline: jest.Mock; maximize: jest.Mock } {
  const inline = jest.fn();
  const maximize = jest.fn();
  return { panelId, topic, enterInline: inline, enterMaximize: maximize, inline, maximize };
}

let core = createCoreDataSourceStore();

function renderBar(): void {
  render(
    <CoreDataContext.Provider value={core}>
      <ThemeProvider theme={theme}>
        <MockCurrentLayoutProvider>
          <SegmentationAppBarControls />
        </MockCurrentLayoutProvider>
      </ThemeProvider>
    </CoreDataContext.Provider>,
  );
}

beforeEach(() => {
  window.cosConfig = {
    FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
  } as typeof window.cosConfig;
  core = createCoreDataSourceStore();
});

afterEach(() => {
  window.cosConfig = undefined;
  testHost().chrome.setState({ canvases: [] });
  testHost().session.setState({
    runtime: undefined,
    open: false,
    panelId: undefined,
    workflow: { open: false, nonce: 0 },
  });
});

describe("SegmentationAppBarControls", () => {
  it("stays hidden until an image panel can enter annotation", () => {
    renderBar();
    expect(screen.queryByTestId("segmentation-app-bar")).toBeNull();
  });

  it("opens and maximizes the only canvas from the app bar", () => {
    const only = canvas("panel-1", "/camera/head_rgbd/h264");
    const unregister = registerSegmentationCanvas(testHost().chrome, only);
    renderBar();
    fireEvent.click(screen.getByTitle("Edit spatial annotation"));
    fireEvent.click(screen.getByRole("button", { name: "Maximize and edit spatial annotation" }));
    expect(only.inline).toHaveBeenCalledTimes(1);
    expect(only.maximize).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("Edit spatial annotation").textContent).toBe(
      "Edit spatial annotation",
    );
    act(() => {
      unregister();
    });
    expect(screen.queryByTitle("Edit spatial annotation")).toBeNull();
  });

  it("hides the entry for a source without a cloud record", () => {
    core = createCoreDataSourceStore({ dataSourceId: "file" });
    const unregister = registerSegmentationCanvas(testHost().chrome, canvas("panel-1", "/camera"));
    renderBar();
    expect(screen.queryByTestId("segmentation-app-bar")).toBeNull();
    expect(screen.queryByTitle("Edit spatial annotation")).toBeNull();
    act(() => {
      unregister();
    });
  });

  it("hides the entry while the rollout flag is off, even on a cloud record", () => {
    window.cosConfig = undefined;
    const unregister = registerSegmentationCanvas(testHost().chrome, canvas("panel-1", "/camera"));
    renderBar();
    expect(screen.queryByTestId("segmentation-app-bar")).toBeNull();
    act(() => {
      unregister();
    });
  });

  it("enters annotation on one click when several image panels are open", () => {
    const head = canvas("head", "/camera/head_rgbd/h264");
    const torso = canvas("torso", "/camera/torso_rgbd/h264");
    registerSegmentationCanvas(testHost().chrome, head);
    registerSegmentationCanvas(testHost().chrome, torso);
    renderBar();
    expect(
      screen.queryByRole("button", { name: "Maximize and edit spatial annotation" }),
    ).toBeNull();
    fireEvent.click(screen.getByTitle("Edit spatial annotation"));
    expect(screen.queryByRole("dialog", { name: "选择画布" })).toBeNull();
    expect(head.inline).toHaveBeenCalledTimes(1);
    expect(torso.inline).not.toHaveBeenCalled();
  });

  it("shows the record actions and closes the space from the app bar", async () => {
    const document = createSeedDocument();
    const runtime = createMockSegmentationRuntime(document);
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    const other = canvas("torso", "/camera/torso");
    registerSegmentationCanvas(testHost().chrome, other);
    testHost().session.setState({
      runtime,
      open: true,
      panelId: "head",
      sourceReady: true,
      workflow: { open: false, nonce: 0 },
    });
    renderBar();
    const bar = screen.getByTestId("segmentation-app-bar");
    expect(within(bar).queryByTitle("Edit spatial annotation")).toBeNull();
    expect(within(bar).getByRole("button", { name: "Undo annotation" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: "Propagate" })).toBeNull();
    expect(within(bar).getByRole("button", { name: "Submit" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: "切换画布" })).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "End annotation" }));
    expect(screen.queryByRole("dialog", { name: "Unsubmitted annotation changes" })).toBeNull();
    expect(testHost().session.getState().open).toBe(false);
    runtime.dispose();
  });

  it("asks before ending when staged edits exist and supports continue, submit, or discard", async () => {
    const document = createSeedDocument();
    const runtime = createMockSegmentationRuntime(document);
    setMockControls(runtime.service, { delayMs: 0 });
    const submitSpy = jest.spyOn(runtime.service, "submit");
    await runtime.initialize();
    testHost().session.setState({
      runtime,
      open: true,
      panelId: "head",
      sourceReady: true,
      workflow: { open: false, nonce: 0 },
    });
    renderBar();

    act(() => {
      runtime.store.getState().moveInstance("instance-1", "class-2");
      runtime.store.getState().deleteInstance("instance-2", "all");
    });

    const getBar = () => screen.getByTestId("segmentation-app-bar");
    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    expect(testHost().session.getState().open).toBe(true);
    const dialog = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    expect(
      within(dialog).getByText(
        "You have 2 staged changes that have not been submitted to the server yet.",
      ),
    ).toBeTruthy();

    // Continue annotating leaves the session open and keeps the staged edits.
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue annotating" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Unsubmitted annotation changes" })).toBeNull();
    });
    expect(testHost().session.getState().open).toBe(true);
    expect(runtime.store.getState().stagedOperations).toHaveLength(2);
    expect(submitSpy).not.toHaveBeenCalled();

    // Submit and end queues submission and closes the annotation session.
    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    const confirmSubmit = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    fireEvent.click(within(confirmSubmit).getByRole("button", { name: "Submit 2 and end" }));
    expect(testHost().session.getState().open).toBe(false);
    expect(runtime.store.getState().stagedOperations).toHaveLength(0);
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // Re-open, stage a delete, and choose Discard changes and end.
    act(() => {
      testHost().session.setState({ open: true, sourceReady: true });
      runtime.store.getState().deleteInstance("instance-1", "all");
    });
    expect(
      runtime.store.getState().document?.instances.some((item) => item.id === "instance-1"),
    ).toBe(false);
    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    const confirmDiscard = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    fireEvent.click(
      within(confirmDiscard).getByRole("button", { name: "Discard changes and end" }),
    );
    expect(testHost().session.getState().open).toBe(false);
    expect(runtime.store.getState().stagedOperations).toHaveLength(0);
    expect(
      runtime.store.getState().document?.instances.some((item) => item.id === "instance-1"),
    ).toBe(true);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it("asks before ending when an unfinished drawing draft or failed submission exists", async () => {
    const document = createSeedDocument();
    const runtime = createMockSegmentationRuntime(document);
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    testHost().session.setState({
      runtime,
      open: true,
      panelId: "head",
      sourceReady: true,
      draftHistory: { undo: () => true },
      workflow: { open: false, nonce: 0 },
    });
    renderBar();

    const getBar = () => screen.getByTestId("segmentation-app-bar");
    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    const draftDialog = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    expect(within(draftDialog).getByText(/unfinished drawing draft on the canvas/)).toBeTruthy();
    expect(within(draftDialog).queryByRole("button", { name: /^Submit/ })).toBeNull();
    fireEvent.click(within(draftDialog).getByRole("button", { name: "Discard changes and end" }));
    expect(testHost().session.getState().open).toBe(false);
    expect(testHost().session.getState().draftHistory).toBeUndefined();

    // Failed submission batch without staged edits offers opening the queue or ending anyway.
    setMockControls(runtime.service, { delayMs: 0, failNext: true });
    act(() => {
      testHost().session.setState({ open: true, sourceReady: true });
      runtime.store.getState().renameInstance("instance-1", "Will fail");
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    const failedDialog = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    expect(within(failedDialog).getByText(/1 submission batch failed/)).toBeTruthy();
    fireEvent.click(within(failedDialog).getByRole("button", { name: "Open submission queue" }));
    expect(testHost().session.getState().open).toBe(true);
    expect(testHost().session.getState().workflow.open).toBe(true);
    expect(testHost().session.getState().workflow.target).toBe("seg-submissions");

    fireEvent.click(within(getBar()).getByRole("button", { name: "End annotation" }));
    const failedAgain = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    fireEvent.click(within(failedAgain).getByRole("button", { name: "End anyway" }));
    expect(testHost().session.getState().open).toBe(false);
    runtime.dispose();
  });
});

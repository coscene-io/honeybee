/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { SegmentationActionMenu } from "./SegmentationActionMenu";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument, setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

async function open(panelId = "panel-1") {
  const document = createSeedDocument();
  document.frames = document.frames.slice(0, 3);
  const runtime = createMockSegmentationRuntime(document);
  setMockControls(runtime.service, { delayMs: 0 });
  await runtime.initialize();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
  testHost().session.setState({
    runtime,
    open: true,
    panelId,
    sourceReady: true,
    workflow: { open: false, nonce: 0 },
  });
  return runtime;
}

afterEach(() => {
  testHost().session.setState({
    runtime: undefined,
    open: false,
    panelId: undefined,
    workflow: { open: false, nonce: 0 },
  });
});

describe("SegmentationActionMenu", () => {
  it("renders nothing while no session is open", () => {
    const { container } = render(<SegmentationActionMenu />);
    expect(container.textContent).toBe("");
  });

  it("shows undo, redo and submit as three header buttons", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const names = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
    expect(names).toEqual(["Undo annotation", "Redo annotation", "Submit"]);
    expect(screen.getByRole("button", { name: "Undo annotation" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "Redo annotation" })).toHaveProperty(
      "disabled",
      true,
    );
    runtime.dispose();
  });

  it("undoes and redoes staged edits from the header icons", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      runtime.store.getState().addClass("Fresh class");
    });
    expect(screen.getByLabelText("1 staged change").textContent).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Undo annotation" }));
    expect(runtime.store.getState().stagedOperations).toHaveLength(0);
    expect(screen.queryByLabelText("1 staged change")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Redo annotation" }));
    expect(runtime.store.getState().stagedOperations).toHaveLength(1);
    runtime.dispose();
  });

  it("holds submission, version history and ending the session behind Submit", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      runtime.store.getState().addClass("Fresh class");
    });
    fireEvent.click(screen.getByRole("button", { name: /^Submit/ }));
    const menu = screen.getByRole("dialog", { name: "Submit" });
    expect(within(menu).getByRole("button", { name: "Submit 1" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(within(menu).getByLabelText("Submit message")).toBeTruthy();
    expect(within(menu).getByText(/Waiting to submit: 1/)).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Clear staged" })).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Undo" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "End annotation" }));
    // Ending with staged changes asks the user to submit or discard instead of silently leaving.
    expect(testHost().session.getState().open).toBe(true);
    const confirmDialog = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Discard changes and end" }));
    expect(testHost().session.getState().open).toBe(false);
    expect(runtime.store.getState().stagedOperations).toHaveLength(0);
    runtime.dispose();
  });

  it("highlights Submit and updates its count across sidebar rename, move, merge and delete edits", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const submitButton = () => screen.getByRole("button", { name: /^Submit/ });

    // Clean state stays restrained (outlined inherit, no count badge).
    expect(submitButton().className).toContain("MuiButton-outlined");
    expect(submitButton().className).not.toContain("MuiButton-colorWarning");
    expect(within(submitButton()).queryByLabelText(/staged change/)).toBeNull();

    act(() => {
      runtime.store.getState().renameInstance("instance-1", "Renamed person");
    });
    expect(submitButton().className).toContain("MuiButton-contained");
    expect(submitButton().className).toContain("MuiButton-colorWarning");
    expect(screen.getByLabelText("1 staged change").textContent).toBe("1");
    expect(submitButton().title).toBe("1 staged change not saved yet. Click to submit.");

    act(() => {
      runtime.store.getState().moveInstance("instance-1", "class-2");
    });
    expect(screen.getByLabelText("2 staged changes").textContent).toBe("2");
    expect(submitButton().title).toBe("2 staged changes not saved yet. Click to submit.");

    act(() => {
      runtime.store.getState().mergeInstances(["instance-2"], "instance-1");
    });
    expect(screen.getByLabelText("3 staged changes").textContent).toBe("3");

    act(() => {
      runtime.store.getState().deleteInstance("instance-1", "frame");
    });
    expect(screen.getByLabelText("4 staged changes").textContent).toBe("4");

    act(() => {
      runtime.store.getState().deleteInstance("instance-1", "all");
    });
    expect(screen.getByLabelText("5 staged changes").textContent).toBe("5");

    // Submitting returns the top-bar button to its restrained clean state.
    act(() => {
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    await waitFor(() => {
      expect(within(submitButton()).queryByLabelText(/staged change/)).toBeNull();
    });
    expect(submitButton().className).toContain("MuiButton-outlined");
    expect(submitButton().className).not.toContain("MuiButton-colorWarning");
    runtime.dispose();
  });

  it("shows Submitting with the in-flight count until the save returns", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const submitButton = () => screen.getByRole("button", { name: /^Submit/ });
    setMockControls(runtime.service, { delayMs: 50 });
    act(() => {
      runtime.store.getState().addClass("One");
      runtime.store.getState().addClass("Two");
      runtime.store.getState().submit();
      // Staged after the submit: still counted, next to the batch in flight.
      runtime.store.getState().addClass("Three");
    });
    expect(runtime.store.getState().stagedOperations).toHaveLength(1);
    expect(submitButton().textContent).toContain("Submitting…");
    expect(submitButton().getAttribute("aria-busy")).toBe("true");
    expect(within(submitButton()).getByRole("progressbar")).toBeTruthy();
    expect(screen.getByLabelText("3 unsaved changes").textContent).toBe("3");
    expect(submitButton().title).toBe(
      "Saving 2 changes. Do not refresh or leave the page until they finish.",
    );

    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(submitButton().textContent).not.toContain("Submitting");
    expect(submitButton().getAttribute("aria-busy")).toBe("false");
    expect(screen.getByLabelText("1 staged change").textContent).toBe("1");
    runtime.dispose();
  });

  it("keeps a failed batch counted and points to the queue to retry it", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const submitButton = () => screen.getByRole("button", { name: /^Submit/ });
    act(() => {
      runtime.store.getState().addClass("One");
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(runtime.store.getState().submissionQueue[0]?.status).toBe("failed");
    expect(submitButton().className).toContain("MuiButton-colorError");
    expect(screen.getByLabelText("1 unsaved change").textContent).toBe("1");
    expect(submitButton().title).toBe(
      "1 change failed to submit. Open the submission queue to retry.",
    );
    runtime.dispose();
  });

  it("shows the failure, not a save in progress, while a failed batch holds later ones", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const submitButton = () => screen.getByRole("button", { name: /^Submit/ });
    act(() => {
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().addClass("One");
      runtime.store.getState().submit();
      runtime.store.getState().addClass("Two");
      runtime.store.getState().addClass("Three");
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    const queue = runtime.store.getState().submissionQueue;
    expect(queue.map((batch) => batch.status)).toEqual(["failed", "queued"]);
    expect(submitButton().className).toContain("MuiButton-colorError");
    expect(submitButton().textContent).not.toContain("Submitting");
    expect(submitButton().getAttribute("aria-busy")).toBe("false");
    expect(submitButton().title).toBe(
      "1 change failed to submit. Open the submission queue to retry.",
    );
    // The held batch is still unsaved and still counted.
    expect(screen.getByLabelText("3 unsaved changes").textContent).toBe("3");
    await act(async () => {
      runtime.store.getState().retrySubmission(queue[0]!.id);
      await runtime.store.getState().waitForSubmissions();
    });
    expect(submitButton().className).not.toContain("MuiButton-colorError");
    expect(screen.queryByLabelText(/unsaved change/)).toBeNull();
    runtime.dispose();
  });

  it("submits staged deletes while the picture is not ready, as during playback", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      for (const { id } of runtime.store.getState().document!.instances) {
        runtime.store.getState().deleteInstance(id, "all");
      }
      // Playing, or an image panel still waiting for its picture.
      testHost().session.setState({ sourceReady: false });
    });
    const staged = runtime.store.getState().stagedOperations.length;
    expect(staged).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /^Submit/ }));
    const menu = screen.getByRole("dialog", { name: "Submit" });
    expect(within(menu).getByRole("button", { name: "Clear staged" })).toHaveProperty(
      "disabled",
      false,
    );
    const submit = within(menu).getByRole("button", { name: `Submit ${staged}` });
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.click(submit);
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(runtime.store.getState().submissionQueue[0]?.status).toBe("succeeded");
    expect(runtime.store.getState().document!.instances).toHaveLength(0);
    runtime.dispose();
  });

  it("closes the menu on Submit while the save is still in flight", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const trigger = screen.getByRole("button", { name: "Submit" });
    setMockControls(runtime.service, { delayMs: 50 });
    act(() => {
      runtime.store.getState().addClass("One");
    });
    fireEvent.click(trigger);
    const menu = screen.getByRole("dialog", { name: "Submit" });
    fireEvent.change(within(menu).getByLabelText("Submit message"), {
      target: { value: "first pass" },
    });
    fireEvent.click(within(menu).getByRole("button", { name: "Submit 1" }));

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Submit" })).toBeNull();
    });
    expect(runtime.store.getState().submissionQueue[0]?.message).toBe("first pass");
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(runtime.store.getState().submissionQueue[0]?.status).toBe("succeeded");

    // The message is cleared on submit, as before.
    fireEvent.click(trigger);
    expect(screen.getByLabelText("Submit message")).toHaveProperty("value", "");
    runtime.dispose();
  });

  it("closes on a retry, but stays open for a submit that a failed batch holds", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    const trigger = screen.getByRole("button", { name: /^Submit/ });
    act(() => {
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().addClass("One");
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    act(() => {
      runtime.store.getState().addClass("Two");
    });
    fireEvent.click(trigger);
    const menu = screen.getByRole("dialog", { name: "Submit" });
    expect(within(menu).queryByText(/more change/)).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Submit 1" }));
    // Nothing is sent: the menu stays and says why.
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(menu).getByText(
        "1 more change is waiting. Retry or discard the failed submission first.",
      ),
    ).toBeTruthy();

    fireEvent.click(within(menu).getByRole("button", { name: "Retry submit" }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(runtime.store.getState().submissionQueue.map((batch) => batch.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
    runtime.dispose();
  });

  it("submits and ends while the picture is not ready", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      runtime.store.getState().deleteInstance("instance-1", "all");
      testHost().session.setState({ sourceReady: false });
    });
    fireEvent.click(screen.getByRole("button", { name: /^Submit/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "End annotation" }));
    const dialog = screen.getByRole("dialog", { name: "Unsubmitted annotation changes" });
    const submitAndEnd = within(dialog).getByRole("button", { name: /^Submit/ });
    expect(submitAndEnd).toHaveProperty("disabled", false);
    fireEvent.click(submitAndEnd);
    expect(testHost().session.getState().open).toBe(false);
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(runtime.store.getState().submissionQueue[0]?.status).toBe("succeeded");
    runtime.dispose();
  });

  it("keeps submit disabled while propagation is running", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      runtime.store.getState().addClass("Fresh class");
      runtime.store.setState({ propagation: { status: "running", processedFrames: 1 } });
    });
    fireEvent.click(screen.getByRole("button", { name: /^Submit/ }));
    const menu = screen.getByRole("dialog", { name: "Submit" });
    expect(within(menu).getByRole("button", { name: "Submit 1" })).toHaveProperty("disabled", true);
    runtime.dispose();
  });

  it("disables undo and redo while propagation is running", async () => {
    const runtime = await open();
    render(<SegmentationActionMenu />);
    act(() => {
      runtime.store.getState().addClass("Fresh class");
      runtime.store.getState().addClass("Second class");
      runtime.store.getState().undo();
      runtime.store.setState({ propagation: { status: "running", processedFrames: 1 } });
    });
    expect(screen.getByRole("button", { name: "Undo annotation" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "Redo annotation" })).toHaveProperty(
      "disabled",
      true,
    );
    runtime.dispose();
  });
});

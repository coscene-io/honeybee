/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, screen, waitFor } from "@testing-library/react";
import { SnackbarProvider } from "notistack";

import { SubmissionNotices } from "./SubmissionNotices";
import { installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument, setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

const IN_FLIGHT =
  "Saving annotations. Refreshing or leaving the page now loses the annotations that are not saved yet.";

async function hold(key: string) {
  const document = createSeedDocument();
  const runtime = createMockSegmentationRuntime(document);
  setMockControls(runtime.service, { delayMs: 0 });
  testHost().registry.acquire(key, "panel-1", () => runtime);
  await runtime.initialize();
  // Not open: batches keep saving after the session ends, and their feedback with them.
  testHost().session.setState({ runtime, open: false });
  return runtime;
}

afterEach(async () => {
  testHost().session.setState({ runtime: undefined, open: false });
  testHost().registry.release("panel-1");
  await act(async () => {
    await Promise.resolve();
  });
});

function renderNotices() {
  return render(
    <SnackbarProvider maxSnack={5}>
      <SubmissionNotices />
    </SnackbarProvider>,
  );
}

describe("SubmissionNotices", () => {
  it("warns while a batch is in flight and confirms once it is saved", async () => {
    const runtime = await hold("record-notices-ok");
    renderNotices();
    expect(screen.queryByText(IN_FLIGHT)).toBeNull();
    act(() => {
      runtime.store.getState().addClass("One");
      runtime.store.getState().addClass("Two");
      runtime.store.getState().submit();
    });
    expect(await screen.findByText(IN_FLIGHT)).toBeTruthy();
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(await screen.findByText("Saved 2 changes.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText(IN_FLIGHT)).toBeNull();
    });
  });

  it("reports a failed batch and says it can be retried", async () => {
    const runtime = await hold("record-notices-fail");
    renderNotices();
    act(() => {
      runtime.store.getState().addClass("One");
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(
      await screen.findByText(
        /^Submit failed: .*Simulated service failure.* The changes stay in the submission queue; retry them from there\.$/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/^Saved/)).toBeNull();
    await waitFor(() => {
      expect(screen.queryByText(IN_FLIGHT)).toBeNull();
    });
  });

  it("says nothing for staged edits that were never submitted", async () => {
    const runtime = await hold("record-notices-staged");
    renderNotices();
    act(() => {
      runtime.store.getState().addClass("One");
    });
    expect(screen.queryByText(IN_FLIGHT)).toBeNull();
    expect(screen.queryByText(/^Saved/)).toBeNull();
  });
});

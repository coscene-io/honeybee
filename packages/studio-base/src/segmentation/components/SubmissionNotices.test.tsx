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

async function hold(key: string, holder = "panel-1") {
  const document = createSeedDocument();
  const runtime = createMockSegmentationRuntime(document);
  setMockControls(runtime.service, { delayMs: 0 });
  testHost().registry.acquire(key, holder, () => runtime);
  await runtime.initialize();
  // Not open: batches keep saving after the session ends, and their feedback with them.
  testHost().session.setState({ runtime, open: false });
  return runtime;
}

afterEach(async () => {
  testHost().session.setState({ runtime: undefined, open: false });
  testHost().registry.release("panel-1");
  testHost().registry.release("panel-2");
  await act(async () => {
    await Promise.resolve();
  });
});

function renderNotices() {
  return render(
    <SnackbarProvider maxSnack={5} preventDuplicate>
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
        "1 change failed to submit. It stays in the submission queue; resolve it there.",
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

  it.each([
    [false, "Saved 1 change."],
    [
      true,
      "1 change to another recording failed to submit. Open that recording's annotations to resolve it in the submission queue.",
    ],
  ])(
    "reports the outcome after the session moved to another recording (fails: %s)",
    async (failNext, message) => {
      const first = await hold(`record-notices-left-${failNext}`);
      renderNotices();
      setMockControls(first.service, { failNext });
      // The save returns only once the session has moved, however slow the runner is.
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const save = first.service.submit.bind(first.service);
      jest.spyOn(first.service, "submit").mockImplementationOnce(async (request, report) => {
        await held;
        return await save(request, report);
      });
      act(() => {
        first.store.getState().addClass("One");
        first.store.getState().submit();
      });
      // The panel now shows another recording; nobody holds the first but its unsaved work.
      await act(async () => {
        await hold(`record-notices-next-${failNext}`);
      });
      expect(testHost().session.getState().runtime).not.toBe(first);
      expect(first.store.getState().submissionQueue[0]?.status).toBe("submitting");
      await act(async () => {
        release();
        await first.store.getState().waitForSubmissions();
      });
      expect(await screen.findByText(message)).toBeTruthy();
      if (failNext) {
        // Nothing unsaved may outlive the test in the shared host.
        await act(async () => {
          first.store.getState().retrySubmission(first.store.getState().submissionQueue[0]!.id);
          await first.store.getState().waitForSubmissions();
        });
      }
    },
  );

  it("says how many frames a batch that failed partway saved", async () => {
    const runtime = await hold("record-notices-partial");
    renderNotices();
    jest.spyOn(runtime.service, "submit").mockImplementationOnce(async (_request, report) => {
      report?.({ saved: 2, total: 5 });
      throw new Error("offline");
    });
    act(() => {
      runtime.store.getState().addClass("One");
      runtime.store.getState().submit();
    });
    expect(
      await screen.findByText(
        "The submission failed partway. Frames saved: 2 of 5. The rest stays in the submission queue; resolve it there.",
      ),
    ).toBeTruthy();
  });

  it("confirms a retry that succeeds while the failure notice is still up", async () => {
    const failure =
      "1 change failed to submit. It stays in the submission queue; resolve it there.";
    const runtime = await hold("record-notices-retry");
    renderNotices();
    act(() => {
      runtime.store.getState().addClass("One");
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().submit();
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect(await screen.findByText(failure)).toBeTruthy();
    const id = runtime.store.getState().submissionQueue[0]!.id;
    // A second failure is announced too, not dropped as a duplicate of the first.
    act(() => {
      setMockControls(runtime.service, { failNext: true });
      runtime.store.getState().retrySubmission(id);
    });
    await act(async () => {
      await runtime.store.getState().waitForSubmissions();
    });
    expect((await screen.findAllByText(failure)).length).toBeGreaterThan(0);
    await act(async () => {
      runtime.store.getState().retrySubmission(id);
      await runtime.store.getState().waitForSubmissions();
    });
    expect(await screen.findByText("Saved 1 change.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText(failure)).toBeNull();
    });
  });
});

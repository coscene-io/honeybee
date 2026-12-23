/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { ActiveMomentReference } from "../components/ActiveMomentReference";
import { SegmentationCanvas } from "../components/SegmentationCanvas/SegmentationCanvas";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { SegmentationWorkbench } from "../components/SegmentationWorkbench";
import { SubmissionControls } from "../components/WorkflowControls";
import { polygonsOf } from "../maskGeometry";
import { cloneSegmentation, frameInstanceKey } from "../service";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { createSeedDocument, setMockControls } from "../testing/mockService";
import { TEST_DECODED_FRAME } from "../testing/nativeFrame";
import { allowSlowRunner } from "../testing/slowRunner";
import type { SegmentationDocument } from "../types";

allowSlowRunner();

installSegmentationTestHost();

const pipeline = {
  playerState: { activeData: { startTime: { sec: 100, nsec: 0 } } },
  pausePlayback: jest.fn(),
  seekPlayback: jest.fn(),
};
const getPipeline = () => pipeline;
const mockSubscribePipeline = () => () => {};
jest.mock("@foxglove/studio-base/components/MessagePipeline", () => ({
  useMessagePipelineGetter: () => getPipeline,
  // A stable no-op: effects depend on its identity.
  useMessagePipelineSubscribe: () => mockSubscribePipeline,
}));
jest.mock("@foxglove/studio-base/components/PanelToolbar", () => ({
  PANEL_TOOLBAR_MIN_HEIGHT: 30,
}));

async function fixture(document?: SegmentationDocument) {
  const runtime = createMockSegmentationRuntime(document);
  setMockControls(runtime.service, { delayMs: 0, streamDelayMs: 0 });
  await runtime.initialize();
  return runtime;
}

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: jest.fn(),
  });
});

afterEach(() => {
  cleanup();
  testHost().session.getState().runtime?.dispose();
  testHost().session.setState({
    runtime: undefined,
    open: false,
    sourceReady: true,
    panelId: undefined,
  });
  jest.clearAllMocks();
});

describe("editing contracts", () => {
  it.each(["delete", "merge", "move", "class-delete", "class-merge"] as const)(
    "exits editing before validated %s document mutation is observable",
    async (action) => {
      const runtime = await fixture();
      const { store } = runtime;
      store.getState().setFocus({ type: "instance", id: "instance-1" });
      store.getState().setEditing(true);
      const observed: boolean[] = [];
      const detach = store.subscribe((state, previous) => {
        if (state.document !== previous.document) {
          observed.push(state.editing);
        }
      });
      const actions = {
        delete: () => {
          store.getState().deleteInstance("instance-2");
        },
        merge: () => {
          store.getState().mergeInstances(["instance-2"], "instance-1");
        },
        move: () => {
          store.getState().moveInstance("instance-2", "class-1");
        },
        "class-delete": () => {
          store.getState().deleteClass("class-2");
        },
        "class-merge": () => {
          store.getState().mergeClasses(["class-2"], "class-1");
        },
      };
      actions[action]();
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((editing) => !editing)).toBe(true);
      detach();
      runtime.dispose();
    },
  );

  it("keeps the exact editing/document/staging state when structural validation fails", async () => {
    const runtime = await fixture();
    const { store } = runtime;
    store.getState().setEditing(true);
    const before = store.getState();
    for (const action of [
      () => {
        store.getState().deleteInstance("missing");
      },
      () => {
        store.getState().deleteClass("missing");
      },
      () => {
        store.getState().mergeInstances(["instance-2", "missing"], "instance-1");
      },
      () => {
        store.getState().mergeClasses(["class-2", "missing"], "class-1");
      },
      () => {
        store.getState().moveInstance("instance-2", "missing");
      },
    ]) {
      expect(action).toThrow("Unknown");
      expect(store.getState()).toBe(before);
    }
    runtime.dispose();
  });

  it("resets tree creation/dialog and canvas drawing/handles while preserving source and immutable queue", async () => {
    const runtime = await fixture();
    const { store } = runtime;
    const queuedClass = store.getState().addClass("Queued immutable work");
    runtime.service.submit = async () => {
      throw new Error("Retain queued audit");
    };
    store.getState().submit("Queue snapshot");
    await store.getState().waitForSubmissions();
    const queue = store.getState().submissionQueue;
    const audit = cloneSegmentation(queue);
    const source = store.getState().document!.frames;
    const frame = store.getState().currentFrameId;
    const { container } = render(
      <>
        <SegmentationTree store={store} />
        <SegmentationCanvas decodedFrame={TEST_DECODED_FRAME} store={store} />
        <SubmissionControls store={store} />
      </>,
    );
    act(() => {
      store.getState().setSelection([{ type: "instance", id: "instance-1" }]);
      store.getState().startDrawing("instance-1");
    });
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    fireEvent.change(screen.getByLabelText("Class name"), {
      target: { value: "Discard panel draft" },
    });
    act(() => {
      store.getState().revertStaging();
    });
    expect(screen.queryByRole("group", { name: "New class row" })).toBeNull();
    // Reverting ends the drawing session; the focused instance still exists, so it stays focused
    // (a drawing no longer stages a placeholder polygon that the revert would remove).
    expect(store.getState()).toMatchObject({
      editing: false,
      drawing: undefined,
      focus: { type: "instance", id: "instance-1" },
      selection: [{ type: "instance", id: "instance-1" }],
      currentFrameId: frame,
    });
    expect(container.querySelector("polyline")).toBeNull();
    expect(screen.queryAllByRole("button", { name: /^Vertex/ })).toHaveLength(0);
    expect(store.getState().document!.frames).toEqual(source);
    expect(store.getState().document!.classes.some((item) => item.id === queuedClass)).toBe(true);
    expect(store.getState().submissionQueue).toBe(queue);
    expect(queue).toEqual(audit);
    fireEvent.click(screen.getByRole("button", { name: "Actions for ● Person 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete instance in all frames…" }));
    expect(screen.getByRole("dialog")).toBeDefined();
    act(() => {
      store.getState().revertStaging();
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    runtime.dispose();
  });

  it("reports an empty failed stream without claiming a staged result", async () => {
    const runtime = await fixture();
    runtime.service.propagate = async function* () {
      yield* [];
      throw new Error("transport failed");
    };
    await runtime.store.getState().startPropagation({
      fromFrameId: "frame-0",
      instanceId: "instance-1",
      endTimeNs: "1700000000400000000",
    });
    expect(runtime.store.getState().error).toContain("No frames were received");
    expect(runtime.store.getState().error).not.toContain("staged");
    runtime.dispose();
  });

  it("identifies a failed stream request, unlocks controls and keeps accepted replacements uncommitted", async () => {
    const runtime = await fixture();
    let requestId: string | undefined;
    runtime.service.propagate = async function* (request) {
      requestId = request.context!.requestId;
      yield {
        frameId: "frame-1",
        instanceId: "instance-1",
        context: request.context,
        kind: "polygons" as const,
        polygons: [{ ...polygonsOf(request.seeds![0])[0]!, id: "retained" }],
      };
      throw new Error("transport failed");
    };
    const write = jest.spyOn(runtime.service, "submit");
    const { container } = render(<SegmentationWorkbench runtime={runtime} />);
    await act(async () => {
      await runtime.store.getState().startPropagation({
        fromFrameId: "frame-0",
        instanceId: "instance-1",
        endTimeNs: "1700000000400000000",
      });
    });
    const failure = screen.getByText(new RegExp(`Propagation request ${requestId} failed`));
    expect(failure.closest('[role="alert"]')?.textContent).toMatch(
      /Partial results.*staged locally.*not submitted/,
    );
    expect(container.querySelector("fieldset")).toHaveProperty("disabled", false);
    expect(
      polygonsOf(
        runtime.store.getState().document!.annotations[frameInstanceKey("frame-1", "instance-1")],
      )[0]!.id,
    ).toBe("retained");
    expect(runtime.store.getState().stagedOperations).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it("keeps the form record A reference when the runtime switches to B before or during picking", async () => {
    const a = await fixture();
    const document = createSeedDocument();
    document.record.id = "record-B";
    document.videos = document.videos.map((video) => ({ ...video, recordId: "record-B" }));
    const b = await fixture(document);
    const value = "spatial://record-1/instance/instance-1";
    const change = jest.fn();
    testHost().session.setState({ runtime: a, sourceReady: true });
    render(<ActiveMomentReference recordName="record-1" value={value} onChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Reference a spatial class or instance" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Choose a class or instance" }), {
      target: { value: "instance/instance-2" },
    });
    act(() => {
      testHost().session.setState({ runtime: b });
    });
    expect(
      screen.getByRole("button", { name: "Reference a spatial class or instance" }),
    ).toHaveProperty("disabled", true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(change).not.toHaveBeenCalled();
    a.dispose();
    b.dispose();
  });
});

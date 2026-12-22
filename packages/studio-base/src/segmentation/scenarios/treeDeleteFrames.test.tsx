/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { DeleteFramesDialog } from "../components/SegmentationTree/DeleteFramesDialog";
import { frameInstanceKey } from "../service";
import { createSourceFrameLoaders, type SourceFrameLoader } from "../sourceFrames";
import { render } from "../testing/host";
import { confirm, setup, structureDocument } from "./fixtures/tree";
import { createSeedDocument } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

function openDialog(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Delete frames…" }));
  return screen.getByRole("dialog");
}

describe("deleting the annotations of several frames", () => {
  it("counts only frames with the selected instance, clamping at both ends, and undoes once", async () => {
    const { store, submit } = await setup();
    act(() => {
      store.getState().setCurrentFrame("frame-1");
      store.getState().setSelection([{ type: "instance", id: "J" }]);
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Nearby frames" }));
    // J is missing on the current frame. The default reaches the last frame only.
    expect(
      await dialog.findByText("Will delete 1 annotation on 1 frame of the current camera."),
    ).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("Frames before"), { target: { value: "10" } });
    expect(
      await dialog.findByText("Will delete 2 annotations on 2 frames of the current camera."),
    ).toBeTruthy();
    const before = store.getState().document!;
    await confirm("Delete");
    const after = store.getState().document!;
    for (const id of ["frame-0", "frame-2"]) {
      expect(after.annotations[frameInstanceKey(id, "J")]).toBeUndefined();
      expect(after.annotations[frameInstanceKey(id, "I")]).toEqual(
        before.annotations[frameInstanceKey(id, "I")],
      );
    }
    expect(after.instances).toEqual(before.instances);
    expect(store.getState().stagedOperations).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    act(() => {
      store.getState().undo();
    });
    expect(store.getState().document!.annotations).toEqual(before.annotations);
  });

  it("includes the current frame, skips later frames and never stages on cancel", async () => {
    const { store } = await setup();
    act(() => {
      store.getState().setCurrentFrame("frame-1");
      store.getState().setSelection([{ type: "instance", id: "I" }]);
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Nearby frames" }));
    fireEvent.change(dialog.getByLabelText("Frames after"), { target: { value: "0" } });
    expect(
      await dialog.findByText("Will delete 1 annotation on 1 frame of the current camera."),
    ).toBeTruthy();
    await confirm("Cancel");
    expect(store.getState().stagedOperations).toHaveLength(0);
  });

  it("shows what a frame span removes and stages one undoable operation", async () => {
    const { store, submit } = await setup();
    const dialog = openDialog();
    // The fixture has three frames and eleven annotations; the default reaches ten frames ahead.
    expect(
      await within(dialog).findByText(
        "Will delete 11 annotations on 3 frames of the current camera.",
      ),
    ).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: "1" } });
    await waitFor(() => {
      expect(
        within(dialog).getByText("Will delete 7 annotations on 2 frames of the current camera."),
      ).toBeTruthy();
    });
    const history = store.getState().stagedOperations.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    });
    const { annotations } = store.getState().document!;
    expect(annotations[frameInstanceKey("frame-0", "I")]).toBeUndefined();
    expect(annotations[frameInstanceKey("frame-1", "K")]).toBeUndefined();
    expect(annotations[frameInstanceKey("frame-2", "I")]).toBeDefined();
    expect(store.getState().stagedOperations).toHaveLength(history + 1);
    expect(submit).not.toHaveBeenCalled();
    act(() => {
      store.getState().undo();
    });
    expect(store.getState().document!.annotations[frameInstanceKey("frame-0", "I")]).toBeDefined();
  });

  it("cancels without staging anything and cannot delete when the span is empty", async () => {
    const { store } = await setup();
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    });
    expect(store.getState().stagedOperations).toEqual([]);
    act(() => {
      store.getState().deleteFrameAnnotations(["frame-0", "frame-1", "frame-2"]);
    });
    const empty = openDialog();
    expect(
      await within(empty).findByText(
        "Will delete 0 annotations on 3 frames of the current camera.",
      ),
    ).toBeTruthy();
    expect(within(empty).getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled).toBe(
      true,
    );
  });

  it("says what it will delete in the singular, and names cameras for the all-cameras scope", async () => {
    await setup();
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: "0" } });
    await waitFor(() => {
      expect(
        within(dialog).getByText("Will delete 4 annotations on 1 frame of the current camera."),
      ).toBeTruthy();
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "All cameras" }));
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          /Will delete 4 annotations on 1 frame across 1 camera open in image panels, from the first to the last frame chosen/,
        ),
      ).toBeTruthy();
    });
  });

  it("refuses a frame count that is not a whole number from 0 to 200 and explains why", async () => {
    await setup();
    const dialog = openDialog();
    for (const bad of ["201", "-1", "1.5"]) {
      fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: bad } });
      expect(within(dialog).getByRole("alert").textContent).toBe(
        "Enter a whole number of frames from 0 to 200.",
      );
      expect(
        within(dialog).getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled,
      ).toBe(true);
    }
  });

  it("starts from the defaults each time it opens", async () => {
    await setup();
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: "1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    });
    expect(within(openDialog()).getByLabelText<HTMLInputElement>("Frames after").value).toBe("10");
  });

  it("says which cameras an all-cameras delete leaves out", async () => {
    await setup();
    const dialog = openDialog();
    expect(within(dialog).queryByText(/not open in an image panel/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "All cameras" }));
    expect(
      await within(dialog).findByText(
        "1 other camera is not open in an image panel, so it is not included.",
      ),
    ).toBeTruthy();
  });

  it("leaves the frames of a camera whose panel was closed out of an all-cameras delete", async () => {
    const document = structureDocument();
    const seed = createSeedDocument();
    // A side camera frame at the time of frame-0, listed while its panel was open.
    const side = { ...seed.frames.find((frame) => frame.videoId === "video-side")! };
    side.logTimeNs = document.frames[0]!.logTimeNs;
    document.frames = [...document.frames, side];
    const sideKey = frameInstanceKey(side.id, "I");
    document.annotations[sideKey] = {
      ...document.annotations[frameInstanceKey("frame-0", "I")]!,
      frameId: side.id,
    };
    document.annotationSummaries[sideKey] = { polygonCount: 2, pointCount: 6 };
    const { store } = await setup(document);
    const sourceFrames = createSourceFrameLoaders();
    const loader = (videoId: string): SourceFrameLoader => ({
      videoId,
      ensureRange: async () => {},
      ensureFollowing: async () => {},
      ensurePreceding: async () => {},
      isLoaded: () => true,
      subscribe: () => () => {},
      dispose: () => {},
    });
    sourceFrames.register(loader("video-1"));
    const closeSide = sourceFrames.register(loader("video-side"));
    const view = render(
      <DeleteFramesDialog
        store={store}
        sourceFrames={sourceFrames}
        open
        disabled={false}
        onClose={() => {}}
      />,
    );
    const dialog = within(view.baseElement).getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: "0" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "All cameras" }));
    expect(
      await within(dialog).findByText(/Will delete 5 annotations on 2 frames across 2 cameras/),
    ).toBeTruthy();
    // The side camera's panel closes: its frame stays listed but is no longer deleted.
    act(() => {
      closeSide();
    });
    expect(
      await within(dialog).findByText(/Will delete 4 annotations on 1 frame across 1 camera/),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        "1 other camera is not open in an image panel, so it is not included.",
      ),
    ).toBeTruthy();
    expect(store.getState().document!.annotationSummaries[sideKey]).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    const { annotationSummaries } = store.getState().document!;
    expect(annotationSummaries[frameInstanceKey("frame-0", "I")]).toBeUndefined();
    expect(annotationSummaries[sideKey]).toBeDefined();
  });

  it.each([
    ["has failed to load", { pending: false, warning: "head: unavailable" }, /head: unavailable/],
    ["is still loading", { pending: true }, /Waiting for the annotation timeline/],
  ])("does not delete while the annotation timeline %s", async (_name, state, text) => {
    const { store } = await setup();
    const timelineStateFor = jest.fn(() => state);
    const view = render(
      <DeleteFramesDialog
        store={store}
        sourceFrames={createSourceFrameLoaders()}
        open
        disabled={false}
        timelineStateFor={timelineStateFor}
        onClose={() => {}}
      />,
    );
    expect(await within(view.baseElement).findByText(text)).toBeTruthy();
    expect(
      within(view.baseElement).getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled,
    ).toBe(true);
    // Only the cameras this delete reaches are asked about.
    expect(timelineStateFor).toHaveBeenCalledWith(["video-1"]);
  });
});

/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { DeleteFramesDialog } from "../components/SegmentationTree/DeleteFramesDialog";
import { frameInstanceKey } from "../service";
import { createSourceFrameLoaders } from "../sourceFrames";
import { render } from "../testing/host";
import { setup } from "./fixtures/tree";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

function openDialog(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Delete frames…" }));
  return screen.getByRole("dialog");
}

describe("deleting the annotations of several frames", () => {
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
          /Will delete 4 annotations on 1 frame across 1 camera, from the first to the last frame chosen/,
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

  it("does not delete while the annotation timeline is unavailable, and says why", async () => {
    const { store } = await setup();
    const view = render(
      <DeleteFramesDialog
        store={store}
        sourceFrames={createSourceFrameLoaders()}
        open
        disabled={false}
        timelineWarning="head: unavailable"
        onClose={() => {}}
      />,
    );
    const alerts = within(view.baseElement).getAllByRole("alert");
    expect(alerts.map((item) => item.textContent).join(" ")).toMatch(/head: unavailable/);
    expect(
      within(view.baseElement).getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled,
    ).toBe(true);
  });
});

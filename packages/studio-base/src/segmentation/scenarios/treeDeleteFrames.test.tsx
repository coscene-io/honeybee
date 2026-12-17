/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { frameInstanceKey } from "../service";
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
    expect(within(dialog).getByText("11 annotations on 3 frames will be deleted.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Frames after"), { target: { value: "1" } });
    await waitFor(() => {
      expect(within(dialog).getByText("7 annotations on 2 frames will be deleted.")).toBeTruthy();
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
    expect(within(empty).getByText("0 annotations on 3 frames will be deleted.")).toBeTruthy();
    expect(within(empty).getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled).toBe(
      true,
    );
  });
});

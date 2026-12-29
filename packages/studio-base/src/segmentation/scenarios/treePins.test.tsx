/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";

import { confirm, row, setup, structureDocument } from "./fixtures/tree";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

function order(type: "class" | "instance"): string[] {
  return Array.from(
    screen.getByRole("tree").querySelectorAll<HTMLElement>(`[data-node-type="${type}"]`),
  ).map((element) => element.dataset.nodeId!);
}

function pin(id: string, action: "Pin to top" | "Unpin" = "Pin to top"): void {
  fireEvent.click(within(row(id)).getByRole("button", { name: /^Actions for / }));
  fireEvent.click(screen.getByRole("menuitem", { name: action }));
}

describe("temporary pins in the tree", () => {
  it("pins classes and instances from the menu, shows a marker, and unpins", async () => {
    const { store, submit } = await setup();
    const before = store.getState();
    expect(order("class")).toEqual(["C", "D", "E", "empty-class"]);

    pin("E");
    pin("D");
    expect(order("class")).toEqual(["D", "E", "C", "empty-class"]);
    expect(within(row("D")).getByTestId("pin-D")).toBeTruthy();
    expect(within(row("C")).queryByTestId("pin-C")).toBeNull();

    pin("J");
    expect(order("instance")).toEqual(["K", "U", "empty-instance", "J", "I"]);

    pin("J", "Unpin");
    expect(order("instance")).toEqual(["K", "U", "empty-instance", "I", "J"]);
    pin("D", "Unpin");
    expect(order("class")).toEqual(["E", "C", "D", "empty-class"]);
    expect(screen.queryByTestId("pin-D")).toBeNull();

    // Display only: the document, history and backend are untouched.
    expect(store.getState().document!.classes.map((item) => item.id)).toEqual([
      "C",
      "D",
      "E",
      "empty-class",
    ]);
    expect(store.getState().stagedOperations).toEqual([]);
    expect(store.getState()).toBe(before);
    expect(submit).not.toHaveBeenCalled();
  });

  it("clears a pin when its instance is deleted and keeps it when the instance moves", async () => {
    const { store } = await setup();
    pin("J");
    pin("I");
    expect(order("instance")).toEqual(["I", "J", "K", "U", "empty-instance"]);

    act(() => {
      store.getState().moveInstance("J", "D");
    });
    // J is pinned in its new class D.
    expect(order("instance")).toEqual(["I", "J", "K", "U", "empty-instance"]);
    expect(within(row("J")).getByTestId("pin-J")).toBeTruthy();

    act(() => {
      store.getState().deleteInstance("I");
    });
    expect(screen.queryByTestId("pin-I")).toBeNull();
    act(() => {
      store.getState().undo();
    });
    expect(within(row("I")).queryByTestId("pin-I")).toBeNull();
    expect(within(row("J")).getByTestId("pin-J")).toBeTruthy();
  });

  it("forgets pins and closes the old menu when switching records and back", async () => {
    const { store, rerender } = await setup();
    const first = store.getState().document!;
    const second = structureDocument();
    second.record.id = "other";
    second.videos[0]!.recordId = second.record.id;
    pin("D");
    pin("J");
    fireEvent.contextMenu(row("I"));
    expect(screen.getByRole("menu")).toBeTruthy();
    for (const document of [second, first]) {
      act(() => {
        store.setState({ document });
      });
      expect(screen.queryByRole("menuitem", { name: "Pin to top" })).toBeNull();
      expect(order("class")[0]).toBe("C");
      expect(order("instance")[0]).toBe("I");
    }
    pin("J");
    rerender(<SegmentationTree key="fresh" store={store} />);
    expect(order("instance")[0]).toBe("I");
  });

  it("keeps focus and multi-selection, survives frame changes and excludes polygons", async () => {
    const { store } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    act(() => {
      store.getState().setFocus({ type: "class", id: "C" });
      store.getState().setSelection([
        { type: "instance", id: "I" },
        { type: "instance", id: "J" },
      ]);
    });
    const before = store.getState();
    pin("J");
    expect(store.getState()).toBe(before);
    for (const id of ["I", "J"]) {
      expect(within(row(id)).getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
    }
    act(() => {
      store.getState().setCurrentFrame("frame-1");
    });
    expect(order("instance")[0]).toBe("J");
    fireEvent.contextMenu(row("I-P-1"));
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /pin/i })).toBeNull();
  });

  it("keeps only the target pin after a drag merge and its undo", async () => {
    const { store } = await setup();
    pin("D");
    pin("K");
    pin("J");
    const dataTransfer = { setData: jest.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(row("J"), { dataTransfer });
    fireEvent.dragOver(row("K"), { dataTransfer });
    fireEvent.drop(row("K"), { dataTransfer });
    await confirm();
    expect(order("instance")).not.toContain("J");
    expect(within(row("K")).getByTestId("pin-K")).toBeTruthy();
    act(() => {
      store.getState().undo();
    });
    expect(within(row("J")).queryByTestId("pin-J")).toBeNull();
    expect(within(row("K")).getByTestId("pin-K")).toBeTruthy();
  });
});

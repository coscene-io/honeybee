/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";

import { row, setup } from "./fixtures/tree";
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
    expect(order("class")).toEqual(["C", "D", "E", "empty-class"]);

    pin("E");
    pin("D");
    expect(order("class")).toEqual(["D", "E", "C", "empty-class"]);
    expect(within(row("D")).getByTestId("pin-D")).toBeTruthy();
    expect(within(row("C")).queryByTestId("pin-C")).toBeNull();

    pin("J");
    expect(order("instance")).toEqual(["K", "U", "empty-instance", "J", "I"]);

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
  });
});

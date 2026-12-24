/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import i18n from "i18next";

import { menu, setup } from "./fixtures/tree";
import { installSegmentationTestHost } from "../testing/host";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage("en");
  });
});

describe("rename dialog", () => {
  it("Enter in the name field confirms, like the new-class row", async () => {
    const { store } = await setup();
    menu("I", "Rename instance");
    const field = screen.getByLabelText("Instance name");
    fireEvent.change(field, { target: { value: "Renamed I" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(store.getState().document!.instances.find((item) => item.id === "I")?.name).toBe(
      "Renamed I",
    );
  });

  it("Enter does nothing while the name is empty or an IME is composing", async () => {
    const { store } = await setup();
    menu("I", "Rename instance");
    const field = screen.getByLabelText("Instance name");
    fireEvent.change(field, { target: { value: "  " } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.change(field, { target: { value: "改名" } });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("dialog")).toBeDefined();
    expect(store.getState().document!.instances.find((item) => item.id === "I")?.name).toBe("I");
  });
});

describe("delete confirmation summary", () => {
  it("uses English punctuation in English", async () => {
    await setup();
    menu("C", "Delete class and all instances");
    expect(screen.getByTestId("affected-summary").textContent).toBe("Classes: C; Instances: I, J");
  });

  it("uses Chinese punctuation in Chinese", async () => {
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    await setup();
    menu("C", "删除类别及全部实例");
    expect(screen.getByTestId("affected-summary").textContent).toBe("类别：C；实例：I、J");
  });
});

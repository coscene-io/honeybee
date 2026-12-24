/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import i18n from "i18next";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import AppConfigurationContext, {
  type IAppConfiguration,
} from "@foxglove/studio-base/context/AppConfigurationContext";
import {
  KeybindingsProvider,
  useKeybindingContribution,
} from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { createKeybindingRegistry } from "@foxglove/studio-base/keybindings/registry";
import { SEGMENTATION_KEYBINDINGS } from "@foxglove/studio-base/segmentation/keybindings";
import { registerSegmentationTranslations } from "@foxglove/studio-base/segmentation/translations";
import { makeMockAppConfiguration } from "@foxglove/studio-base/util/makeMockAppConfiguration";

import { KeyboardShortcutSettings } from "./KeyboardShortcutSettings";

function Annotation(): ReactNull {
  useKeybindingContribution("segmentation", SEGMENTATION_KEYBINDINGS);
  return ReactNull;
}

describe("<KeyboardShortcutSettings />", () => {
  let registry = createKeybindingRegistry();
  let config: IAppConfiguration = makeMockAppConfiguration();

  beforeEach(async () => {
    registry = createKeybindingRegistry();
    config = makeMockAppConfiguration();
    registerSegmentationTranslations();
    await i18n.changeLanguage("en");
  });

  function renderSettings({ annotation = true }: { annotation?: boolean } = {}) {
    return render(
      <AppConfigurationContext.Provider value={config}>
        <KeybindingsProvider registry={registry}>
          {annotation && <Annotation />}
          <KeyboardShortcutSettings />
        </KeybindingsProvider>
      </AppConfigurationContext.Provider>,
    );
  }
  const row = (command: string) =>
    document.querySelector<HTMLElement>(`[data-command="${command}"]`)!;
  const stored = () => JSON.parse(String(config.get(AppSetting.KEYBINDINGS_USER))).overrides;
  const record = (command: string, init: KeyboardEventInit) => {
    fireEvent.click(within(row(command)).getByRole("button", { name: /^Add key/ }));
    expect(within(row(command)).getByRole("status").textContent).toMatch(/Press the new key/);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    });
  };

  it("lists every command with its keys; only annotation commands can be changed", () => {
    renderSettings();
    expect(within(row("segmentation.brush.toggle")).getByText("Numpad 1")).toBeTruthy();
    expect(within(row("playback.togglePlay")).getByText("Space")).toBeTruthy();
    expect(within(row("playback.togglePlay")).queryByRole("button")).toBeNull();
    expect(screen.getAllByText(/cannot be changed yet/).length).toBeGreaterThan(0);
    // Internal key reservations are not listed.
    expect(row("segmentation.view.peekHoldsArrows")).toBeNull();
  });

  it("says so when annotation commands are not loaded", () => {
    renderSettings({ annotation: false });
    expect(screen.getByText(/appear here once annotation is available/)).toBeTruthy();
  });

  it("searches by name and by key", () => {
    renderSettings();
    const search = screen.getByRole("textbox", { name: "Search by name or key" });
    fireEvent.change(search, { target: { value: "eraser" } });
    expect(row("segmentation.brush.toggle")).toBeTruthy();
    expect(row("playback.togglePlay")).toBeNull();
    fireEvent.change(search, { target: { value: "numpad" } });
    expect(row("segmentation.brush.toggle")).toBeTruthy();
    expect(row("segmentation.brush.paint")).toBeNull();
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(screen.getByText("No shortcut matches the search.")).toBeTruthy();
  });

  it("records an added key, stores it and applies it at once", () => {
    renderSettings();
    record("segmentation.brush.toggle", { key: "t", code: "KeyT" });
    expect(stored()).toEqual([
      { command: "segmentation.brush.toggle", chords: [{ code: "Numpad1" }, { key: "t" }] },
    ]);
    expect(within(row("segmentation.brush.toggle")).getByText("T")).toBeTruthy();
    expect(within(row("segmentation.brush.toggle")).getByText("Changed")).toBeTruthy();
    // The registry's user layer follows the stored setting.
    expect(
      registry.store.getState().user.find((entry) => entry.command === "segmentation.brush.toggle")
        ?.chords,
    ).toEqual([{ code: "Numpad1" }, { key: "t" }]);
  });

  it("cancels recording with Escape and ignores a lone modifier", () => {
    renderSettings();
    record("segmentation.brush.toggle", { key: "Shift", code: "ShiftLeft", shiftKey: true });
    expect(within(row("segmentation.brush.toggle")).getByRole("status")).toBeTruthy();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape" }));
    });
    expect(within(row("segmentation.brush.toggle")).queryByRole("status")).toBeNull();
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
  });

  it("refuses a key another command takes in the same place, and the app menu's key", () => {
    renderSettings();
    record("segmentation.brush.toggle", { key: "e", code: "KeyE" });
    expect(screen.getByRole("alert").textContent).toMatch(/already used by “Eraser”/);
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
    record("segmentation.view.fit", { key: ",", code: "Comma", ctrlKey: true });
    expect(screen.getByRole("alert").textContent).toMatch(/belongs to the app menu/);
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
  });

  it("saves a key another command also has elsewhere, and says which one wins", () => {
    renderSettings();
    record("segmentation.view.fit", { key: "Home", code: "Home" });
    expect(screen.getByRole("alert").textContent).toMatch(
      /also bound to “Seek to start”; here, “Fit to canvas” takes it first/,
    );
    expect(stored()).toEqual([
      { command: "segmentation.view.fit", chords: [{ key: "f" }, { key: "Home" }] },
    ]);
  });

  it("removes one key, clears all keys and restores defaults", () => {
    renderSettings();
    const smaller = () => row("segmentation.brush.smaller");
    fireEvent.click(within(smaller()).getByLabelText("Remove ↓"));
    expect(stored()).toEqual([{ command: "segmentation.brush.smaller", chords: [{ key: "[" }] }]);
    fireEvent.click(within(smaller()).getByRole("button", { name: /^Remove all keys/ }));
    expect(stored()).toEqual([{ command: "segmentation.brush.smaller", chords: [] }]);
    expect(within(smaller()).getByText("No shortcut")).toBeTruthy();
    fireEvent.click(within(smaller()).getByRole("button", { name: /^Restore default/ }));
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
    expect(within(smaller()).getByText("↓")).toBeTruthy();

    fireEvent.click(within(smaller()).getByRole("button", { name: /^Remove all keys/ }));
    fireEvent.click(
      within(row("segmentation.view.fit")).getByRole("button", { name: /^Remove all keys/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore all defaults" }));
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
  });

  it("reports stored changes it cannot read", async () => {
    await config.set(AppSetting.KEYBINDINGS_USER, '[{"command":"x"}, 3]');
    renderSettings();
    expect(screen.getByText(/2 saved shortcut changes could not be read/)).toBeTruthy();
  });

  it("cancels capture when the user goes back to searching", () => {
    renderSettings();
    record("segmentation.brush.toggle", { key: "Escape", code: "Escape", isComposing: true });
    expect(registry.capture.current).toBeDefined();
    fireEvent.focus(screen.getByRole("textbox", { name: "Search by name or key" }));
    expect(registry.capture.current).toBeUndefined();
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
  });

  it("checks the actual layout and numpad aliases for conflicts", () => {
    renderSettings();
    record("segmentation.brush.paint", { key: "у", code: "KeyE" });
    expect(screen.getByRole("alert").textContent).toMatch(/already used by “Eraser”/);
    record("segmentation.view.fit", { key: "0", code: "Numpad0" });
    expect(screen.getByRole("alert").textContent).toMatch(/already used by “Actual size/);
    expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
  });

  it.each(["{", '{"version":99,"overrides":[]}'])(
    "allows explicit reset of unreadable data %s",
    async (value) => {
      await config.set(AppSetting.KEYBINDINGS_USER, value);
      renderSettings();
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(config.get(AppSetting.KEYBINDINGS_USER)).toBe(value);
      fireEvent.click(screen.getByRole("button", { name: "Restore all defaults" }));
      expect(config.get(AppSetting.KEYBINDINGS_USER)).toBeUndefined();
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});

/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "i18next";

import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import { KeybindingsProvider } from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { createKeybindingRegistry } from "@foxglove/studio-base/keybindings/registry";
import { KeybindingPriority } from "@foxglove/studio-base/keybindings/types";
import WorkspaceContextProvider from "@foxglove/studio-base/providers/WorkspaceContextProvider";
import {
  SEGMENTATION_KEYBINDINGS,
  SEGMENTATION_HELP,
} from "@foxglove/studio-base/segmentation/keybindings";
import { registerSegmentationTranslations } from "@foxglove/studio-base/segmentation/translations";
import { makeMockAppConfiguration } from "@foxglove/studio-base/util/makeMockAppConfiguration";

import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { ShortcutsHelpButton } from "./ShortcutsHelpButton";

describe("KeyboardShortcutsDialog", () => {
  let registry = createKeybindingRegistry();
  let initiallyOpen = false;
  const Providers = ({ children }: { children: React.ReactNode }) => (
    <WorkspaceContextProvider
      disablePersistence
      initialState={{ dialogs: { keyboardShortcuts: { open: initiallyOpen } } }}
    >
      <AppConfigurationContext.Provider value={makeMockAppConfiguration()}>
        <KeybindingsProvider registry={registry}>{children}</KeybindingsProvider>
      </AppConfigurationContext.Provider>
    </WorkspaceContextProvider>
  );

  beforeEach(async () => {
    registry = createKeybindingRegistry();
    initiallyOpen = false;
    await i18n.changeLanguage("en");
  });

  it("opens one dialog no matter which trigger is used", () => {
    render(
      <>
        <ShortcutsHelpButton />
        <ShortcutsHelpButton showLabel />
        <KeyboardShortcutsDialog />
      </>,
      { wrapper: Providers },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Keyboard shortcuts" })[1]!);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("opens when called from outside the timeline and closes on Escape", async () => {
    initiallyOpen = true;
    render(<KeyboardShortcutsDialog />, { wrapper: Providers });
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("lists the app's keys from the registry, as the user has them bound", () => {
    initiallyOpen = true;
    render(<KeyboardShortcutsDialog />, { wrapper: Providers });
    expect(screen.getByText("Play / pause")).toBeTruthy();
    expect(screen.getByText("Space")).toBeTruthy();
    expect(screen.getAllByText("Home")).toHaveLength(1);
  });

  it("tracks rebound gestures and the last remaining zoom key", () => {
    initiallyOpen = true;
    registerSegmentationTranslations();
    registry.contribute("annotation", SEGMENTATION_KEYBINDINGS);
    registry.contribute("annotation.help", SEGMENTATION_HELP);
    render(<KeyboardShortcutsDialog />, { wrapper: Providers });
    expect(screen.getByText("Space + drag")).toBeTruthy();
    act(() => {
      registry.setUserOverrides([
        { command: "segmentation.view.temporaryPan", chords: [{ key: "g" }] },
        { command: "segmentation.view.zoomIn", chords: [{ key: "=" }] },
      ]);
    });
    expect(screen.queryByText("Space + drag")).toBeNull();
    expect(screen.getByText("G + drag")).toBeTruthy();
    expect(screen.getByText("=")).toBeTruthy();
  });

  it("adds a feature's help column and drops it when the feature goes", () => {
    initiallyOpen = true;
    render(<KeyboardShortcutsDialog />, { wrapper: Providers });
    expect(screen.queryByText("shortcutColumnTitle")).toBeNull();
    const title = (key: string) => ({ ns: "test", key });
    let remove = () => {};
    act(() => {
      remove = registry.contribute("feature", {
        commands: [
          {
            id: "feature.doIt",
            title: title("doIt"),
            category: "feature",
            priority: KeybindingPriority.tool,
          },
        ],
        bindings: [{ command: "feature.doIt", chord: { key: "x" } }],
        help: [
          {
            id: "feature",
            column: { id: "feature", title: title("Feature column"), order: 1 },
            title: title("Feature section"),
            order: 0,
            rows: [{ title: title("Do it"), commands: ["feature.doIt"] }],
          },
        ],
      });
    });
    expect(screen.getByText("Feature column")).toBeTruthy();
    expect(screen.getByText("Do it")).toBeTruthy();
    expect(screen.getByText("X")).toBeTruthy();
    act(() => {
      remove();
    });
    expect(screen.queryByText("Feature column")).toBeNull();
  });
});

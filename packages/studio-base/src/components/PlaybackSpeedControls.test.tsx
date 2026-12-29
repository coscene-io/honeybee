/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import KeyListener from "@foxglove/studio-base/components/KeyListener";
import MockMessagePipelineProvider from "@foxglove/studio-base/components/MessagePipeline/MockMessagePipelineProvider";
import { useWorkspaceStore } from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { type PlaybackSpeed } from "@foxglove/studio-base/players/types";
import WorkspaceContextProvider from "@foxglove/studio-base/providers/WorkspaceContextProvider";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import PlaybackSpeedControls from "./PlaybackSpeedControls";
import { formatPlaybackSpeed, PLAYBACK_SPEED_OPTIONS } from "./playbackSpeed";

function SpeedObserver(): React.JSX.Element {
  const speed = useWorkspaceStore((store) => store.playbackControls.speed);
  return <div data-testid="committed-speed">{speed}</div>;
}

function renderControls({
  speed = 1,
  disabled = false,
}: {
  speed?: PlaybackSpeed;
  disabled?: boolean;
} = {}): HTMLElement {
  render(
    <ThemeProvider isDark>
      <WorkspaceContextProvider
        disablePersistence
        initialState={{ playbackControls: { repeat: false, speed } }}
      >
        <MockMessagePipelineProvider>
          <PlaybackSpeedControls disabled={disabled} />
          <SpeedObserver />
        </MockMessagePipelineProvider>
      </WorkspaceContextProvider>
    </ThemeProvider>,
  );

  return screen.getByRole("button", { name: `Playback speed ${formatPlaybackSpeed(speed)}` });
}

describe("<PlaybackSpeedControls />", () => {
  it("shows every preset in a fixed-height scrollable menu focused on the current speed", () => {
    const button = renderControls({ speed: 9.5 });
    fireEvent.click(button);

    const menu = screen.getByRole("menu", { name: "Playback speed" });
    expect(button.getAttribute("aria-controls")).toBe(menu.id);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const paper = getComputedStyle(menu.parentElement!);
    expect(paper.height).toBe("224px");
    expect(paper.overflowY).toBe("auto");
    const options = screen.getAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual(
      PLAYBACK_SPEED_OPTIONS.map(formatPlaybackSpeed),
    );
    const selected = screen.getByRole("menuitemradio", { checked: true });
    expect(selected.textContent).toBe("9.5×");
    expect(document.activeElement).toBe(selected);
  });

  it("centers the current speed on every open, even if it is already visible", () => {
    // jsdom has no layout. The 0.8× row starts at the bottom of the seven visible rows.
    const height = jest.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(224);
    const button = renderControls({ speed: 0.8 });
    const openMenu = () => {
      fireEvent.click(button);
      return screen.getByRole("menu").parentElement!;
    };

    const paper = openMenu();
    expect(paper.scrollTop).toBe(96);
    fireEvent.scroll(paper, { target: { scrollTop: 0 } });
    expect(paper.scrollTop).toBe(0);
    fireEvent.keyDown(screen.getByRole("menuitemradio", { checked: true }), { key: "Escape" });
    expect(openMenu().scrollTop).toBe(96);

    fireEvent.click(screen.getByRole("menuitemradio", { name: "5×" }));
    height.mockReturnValue(160);
    expect(openMenu().scrollTop).toBe(416);
  });

  it("opens below when the menu fits and flips above when one pixel short", async () => {
    const button = renderControls();
    jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(224);
    // Both sides fit at first, including the 8px viewport margin.
    const top = window.innerHeight - 224 - 8 - 32;
    const rect = jest
      .spyOn(button, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(100, top, 48, 32));
    fireEvent.click(button);
    const paper = screen.getByRole("menu").parentElement!;
    expect(paper.style.top).toBe(`${top + 32}px`);

    fireEvent(window, new Event("resize"));
    rect.mockReturnValue(new DOMRect(100, top + 1, 48, 32));
    await waitFor(() => {
      expect(paper.style.top).toBe(`${top + 1 - 224}px`);
    });
    fireEvent.keyDown(screen.getByRole("menuitemradio", { checked: true }), { key: "Escape" });
    fireEvent.click(button);
    expect(screen.getByRole("menu").parentElement!.style.top).toBe(`${top + 1 - 224}px`);
  });

  it.each([
    { top: 180, menuTop: 8 },
    { top: 88, menuTop: 120 },
  ])("uses the roomier side in a short viewport at y=$top", ({ top, menuTop }) => {
    jest.replaceProperty(window, "innerHeight", 300);
    const button = renderControls();
    jest.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(100, top, 48, 32));
    jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(172);
    fireEvent.click(button);
    const paper = screen.getByRole("menu").parentElement!;
    expect(paper.style.maxHeight).toBe("172px");
    expect(paper.style.top).toBe(`${menuTop}px`);
  });

  it("closes on selection and focuses the committed speed even when reopened immediately", () => {
    const button = renderControls();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "10×" }));

    expect(screen.getByTestId("committed-speed").textContent).toBe("10");
    expect(button.textContent).toBe("10×");
    expect(button.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(button);
    expect(document.activeElement).toBe(
      screen.getByRole("menuitemradio", { name: "10×", checked: true }),
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1×" }));
    expect(screen.getByTestId("committed-speed").textContent).toBe("1");
  });

  it.each([
    { key: " ", code: "Space" },
    { key: "Enter", code: "Enter" },
  ])("keeps navigation and $code inside the menu and commits only on selection", (key) => {
    const onShortcut = jest.fn();
    render(
      <KeyListener global keyDownHandlers={{ ArrowDown: onShortcut, [key.code]: onShortcut }} />,
    );
    fireEvent.click(renderControls());
    const current = screen.getByRole("menuitemradio", { checked: true });
    fireEvent.keyDown(current, { key: "ArrowDown" });

    const next = screen.getByRole("menuitemradio", { name: "1.5×" });
    expect(document.activeElement).toBe(next);
    expect(screen.getByTestId("committed-speed").textContent).toBe("1");
    fireEvent.keyDown(next, key);
    fireEvent.keyUp(next, key);
    expect(screen.getByTestId("committed-speed").textContent).toBe("1.5");
    expect(onShortcut).not.toHaveBeenCalled();
  });

  it("allows navigating to the limits and cancelling with Escape", async () => {
    const button = renderControls();
    fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole("menuitemradio", { checked: true }), { key: "Home" });
    const first = screen.getByRole("menuitemradio", { name: "0.01×" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    const last = screen.getByRole("menuitemradio", { name: "10×" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("committed-speed").textContent).toBe("1");
  });

  it("does not open when playback controls are disabled", () => {
    const button = renderControls({ disabled: true });
    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

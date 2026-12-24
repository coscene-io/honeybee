// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";
import { useMemo } from "react";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import KeyListener from "@foxglove/studio-base/components/KeyListener";
import { useWorkspaceStore } from "@foxglove/studio-base/context/Workspace/WorkspaceContext";
import { useCommandHandlers } from "@foxglove/studio-base/keybindings/KeybindingsContext";
import type { CommandHandler } from "@foxglove/studio-base/keybindings/types";

import { setup } from "./canvas";
import { SegmentationCanvas } from "../../components/SegmentationCanvas/SegmentationCanvas";
import { SegmentationTree } from "../../components/SegmentationTree/SegmentationTree";
import type { DecodedSegmentationFrame } from "../../runtime";
import { render, testAppConfiguration } from "../../testing/host";
import { TEST_DECODED_FRAME } from "../../testing/nativeFrame";

/**
 * Harness of the keyboard focus contract (`shortcutFocusMatrix.test.tsx`): the annotation tree and
 * canvas as the app mounts them, plus the app-wide shortcuts that compete for the same keys.
 *
 * The app-wide owners (Workspace, playback, moments, timeline zoom, Plot) need a player and a
 * layout. They are stood in for here: registry commands by handlers that record the command id,
 * pre-registry listeners by listeners that keep the owner's keys and guards and record the command
 * id they would run. Canvas commands are observed by their effect.
 */

/** Focus positions of the contract, as the annotator reaches them. */
export type FocusPosition =
  "canvas" | "sizeSlider" | "treeRow" | "body" | "timeline" | "timelineToolbarButton" | "textInput";

export type KeyPress = {
  key: string;
  code: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
};

// The command ids each listener reports to the registry's shadow mode, as the real ones do.
const WORKSPACE_COMMANDS = {
  "[": "layout.toggleLeftSidebar",
  "]": "layout.toggleRightSidebar",
  KeyO: (event: KeyboardEvent) =>
    event.shiftKey ? "file.openConnection" : event.altKey ? "file.openRemote" : "file.open",
};
const PLOT_COMMANDS = { v: "plot.zoomY", b: "plot.zoomXY" };

/** App commands the registry runs; the harness records them instead of running them. */
const RECORDED_COMMANDS = [
  "playback.togglePlay",
  "playback.stepBackward",
  "playback.stepForward",
  "playback.seekToStart",
  "playback.speedDown",
  "playback.speedUp",
  "moments.create",
  "moments.selectPrevious",
  "moments.selectNext",
  "moments.seekToSelected",
  "moments.setStart",
  "moments.setEnd",
  "moments.delete",
  "timeline.zoomIn",
  "timeline.zoomOut",
  "timeline.zoomFit",
];

function recordingHandlers(record: (id: string) => void): Record<string, CommandHandler> {
  return Object.fromEntries(
    RECORDED_COMMANDS.map((id) => [
      id,
      {
        run: () => {
          record(id);
        },
      },
    ]),
  );
}

/**
 * The app-wide owners as they are mounted today: Workspace and Plot through global KeyListeners,
 * playback, moments and timeline zoom through the registry.
 */
function LegacyGlobalShortcuts({ record }: { record: (id: string) => void }): React.JSX.Element {
  const workspace = useMemo(
    () => ({
      "[": () => {
        record("layout.toggleLeftSidebar");
      },
      "]": () => {
        record("layout.toggleRightSidebar");
      },
      KeyO: (event: KeyboardEvent) => {
        if (!(event.ctrlKey || event.metaKey)) {
          return false;
        }
        record(
          event.shiftKey ? "file.openConnection" : event.altKey ? "file.openRemote" : "file.open",
        );
        return true;
      },
    }),
    [record],
  );
  // Playback, moments and timeline zoom run from the registry (phase 3): their commands are
  // recorded instead of run. Where each applies is the real keybinding table.
  useCommandHandlers(recordingHandlers(record));
  const plot = useMemo(
    () => ({
      v: () => {
        record("plot.zoomY");
      },
      b: () => {
        record("plot.zoomXY");
      },
    }),
    [record],
  );
  return (
    <>
      <KeyListener global keyDownHandlers={workspace} commands={WORKSPACE_COMMANDS} />
      <KeyListener global keyDownHandlers={plot} commands={PLOT_COMMANDS} />
    </>
  );
}

function HelpProbe(): React.JSX.Element {
  const open = useWorkspaceStore((store) => store.dialogs.keyboardShortcuts.open);
  return <output data-testid="shortcuts-help" data-open={String(open)} />;
}

/** Everything a key press can change that the contract looks at. */
type Snapshot = {
  mode: string | undefined;
  radius: number;
  panTool: string | undefined;
  help: string | undefined;
  editing: boolean;
  cursor: string;
  recorded: number;
};

export type ShortcutContract = {
  focus: (position: FocusPosition) => void;
  /** Lets focus-visible ripples and other deferred updates of the last step finish. */
  settle: () => Promise<void>;
  /** Presses a key where focus is and returns the command ids it ran, sorted. */
  press: (key: KeyPress) => string[];
  /** Switches the brush to the eraser without moving focus, so B has something to do. */
  useEraser: () => void;
};

/**
 * Mounts the contract's page in brush editing, the state every annotation shortcut applies to.
 * With `shadowLog`, the registry logs where it disagrees with the listeners it shadows.
 */
export async function shortcutContract({
  shadowLog = false,
}: { shadowLog?: boolean } = {}): Promise<ShortcutContract> {
  const { store } = await setup();
  await testAppConfiguration().set(AppSetting.KEYBINDINGS_SHADOW_LOG, shadowLog);
  Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
    configurable: true,
    value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  });
  const recorded: string[] = [];
  const record = (id: string) => {
    recorded.push(id);
  };
  // The Image panel's camera, which the canvas' view shortcuts move.
  const frame: DecodedSegmentationFrame = {
    ...TEST_DECODED_FRAME,
    viewControls: {
      reset: () => {
        record("segmentation.view.fit");
      },
      hasModifiedView: () => false,
      zoom: (ratio) => {
        record(ratio > 1 ? "segmentation.view.zoomIn" : "segmentation.view.zoomOut");
      },
      panBy: () => {},
      wheel: () => {},
      mouseDown: () => {},
    },
  };
  render(
    <>
      <LegacyGlobalShortcuts record={record} />
      <HelpProbe />
      <div data-timeline-scrubber="" tabIndex={0} aria-label="Timeline">
        <div data-timeline-toolbar="">
          <button type="button">Next frame</button>
        </div>
      </div>
      <input aria-label="Instance name" />
      <SegmentationTree store={store} />
      <SegmentationCanvas decodedFrame={frame} store={store} />
    </>,
  );
  act(() => {
    store.getState().setFocus({ type: "instance", id: "instance-empty" });
    store.getState().setEditing(true);
  });
  // The view tools show the zoom and the pan tool, which view shortcuts change.
  fireEvent.click(screen.getByRole("button", { name: "View tools" }));

  const tools = () => screen.getByTestId("edit-tools");
  const viewport = () => screen.getByTestId("segmentation-viewport");
  const svg = () => screen.getByRole("img", { name: "Frame polygons" });
  const snapshot = (): Snapshot => ({
    mode:
      screen
        .queryByTestId("edit-tools")
        ?.querySelector("[data-brush-mode][aria-pressed=true]")
        ?.getAttribute("data-brush-mode") ?? undefined,
    radius: Number(
      screen.queryByTestId("edit-tools")?.querySelector("input[type=range]")?.getAttribute("value"),
    ),
    panTool: screen.getByRole("button", { name: "Pan" }).getAttribute("aria-pressed") ?? undefined,
    help: screen.getByTestId("shortcuts-help").getAttribute("data-open") ?? undefined,
    editing: store.getState().editing,
    cursor: svg().style.cursor,
    recorded: recorded.length,
  });

  const target = (position: FocusPosition): HTMLElement => {
    switch (position) {
      case "canvas":
        return viewport();
      case "sizeSlider":
        return within(tools()).getByRole("slider");
      case "treeRow":
        return document.querySelector<HTMLElement>("[data-tree-primary]")!;
      case "body":
        return document.body;
      case "timeline":
        return screen.getByLabelText("Timeline");
      case "timelineToolbarButton":
        return screen.getByRole("button", { name: "Next frame" });
      case "textInput":
        return screen.getByRole("textbox", { name: "Instance name" });
    }
  };

  let position: FocusPosition = "canvas";
  const focus = (next: FocusPosition) => {
    position = next;
    act(() => {
      if (next === "body") {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      } else {
        target(next).focus();
      }
    });
    expect(document.activeElement).toBe(target(next));
  };

  const press = (key: KeyPress): string[] => {
    const before = snapshot();
    const element = document.activeElement ?? document.body;
    act(() => {
      fireEvent.keyDown(element, key);
    });
    const after = snapshot();
    act(() => {
      fireEvent.keyUp(document.activeElement ?? document.body, key);
    });
    const released = snapshot();
    const ran = recorded.slice(before.recorded);
    if (before.mode != undefined && after.mode != undefined && before.mode !== after.mode) {
      ran.push(
        key.code === "Numpad1"
          ? "segmentation.brush.toggle"
          : after.mode === "erase"
            ? "segmentation.brush.erase"
            : "segmentation.brush.paint",
      );
    }
    if (after.radius > before.radius) {
      ran.push("segmentation.brush.larger");
    } else if (after.radius < before.radius) {
      ran.push("segmentation.brush.smaller");
    }
    if (before.panTool !== after.panTool) {
      ran.push("segmentation.view.panTool");
    }
    if (before.help !== after.help) {
      ran.push("segmentation.showShortcuts");
    }
    if (before.editing !== after.editing) {
      ran.push("segmentation.edit.toggle");
    }
    // Held: the grab cursor shows while the key is down and goes with its release.
    if (after.cursor.includes("grab") && released.cursor === before.cursor) {
      ran.push("segmentation.view.temporaryPan");
    }
    // Restore what the next press of the same test reads.
    act(() => {
      if (!store.getState().editing) {
        store.getState().setEditing(true);
      }
    });
    if (document.activeElement !== target(position)) {
      focus(position);
    }
    return ran.sort();
  };

  const useEraser = () => {
    fireEvent.click(within(tools()).getByRole("button", { name: /Eraser/ }));
    focus(position);
  };

  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  return { focus, press, settle, useEraser };
}

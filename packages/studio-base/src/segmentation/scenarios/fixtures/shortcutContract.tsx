// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, within } from "@testing-library/react";
import { useMemo } from "react";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import KeyListener from "@foxglove/studio-base/components/KeyListener";
import { isTimelineKeyboardEvent } from "@foxglove/studio-base/components/PlaybackControls/timelineKeyboardFocus";
import { useWorkspaceStore } from "@foxglove/studio-base/context/Workspace/WorkspaceContext";

import { setup } from "./canvas";
import { useBodyBrushKeys } from "../../bodyBrushKeys";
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
 * layout. They are stood in for here by listeners that keep each owner's keys and guards and
 * record the command id they would run. Canvas commands are observed by their effect.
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
};

const hasModifier = (event: KeyboardEvent) => event.ctrlKey || event.metaKey || event.altKey;

// The command ids each listener reports to the registry's shadow mode, as the real ones do.
const WORKSPACE_COMMANDS = {
  "[": "layout.toggleLeftSidebar",
  "]": "layout.toggleRightSidebar",
  KeyO: (event: KeyboardEvent) =>
    event.shiftKey ? "file.openConnection" : event.altKey ? "file.openRemote" : "file.open",
};
const PLAYBACK_COMMANDS = {
  " ": "playback.togglePlay",
  ArrowLeft: "playback.stepBackward",
  ArrowRight: "playback.stepForward",
  Home: "playback.seekToStart",
  Minus: "playback.speedDown",
  Equal: "playback.speedUp",
};
const MOMENT_COMMANDS = {
  Digit1: (event: KeyboardEvent) => (event.altKey ? "moments.create" : undefined),
  ArrowUp: "moments.selectPrevious",
  ArrowDown: "moments.selectNext",
  Enter: "moments.seekToSelected",
  i: "moments.setStart",
  o: "moments.setEnd",
  Delete: "moments.delete",
  Backspace: "moments.delete",
};
const TIMELINE_ZOOM_COMMANDS = {
  Equal: "timeline.zoomIn",
  Minus: "timeline.zoomOut",
  KeyZ: "timeline.zoomFit",
};
const PLOT_COMMANDS = { v: "plot.zoomY", b: "plot.zoomXY" };

/** Workspace, playback, moments, timeline zoom and Plot, as their global KeyListeners are today. */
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
  const playback = useMemo(
    () => ({
      " ": (event: KeyboardEvent) => {
        if (
          event.target instanceof HTMLElement &&
          event.target.closest("button") &&
          event.target.closest(
            "[data-timeline-toolbar], [data-moment-track-controls], [role=dialog]",
          )
        ) {
          return false;
        }
        record("playback.togglePlay");
        return true;
      },
      ArrowLeft: () => {
        record("playback.stepBackward");
      },
      ArrowRight: () => {
        record("playback.stepForward");
      },
      Home: (event: KeyboardEvent) => {
        if (
          event.defaultPrevented ||
          hasModifier(event) ||
          event.shiftKey ||
          (event.target instanceof HTMLElement &&
            event.target.closest(
              "[role=menu], [role=listbox], [role=tablist], [role=grid], [role=dialog]",
            ))
        ) {
          return false;
        }
        record("playback.seekToStart");
        return true;
      },
      Minus: (event: KeyboardEvent) => {
        if (hasModifier(event)) {
          return false;
        }
        record("playback.speedDown");
        return true;
      },
      Equal: (event: KeyboardEvent) => {
        if (hasModifier(event)) {
          return false;
        }
        record("playback.speedUp");
        return true;
      },
    }),
    [record],
  );
  const moments = useMemo(() => {
    const plain = (event: KeyboardEvent) =>
      isTimelineKeyboardEvent(event) && !hasModifier(event) && !event.shiftKey;
    const timeline =
      (id: string, guard: (event: KeyboardEvent) => boolean) => (event: KeyboardEvent) => {
        if (!guard(event)) {
          return false;
        }
        record(id);
        return true;
      };
    return {
      Digit1: (event: KeyboardEvent) => {
        if (event.altKey) {
          record("moments.create");
        }
      },
      ArrowUp: timeline("moments.selectPrevious", plain),
      ArrowDown: timeline("moments.selectNext", plain),
      Enter: timeline("moments.seekToSelected", plain),
      i: timeline("moments.setStart", plain),
      o: timeline("moments.setEnd", plain),
      Delete: timeline("moments.delete", isTimelineKeyboardEvent),
      Backspace: timeline("moments.delete", isTimelineKeyboardEvent),
    };
  }, [record]);
  const timelineZoom = useMemo(
    () => ({
      Equal: (event: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(event) || !(event.ctrlKey || event.metaKey)) {
          return false;
        }
        record("timeline.zoomIn");
        return true;
      },
      Minus: (event: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(event) || !(event.ctrlKey || event.metaKey)) {
          return false;
        }
        record("timeline.zoomOut");
        return true;
      },
      KeyZ: (event: KeyboardEvent) => {
        if (!isTimelineKeyboardEvent(event) || !event.shiftKey || hasModifier(event)) {
          return false;
        }
        record("timeline.zoomFit");
        return true;
      },
    }),
    [record],
  );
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
  useBodyBrushKeys({ active: true });
  return (
    <>
      <KeyListener global keyDownHandlers={workspace} commands={WORKSPACE_COMMANDS} />
      <KeyListener global keyDownHandlers={playback} commands={PLAYBACK_COMMANDS} />
      <KeyListener global keyDownHandlers={moments} commands={MOMENT_COMMANDS} />
      <KeyListener global keyDownHandlers={timelineZoom} commands={TIMELINE_ZOOM_COMMANDS} />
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

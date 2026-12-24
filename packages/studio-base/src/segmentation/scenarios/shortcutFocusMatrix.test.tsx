/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { cleanup } from "@testing-library/react";

import { allowSlowRunner } from "../testing/slowRunner";
import { shortcutContract, type FocusPosition, type KeyPress } from "./fixtures/shortcutContract";

allowSlowRunner();

afterEach(cleanup);

/**
 * The keyboard focus contract of brush editing: where focus is × the key pressed → the commands
 * that run. It was measured in the app on #1662 (shortcut focus report) and is what the keybinding
 * registry has to keep. A changed cell is a behavior change: say so in the cell's comment and in
 * the pull request.
 *
 * Command ids (cells name what ran by these ids):
 * - segmentation.brush.paint / erase / toggle / smaller / larger
 * - segmentation.view.fit / fitSelection / actualSize / zoomIn / zoomOut / panTool /
 *   temporaryPan / peekOriginal / toggleOriginal
 * - segmentation.edit.toggle / cancel / delete / undo / redo, segmentation.drawing.polygon /
 *   quick, segmentation.vertex.nudge*, segmentation.canvas.contextMenu, segmentation.showShortcuts
 * - playback.togglePlay / stepBackward / stepForward / seekToStart / speedDown / speedUp
 * - moments.create / selectPrevious / selectNext / seekToSelected / setStart / setEnd / delete
 * - timeline.zoomIn / zoomOut / zoomFit
 * - layout.toggleLeftSidebar / toggleRightSidebar, file.open / openConnection / openRemote
 * - panels.selectAll / quickActions / clearSelection / exitFullscreen, plot.zoomY / zoomXY,
 *   threeDee.togglePerspective
 */
const KEYS = {
  b: { key: "b", code: "KeyB" },
  e: { key: "e", code: "KeyE" },
  numpad1: { key: "1", code: "Numpad1" },
  numpad1NumLockOff: { key: "End", code: "Numpad1" },
  bracketLeft: { key: "[", code: "BracketLeft" },
  bracketRight: { key: "]", code: "BracketRight" },
  up: { key: "ArrowUp", code: "ArrowUp" },
  down: { key: "ArrowDown", code: "ArrowDown" },
  left: { key: "ArrowLeft", code: "ArrowLeft" },
  right: { key: "ArrowRight", code: "ArrowRight" },
  shiftRight: { key: "ArrowRight", code: "ArrowRight", shiftKey: true },
  altRight: { key: "ArrowRight", code: "ArrowRight", altKey: true },
  space: { key: " ", code: "Space" },
  help: { key: "?", code: "Slash", shiftKey: true },
  h: { key: "h", code: "KeyH" },
  f: { key: "f", code: "KeyF" },
  equal: { key: "=", code: "Equal" },
  altDigit1: { key: "¡", code: "Digit1", altKey: true },
  digit1: { key: "1", code: "Digit1" },
  home: { key: "Home", code: "Home" },
  enter: { key: "Enter", code: "Enter" },
  v: { key: "v", code: "KeyV" },
} satisfies Record<string, KeyPress>;

type KeyName = keyof typeof KEYS;
type Row = Record<KeyName, readonly string[]>;

const NONE: readonly string[] = [];
const STEP_BACK = ["playback.stepBackward"];
const STEP = ["playback.stepForward"];

/** Keys that mean the same everywhere outside the canvas and text fields. */
const APP_WIDE = {
  left: STEP_BACK,
  right: STEP,
  shiftRight: STEP,
  altRight: STEP,
  altDigit1: ["moments.create"],
  digit1: NONE,
  home: ["playback.seekToStart"],
  equal: ["playback.speedUp"],
  // Changed in phase 4: V and B switch a Plot's zoom mode only with focus in that Plot (the "plot"
  // row). On #1662 every Plot took them from anywhere, B included while annotating.
  v: NONE,
} as const;

const MATRIX: Record<FocusPosition, Row> = {
  // The edited canvas: annotation keys first, ←/→ and Alt+1 pass through to the app.
  canvas: {
    b: ["segmentation.brush.paint"],
    e: ["segmentation.brush.erase"],
    numpad1: ["segmentation.brush.toggle"],
    numpad1NumLockOff: ["segmentation.brush.toggle"],
    bracketLeft: ["segmentation.brush.smaller"],
    bracketRight: ["segmentation.brush.larger"],
    up: ["segmentation.brush.larger"],
    down: ["segmentation.brush.smaller"],
    left: STEP_BACK,
    right: STEP,
    shiftRight: STEP,
    altRight: STEP,
    space: ["segmentation.view.temporaryPan"],
    help: ["segmentation.showShortcuts"],
    h: ["segmentation.view.panTool"],
    f: ["segmentation.view.fit"],
    equal: ["segmentation.view.zoomIn"],
    altDigit1: ["moments.create"],
    digit1: NONE,
    home: NONE,
    enter: ["segmentation.edit.toggle"],
    v: NONE,
  },
  // The brush size slider keeps its native keys; nothing else runs from it.
  sizeSlider: {
    b: NONE,
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: NONE,
    bracketRight: NONE,
    up: NONE,
    down: NONE,
    left: NONE,
    right: NONE,
    shiftRight: NONE,
    altRight: NONE,
    space: NONE,
    help: NONE,
    h: NONE,
    f: NONE,
    equal: NONE,
    altDigit1: NONE,
    digit1: NONE,
    home: NONE,
    enter: NONE,
    v: NONE,
  },
  // A tree row: brush keys stay off (by design), view keys such as ? reach the canvas.
  treeRow: {
    ...APP_WIDE,
    b: NONE,
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: ["layout.toggleLeftSidebar"],
    bracketRight: ["layout.toggleRightSidebar"],
    up: NONE,
    down: NONE,
    space: ["playback.togglePlay"],
    help: ["segmentation.showShortcuts"],
    h: NONE,
    f: ["segmentation.view.fit"],
    // = is a canvas zoom key the tree forwards, so it does not change the playback speed here.
    equal: ["segmentation.view.zoomIn"],
    // The row's own Enter leaves edit mode; it is the tree's key, not a shortcut.
    enter: ["segmentation.edit.toggle"],
  },
  // Nothing focused: brush keys go to the edited canvas (#1662).
  body: {
    ...APP_WIDE,
    // Changed in phase 4: on #1662 a Plot panel's global B took the key first, so B only switched
    // the Plot zoom mode.
    b: ["segmentation.brush.paint"],
    e: ["segmentation.brush.erase"],
    numpad1: ["segmentation.brush.toggle"],
    numpad1NumLockOff: ["segmentation.brush.toggle"],
    // Changed in phase 4: on #1662 the Workspace's [ / ] took the key first and toggled a sidebar.
    // While the brush paints, [ / ] size it (the sidebar commands' when says so).
    bracketLeft: ["segmentation.brush.smaller"],
    bracketRight: ["segmentation.brush.larger"],
    up: ["segmentation.brush.larger"],
    down: ["segmentation.brush.smaller"],
    space: ["playback.togglePlay"],
    help: NONE,
    h: NONE,
    f: NONE,
    enter: NONE,
  },
  // The timeline scrubber: moments take ↑/↓ and Enter.
  timeline: {
    ...APP_WIDE,
    b: NONE,
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: ["layout.toggleLeftSidebar"],
    bracketRight: ["layout.toggleRightSidebar"],
    up: ["moments.selectPrevious"],
    down: ["moments.selectNext"],
    space: ["playback.togglePlay"],
    help: NONE,
    h: NONE,
    f: NONE,
    enter: ["moments.seekToSelected"],
  },
  // A button of the timeline toolbar: Space presses the button instead of playing.
  timelineToolbarButton: {
    ...APP_WIDE,
    b: NONE,
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: ["layout.toggleLeftSidebar"],
    bracketRight: ["layout.toggleRightSidebar"],
    up: NONE,
    down: NONE,
    space: NONE,
    help: NONE,
    h: NONE,
    f: NONE,
    enter: NONE,
  },
  // A Plot panel the user clicked (new in phase 4): V / B switch its zoom mode while held.
  plot: {
    ...APP_WIDE,
    b: ["plot.zoomXY"],
    v: ["plot.zoomY"],
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: ["layout.toggleLeftSidebar"],
    bracketRight: ["layout.toggleRightSidebar"],
    up: NONE,
    down: NONE,
    space: ["playback.togglePlay"],
    help: NONE,
    h: NONE,
    f: NONE,
    enter: NONE,
  },
  // Typing in a text field never runs a shortcut.
  textInput: {
    b: NONE,
    e: NONE,
    numpad1: NONE,
    numpad1NumLockOff: NONE,
    bracketLeft: NONE,
    bracketRight: NONE,
    up: NONE,
    down: NONE,
    left: NONE,
    right: NONE,
    shiftRight: NONE,
    altRight: NONE,
    space: NONE,
    help: NONE,
    h: NONE,
    f: NONE,
    equal: NONE,
    altDigit1: NONE,
    digit1: NONE,
    home: NONE,
    enter: NONE,
    v: NONE,
  },
};

const CELLS = Object.entries(MATRIX).flatMap(([position, row]) =>
  Object.entries(row).map(([key, commands]) => ({
    position: position as FocusPosition,
    key: key as KeyName,
    commands,
  })),
);

/**
 * Cells where the registry's choice and what the app does differ. Phases 1 to 3 listed the three
 * page-body quirks of #1662 here (B behind a Plot panel, [ and ]); nothing has run outside the
 * registry since phase 4.
 */
const SHADOW_DISAGREEMENTS = new Set<string>();

describe("keyboard focus contract", () => {
  it.each(CELLS)("$position + $key runs $commands", async ({ position, key, commands }) => {
    const contract = await shortcutContract();
    contract.focus(position);
    if (key === "b") {
      contract.useEraser();
    }
    const ran = contract.press(KEYS[key]);
    await contract.settle();
    expect(ran).toEqual([...commands].sort());
  });

  it.each(CELLS)("shadow mode agrees: $position + $key", async ({ position, key }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const contract = await shortcutContract({ shadowLog: true });
      contract.focus(position);
      if (key === "b") {
        contract.useEraser();
      }
      contract.press(KEYS[key]);
      await contract.settle();
      const logged = warn.mock.calls
        .map((call) => call.join(" "))
        .filter((line) => line.includes("keybindings"));
      if (SHADOW_DISAGREEMENTS.has(`${position} + ${key}`)) {
        expect(logged).not.toEqual([]);
      } else {
        expect(logged).toEqual([]);
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe("IME composition", () => {
  // Chinese input: while a composition is open, the keys build the text, never a shortcut. Brush
  // keys now also work with nothing focused, where an IME can still be composing.
  it.each(["canvas", "body"] as const)("runs no shortcut from the %s", async (position) => {
    const contract = await shortcutContract();
    contract.focus(position);
    for (const key of ["b", "e", "numpad1", "bracketLeft", "up", "space", "help"] as const) {
      expect(contract.press({ ...KEYS[key], isComposing: true })).toEqual([]);
    }
    await contract.settle();
  });
});

describe("[ and ] outside brush editing", () => {
  // Changed in phase 4: [ / ] toggle the sidebars unless the brush paints, from the canvas too
  // (on #1662 the canvas kept them and nothing happened).
  it("toggle the sidebars from the canvas and the page body", async () => {
    const contract = await shortcutContract({ brush: false });
    for (const position of ["canvas", "body"] as const) {
      contract.focus(position);
      expect(contract.press(KEYS.bracketLeft)).toEqual(["layout.toggleLeftSidebar"]);
      expect(contract.press(KEYS.bracketRight)).toEqual(["layout.toggleRightSidebar"]);
    }
    await contract.settle();
  });
});

describe("the user's keys", () => {
  it("run the command, and a removed default key no longer does", async () => {
    const contract = await shortcutContract({
      userKeybindings: JSON.stringify([
        { command: "segmentation.brush.toggle", chords: [{ key: "t" }] },
      ]),
    });
    for (const position of ["canvas", "body"] as const) {
      contract.focus(position);
      expect(contract.press({ key: "t", code: "KeyT" })).toEqual(["segmentation.brush.toggle"]);
      expect(contract.press(KEYS.numpad1)).toEqual([]);
    }
    // Where the command applies does not change with its keys: not from a tree row.
    contract.focus("treeRow");
    expect(contract.press({ key: "t", code: "KeyT" })).toEqual([]);
    await contract.settle();
  });
});

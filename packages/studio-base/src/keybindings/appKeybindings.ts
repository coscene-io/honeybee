// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isPlainChord, type Chord } from "./chord";
import {
  KeybindingPriority,
  type CommandDefinition,
  type DefaultKeybinding,
  type HelpSection,
  type KeybindingContribution,
} from "./types";

/**
 * Not typing, not on a slider or scroll bar (which keep their keys), and not inside a region that
 * owns its keys (the annotation canvas).
 */
const APP_FOCUS = "!editableFocus && !rangeWidget && !dialog && !menu";
export const APP_WHEN = `${APP_FOCUS} && !inputOwner`;
/**
 * As `APP_WHEN`, but a region's own surface still passes the key on when no command of the
 * region claimed it: ←/→ step frames and Alt+1 marks a moment from the annotation canvas.
 */
export const APP_SURFACE_WHEN = `${APP_FOCUS} && (!inputOwner || (inputOwner.surface && !defaultPrevented))`;

/**
 * [ and ] size the annotation brush while it paints (on the canvas, or with nothing focused);
 * otherwise, including from the canvas surface, they toggle the sidebars. The brush commands win
 * by band anyway; the condition says it, so the settings page shows no conflict to resolve.
 */
const SIDEBAR_WHEN = `${APP_SURFACE_WHEN} && !(segmentation.brush && (segmentation.canvas || focus.body))`;

const title = (key: string) => ({ ns: "keybindings", key });

type CommandSpec = Omit<CommandDefinition, "title" | "category"> & { chords: readonly Chord[] };

function group(
  category: string,
  specs: Record<string, CommandSpec>,
): { commands: CommandDefinition[]; bindings: DefaultKeybinding[] } {
  const commands: CommandDefinition[] = [];
  const bindings: DefaultKeybinding[] = [];
  for (const [titleKey, { chords, ...command }] of Object.entries(specs)) {
    commands.push({ ...command, title: title(titleKey), category });
    bindings.push(...chords.map((chord) => ({ command: command.id, chord })));
  }
  return { commands, bindings };
}

const steps = (key: "ArrowLeft" | "ArrowRight"): Chord[] => [
  { key },
  { key, shift: true },
  { key, alt: true },
  { key, alt: true, shift: true },
];

const { global, region } = KeybindingPriority;

const GROUPS = [
  group("playback", {
    playPause: {
      id: "playback.togglePlay",
      repeat: false,
      when: `${APP_WHEN} && !toolbarButton`,
      priority: global,
      chords: [{ key: " " }],
    },
    stepBackward: {
      id: "playback.stepBackward",
      when: APP_SURFACE_WHEN,
      priority: global,
      chords: steps("ArrowLeft"),
    },
    stepForward: {
      id: "playback.stepForward",
      when: APP_SURFACE_WHEN,
      priority: global,
      chords: steps("ArrowRight"),
    },
    seekToStart: {
      id: "playback.seekToStart",
      when: `${APP_WHEN} && !compositeWidget && !defaultPrevented`,
      priority: global,
      chords: [{ key: "Home" }],
    },
    speedDown: {
      id: "playback.speedDown",
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "Minus" }, { code: "Minus", shift: true }],
    },
    speedUp: {
      id: "playback.speedUp",
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "Equal", shift: true }, { code: "Equal" }],
    },
  }),
  group("moments", {
    createMoment: {
      id: "moments.create",
      repeat: false,
      when: APP_SURFACE_WHEN,
      priority: global,
      chords: [{ code: "Digit1", alt: true }],
    },
    selectPreviousMoment: {
      id: "moments.selectPrevious",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "ArrowUp" }],
    },
    selectNextMoment: {
      id: "moments.selectNext",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "ArrowDown" }],
    },
    seekToMoment: {
      id: "moments.seekToSelected",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "Enter" }],
    },
    setMomentStart: {
      id: "moments.setStart",
      repeat: false,
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "i" }],
    },
    setMomentEnd: {
      id: "moments.setEnd",
      repeat: false,
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "o" }],
    },
    deleteMoment: {
      id: "moments.delete",
      repeat: false,
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ key: "Delete" }, { key: "Backspace" }],
    },
  }),
  group("timeline", {
    timelineZoomIn: {
      id: "timeline.zoomIn",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [
        { code: "Equal", mod: true },
        { code: "Equal", mod: true, shift: true },
      ],
    },
    timelineZoomOut: {
      id: "timeline.zoomOut",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [
        { code: "Minus", mod: true },
        { code: "Minus", mod: true, shift: true },
      ],
    },
    timelineZoomFit: {
      id: "timeline.zoomFit",
      when: `${APP_WHEN} && timeline.scrubber`,
      priority: region,
      chords: [{ code: "KeyZ", shift: true }],
    },
  }),
  group("layout", {
    toggleLeftSidebar: {
      id: "layout.toggleLeftSidebar",
      repeat: false,
      when: SIDEBAR_WHEN,
      priority: global,
      chords: [{ key: "[" }],
    },
    toggleRightSidebar: {
      id: "layout.toggleRightSidebar",
      repeat: false,
      when: SIDEBAR_WHEN,
      priority: global,
      chords: [{ key: "]" }],
    },
    openFile: {
      id: "file.open",
      repeat: false,
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "KeyO", mod: true }],
    },
    openConnection: {
      id: "file.openConnection",
      repeat: false,
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "KeyO", mod: true, shift: true }],
    },
    openRemoteFile: {
      id: "file.openRemote",
      repeat: false,
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "KeyO", mod: true, alt: true }],
    },
  }),
  group("panels", {
    selectAllPanels: {
      id: "panels.selectAll",
      when: APP_WHEN,
      priority: global,
      chords: [{ key: "a", mod: true }],
    },
    panelQuickActions: {
      id: "panels.quickActions",
      when: APP_WHEN,
      priority: global,
      chords: [{ code: "Backquote" }, { code: "Backquote", shift: true }],
    },
    clearPanelSelection: {
      id: "panels.clearSelection",
      when: APP_WHEN,
      priority: global,
      chords: [{ key: "Escape" }],
    },
    exitFullscreen: {
      id: "panels.exitFullscreen",
      when: APP_WHEN,
      priority: region,
      chords: [{ key: "Escape" }],
    },
    plotZoomY: {
      id: "plot.zoomY",
      when: APP_WHEN,
      priority: region,
      chords: [{ key: "v" }],
    },
    plotZoomXY: {
      id: "plot.zoomXY",
      when: APP_WHEN,
      priority: region,
      chords: [{ key: "b" }],
    },
    togglePerspective: {
      id: "threeDee.togglePerspective",
      repeat: false,
      when: APP_WHEN,
      priority: region,
      chords: [{ key: "3" }],
    },
  }),
];

const general = (key: string) => ({ ns: "general", key });
const APP_COLUMN = { id: "app", order: 0 };

const APP_HELP: HelpSection[] = [
  {
    id: "playback",
    column: APP_COLUMN,
    title: general("shortcutsSectionPlayback"),
    order: 0,
    rows: [
      { title: general("shortcutPlayPause"), commands: ["playback.togglePlay"] },
      {
        title: general("shortcutSeekStep"),
        commands: ["playback.stepBackward", "playback.stepForward"],
        chords: isPlainChord,
      },
      { title: general("shortcutSeekToStart"), commands: ["playback.seekToStart"] },
      {
        title: general("shortcutPlaybackSpeed"),
        commands: ["playback.speedDown", "playback.speedUp"],
        chords: (chord) => (chord.code === "Equal" ? chord.shift === true : chord.shift !== true),
      },
    ],
  },
  {
    id: "moments",
    column: APP_COLUMN,
    title: general("shortcutsSectionMoments"),
    order: 1,
    rows: [
      {
        title: general("shortcutSelectMoment"),
        commands: ["moments.selectPrevious", "moments.selectNext"],
      },
      { title: general("shortcutSeekToMoment"), commands: ["moments.seekToSelected"] },
      { title: general("shortcutCreateMoment"), commands: ["moments.create"] },
      { title: general("shortcutSetInOut"), commands: ["moments.setStart", "moments.setEnd"] },
      { title: general("shortcutDeleteMoment"), commands: ["moments.delete"] },
    ],
  },
  {
    id: "timeline",
    column: APP_COLUMN,
    title: general("shortcutsSectionTimeline"),
    order: 2,
    rows: [
      {
        title: general("shortcutZoom"),
        commands: ["timeline.zoomIn", "timeline.zoomOut"],
        chords: isPlainChord,
      },
      { title: general("shortcutZoomFit"), commands: ["timeline.zoomFit"] },
      {
        title: general("shortcutZoomCursor"),
        gestures: (t, platform) => [
          `${platform === "mac" ? "⌘" : "Ctrl"} + ${t("mouseWheel", { ns: "general" })}`,
        ],
      },
    ],
  },
];

/** The app's own commands; the Workspace contributes this table. */
export const APP_KEYBINDINGS: KeybindingContribution = {
  commands: GROUPS.flatMap((entry) => entry.commands),
  bindings: GROUPS.flatMap((entry) => entry.bindings),
  help: APP_HELP,
};

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { Chord } from "@foxglove/studio-base/keybindings/chord";
import {
  KeybindingPriority,
  type CommandDefinition,
  type DefaultKeybinding,
  type HelpSection,
  type KeybindingContribution,
} from "@foxglove/studio-base/keybindings/types";

/**
 * Context keys the annotation canvas answers (see `useCanvasKeybindings`). The canvas a key press
 * acts on is the one it was pressed in, else the one being edited (the page body, the tree).
 */
export const SegmentationContextKey = {
  /** On the canvas surface: not a control, dialog or menu inside it. */
  canvas: "segmentation.canvas",
  /** On the annotation tree, outside its text fields, dialogs and menus. */
  tree: "segmentation.tree",
  editing: "segmentation.editing",
  drawing: "segmentation.drawing",
  locked: "segmentation.locked",
  /** The brush or eraser paints on this canvas. */
  brush: "segmentation.brush",
  vertexSelected: "segmentation.vertexSelected",
  spaceHeld: "segmentation.spaceHeld",
  peeking: "segmentation.peeking",
} as const;

const K = SegmentationContextKey;

const CANVAS = K.canvas;
const CANVAS_OR_TREE = `(${K.canvas} || ${K.tree})`;
/**
 * Brush keys work on the canvas and with nothing focused, but not from the tree, a slider or a
 * text field (#1662): those keep their own keys.
 */
export const BRUSH_KEYS_WHEN = `${K.brush} && (${K.canvas} || focus.body)`;
const ARROWS_FREE = `!${K.vertexSelected} && !${K.spaceHeld} && !${K.peeking}`;

const title = (key: string) => ({ ns: "segmentation", key });

type CommandSpec = Omit<CommandDefinition, "title" | "category" | "priority"> & {
  title: string;
  chords: readonly (Chord & { when?: string })[];
};

const arrows = (modifier: "plain" | "shift"): Chord[] =>
  (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] as const).map((key) => ({
    key,
    ...(modifier === "shift" && { shift: true }),
  }));

const SPECS: readonly CommandSpec[] = [
  {
    id: "segmentation.canvas.contextMenu",
    title: "shortcutContextMenu",
    when: CANVAS,
    hidden: true,
    chords: [{ key: "ContextMenu" }, { key: "F10", shift: true }],
  },
  {
    id: "segmentation.view.temporaryPan",
    title: "shortcutTemporaryPan",
    when: CANVAS,
    userEditable: true,
    chords: [{ key: " " }],
  },
  {
    id: "segmentation.edit.undo",
    title: "shortcutUndo",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "z", mod: true }],
  },
  {
    id: "segmentation.edit.redo",
    title: "shortcutRedo",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [
      { key: "z", mod: true, shift: true },
      { key: "y", mod: true },
    ],
  },
  {
    id: "segmentation.drawing.polygon",
    title: "shortcutPolygonTool",
    when: `${CANVAS_OR_TREE} && ${K.drawing} && !${K.locked}`,
    userEditable: true,
    chords: [{ key: "p" }],
  },
  {
    id: "segmentation.drawing.quick",
    title: "shortcutQuickTool",
    when: `${CANVAS_OR_TREE} && ${K.drawing} && !${K.locked}`,
    userEditable: true,
    chords: [{ key: "q" }],
  },
  {
    id: "segmentation.brush.paint",
    title: "brush",
    when: BRUSH_KEYS_WHEN,
    userEditable: true,
    chords: [{ key: "b" }],
  },
  {
    id: "segmentation.brush.erase",
    title: "eraser",
    when: BRUSH_KEYS_WHEN,
    userEditable: true,
    chords: [{ key: "e" }],
  },
  {
    id: "segmentation.brush.toggle",
    repeat: false,
    title: "shortcutBrushToggle",
    when: BRUSH_KEYS_WHEN,
    userEditable: true,
    chords: [{ code: "Numpad1" }],
  },
  {
    id: "segmentation.brush.smaller",
    title: "shortcutBrushSmaller",
    when: BRUSH_KEYS_WHEN,
    userEditable: true,
    chords: [{ key: "[" }, { key: "ArrowDown", when: ARROWS_FREE }],
  },
  {
    id: "segmentation.brush.larger",
    title: "shortcutBrushLarger",
    when: BRUSH_KEYS_WHEN,
    userEditable: true,
    chords: [{ key: "]" }, { key: "ArrowUp", when: ARROWS_FREE }],
  },
  {
    id: "segmentation.view.fit",
    title: "shortcutFit",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "f" }],
  },
  {
    id: "segmentation.view.fitSelection",
    title: "shortcutFitSelection",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "f", shift: true }],
  },
  {
    id: "segmentation.view.actualSize",
    title: "shortcutActualSize",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "0" }],
  },
  {
    id: "segmentation.view.zoomIn",
    title: "zoomIn",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "+" }, { key: "=" }],
  },
  {
    id: "segmentation.view.zoomOut",
    title: "zoomOut",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "-" }],
  },
  {
    id: "segmentation.view.panTool",
    repeat: false,
    title: "shortcutPanTool",
    when: CANVAS,
    userEditable: true,
    chords: [{ key: "h" }],
  },
  {
    id: "segmentation.view.peekOriginal",
    title: "shortcutViewOriginal",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "o" }],
  },
  {
    id: "segmentation.view.toggleOriginal",
    repeat: false,
    title: "toggleOriginal",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "o", shift: true }],
  },
  {
    id: "segmentation.showShortcuts",
    repeat: false,
    title: "keyboardShortcuts",
    when: CANVAS_OR_TREE,
    userEditable: true,
    chords: [{ key: "?" }],
  },
  {
    id: "segmentation.vertex.nudge",
    title: "shortcutNudge",
    when: `${CANVAS} && ${K.vertexSelected} && !${K.spaceHeld} && !${K.peeking}`,
    chords: arrows("plain"),
  },
  {
    id: "segmentation.vertex.nudgeLarge",
    title: "shortcutNudgeLarge",
    when: `${CANVAS} && ${K.vertexSelected} && !${K.spaceHeld} && !${K.peeking}`,
    chords: arrows("shift"),
  },
  {
    // Space + arrows pans the image.
    id: "segmentation.view.arrowPan",
    title: "shortcutTemporaryPan",
    when: `${CANVAS} && ${K.spaceHeld} && !${K.peeking}`,
    hidden: true,
    chords: [...arrows("plain"), ...arrows("shift")],
  },
  {
    // While the original image shows, arrows do nothing rather than step frames under it.
    id: "segmentation.view.peekHoldsArrows",
    title: "shortcutViewOriginal",
    when: `${CANVAS} && ${K.peeking}`,
    hidden: true,
    chords: [...arrows("plain"), ...arrows("shift")],
  },
  {
    id: "segmentation.edit.toggle",
    repeat: false,
    title: "shortcutToggleEditing",
    when: CANVAS,
    userEditable: true,
    chords: [{ key: "Enter" }],
  },
  {
    id: "segmentation.edit.delete",
    title: "shortcutDelete",
    when: `${CANVAS_OR_TREE} && !${K.locked}`,
    userEditable: true,
    chords: [{ key: "Delete" }, { key: "Backspace" }],
  },
  {
    id: "segmentation.edit.cancel",
    title: "shortcutCancel",
    when: `${CANVAS_OR_TREE} && !${K.locked}`,
    userEditable: true,
    chords: [{ key: "Escape" }],
  },
];

const COLUMN = { id: "segmentation", title: title("shortcutColumnTitle"), order: 1 };
const plain = (chord: Chord): boolean => chord.shift !== true && chord.alt !== true;
const shiftOnly = (chord: Chord): boolean => chord.shift === true && chord.alt !== true;

const HELP: HelpSection[] = [
  {
    id: "segmentation.view",
    column: COLUMN,
    title: title("shortcutSectionView"),
    order: 0,
    rows: [
      { title: title("shortcutFit"), commands: ["segmentation.view.fit"] },
      { title: title("shortcutFitSelection"), commands: ["segmentation.view.fitSelection"] },
      { title: title("shortcutActualSize"), commands: ["segmentation.view.actualSize"] },
      {
        title: title("shortcutZoom"),
        commands: ["segmentation.view.zoomIn", "segmentation.view.zoomOut"],
      },
      { title: title("shortcutPanTool"), commands: ["segmentation.view.panTool"] },
      {
        title: title("shortcutTemporaryPan"),
        commands: ["segmentation.view.temporaryPan"],
        gestureSuffix: title("shortcutDrag"),
      },
      { title: title("toggleOriginal"), commands: ["segmentation.view.toggleOriginal"] },
      { title: title("shortcutViewOriginal"), commands: ["segmentation.view.peekOriginal"] },
    ],
  },
  {
    id: "segmentation.edit",
    column: COLUMN,
    title: title("shortcutSectionEdit"),
    order: 1,
    rows: [
      { title: title("shortcutPolygonTool"), commands: ["segmentation.drawing.polygon"] },
      { title: title("shortcutQuickTool"), commands: ["segmentation.drawing.quick"] },
      { title: title("shortcutToggleEditing"), commands: ["segmentation.edit.toggle"] },
      { title: title("shortcutCancel"), commands: ["segmentation.edit.cancel"] },
      { title: title("shortcutDeleteVertices"), commands: ["segmentation.edit.delete"] },
      { title: title("shortcutDeleteSelection"), commands: ["segmentation.edit.delete"] },
      {
        title: title("shortcutDeleteVertex"),
        gestures: (t, platform) => [
          `${platform === "mac" ? "Option" : "Alt"} + ${t("shortcutClick", { ns: "segmentation" })}`,
        ],
      },
      { title: title("shortcutNudge"), commands: ["segmentation.vertex.nudge"] },
      { title: title("shortcutNudgeLarge"), commands: ["segmentation.vertex.nudgeLarge"] },
    ],
  },
  {
    id: "segmentation.brush",
    column: COLUMN,
    title: title("shortcutSectionBrush"),
    order: 2,
    rows: [
      {
        title: title("shortcutBrushEraser"),
        commands: ["segmentation.brush.paint", "segmentation.brush.erase"],
      },
      { title: title("shortcutBrushToggle"), commands: ["segmentation.brush.toggle"] },
      {
        title: title("shortcutBrushSize"),
        commands: ["segmentation.brush.smaller", "segmentation.brush.larger"],
      },
    ],
  },
  {
    id: "segmentation.history",
    column: COLUMN,
    title: title("shortcutSectionHistory"),
    order: 3,
    rows: [
      { title: title("shortcutUndo"), commands: ["segmentation.edit.undo"] },
      { title: title("shortcutRedo"), commands: ["segmentation.edit.redo"] },
    ],
  },
  {
    id: "segmentation.frames",
    column: COLUMN,
    title: title("shortcutSectionFrames"),
    order: 4,
    rows: [
      {
        title: title("shortcutStepFrame"),
        commands: ["playback.stepBackward", "playback.stepForward"],
        chords: plain,
      },
      {
        title: title("shortcutStepFrameLarge"),
        commands: ["playback.stepBackward", "playback.stepForward"],
        chords: shiftOnly,
      },
    ],
  },
];

/** The annotation commands and their default chords; the canvas runs them. */
export const SEGMENTATION_KEYBINDINGS: KeybindingContribution = {
  commands: SPECS.map(({ chords: _chords, title: titleKey, ...command }) => ({
    ...command,
    title: title(titleKey),
    category: "segmentation",
    priority: KeybindingPriority.tool,
  })),
  bindings: SPECS.flatMap((spec) =>
    spec.chords.map(({ when, ...chord }): DefaultKeybinding => ({ command: spec.id, chord, when })),
  ),
};

/** The annotation column of the shortcuts help, shown while annotating. */
export const SEGMENTATION_HELP: KeybindingContribution = { commands: [], bindings: [], help: HELP };

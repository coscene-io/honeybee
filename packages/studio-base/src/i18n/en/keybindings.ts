// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

export const keybindings = {
  numpadKey: "Numpad {{digit}}",

  // Shortcut settings
  settingsDescription:
    "Change the keys of spatial annotation shortcuts. Changes apply in this browser only and are not part of the layout.",
  searchShortcuts: "Search by name or key",
  resetAll: "Restore all defaults",
  readOnlyCategory: "Shown for reference; these shortcuts cannot be changed yet.",
  noShortcuts: "No shortcut",
  noMatches: "No shortcut matches the search.",
  modified: "Changed",
  addKey: "Add key",
  pressKeys: "Press the new key… (Esc cancels)",
  removeKey: "Remove {{key}}",
  clearKeys: "Remove all keys",
  resetCommand: "Restore default",
  unsupportedVersion:
    "These shortcuts were saved by a different version. Restore all defaults to replace them.",
  ignoredEntries_one: "{{count}} saved shortcut change could not be read and is ignored.",
  ignoredEntries_other: "{{count}} saved shortcut changes could not be read and are ignored.",
  reservedKey: "{{key}} belongs to the app menu and cannot be used here.",
  conflictBlocking:
    "{{key}} is already used by “{{other}}” in the same place. Remove it there first, or choose another key.",
  conflictWins: "{{key}} is also bound to “{{other}}”; here, “{{command}}” takes it first.",
  conflictLoses: "{{key}} is also bound to “{{other}}”, which takes it first where both apply.",
  conflictMarker: "Conflicts with “{{other}}”",
  customize: "Customize…",
  noEditableShortcuts:
    "Spatial annotation shortcuts appear here once annotation is available for this record.",
  categorySegmentation: "Spatial annotation",
  categoryPlayback: "Playback",
  categoryMoments: "Moments",
  categoryTimeline: "Timeline",
  categoryLayout: "Layout and files",
  categoryPanels: "Panels",

  // Command titles
  playPause: "Play / pause",
  stepBackward: "Step backward",
  stepForward: "Step forward",
  seekToStart: "Seek to start",
  speedDown: "Decrease playback speed",
  speedUp: "Increase playback speed",
  createMoment: "Mark a moment",
  selectPreviousMoment: "Select the previous moment",
  selectNextMoment: "Select the next moment",
  seekToMoment: "Seek to the selected moment",
  setMomentStart: "Set the moment's start to the playhead",
  setMomentEnd: "Set the moment's end to the playhead",
  deleteMoment: "Delete the selected moment",
  timelineZoomIn: "Zoom the timeline in",
  timelineZoomOut: "Zoom the timeline out",
  timelineZoomFit: "Fit the timeline",
  toggleLeftSidebar: "Show / hide the left sidebar",
  toggleRightSidebar: "Show / hide the right sidebar",
  openFile: "Open a local file",
  openConnection: "Open a connection",
  openRemoteFile: "Open a remote file",
  selectAllPanels: "Select all panels",
  panelQuickActions: "Panel quick actions (hold)",
  clearPanelSelection: "Clear the panel selection",
  exitFullscreen: "Exit full screen",
  plotZoomY: "Plot: zoom the Y axis (hold)",
  plotZoomXY: "Plot: zoom both axes (hold)",
  togglePerspective: "3D: toggle perspective",
};

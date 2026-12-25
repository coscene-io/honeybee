// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { isTimelineKeyboardEvent } from "@foxglove/studio-base/components/PlaybackControls/timelineKeyboardFocus";
import {
  isInputOwnedTarget,
  isInputOwnerSurfaceTarget,
} from "@foxglove/studio-base/components/inputOwnership";

/**
 * Context keys every key press has, read from where focus is. Features add their own keys
 * (`segmentation.*`) through `KeybindingRegistry.registerContext`.
 */
export const DomContextKey = {
  /** Typing: inputs of any type, text areas, select boxes and editable content. */
  editableFocus: "editableFocus",
  /** A button, link, slider or other control that has its own keyboard semantics. */
  nativeControl: "nativeControl",
  dialog: "dialog",
  menu: "menu",
  /**
   * A slider, scroll bar, resize handle or spin button: it moves its own value with the arrows,
   * Home, End and Page keys, so app shortcuts on those keys leave it alone.
   */
  rangeWidget: "rangeWidget",
  /** A menu, list, tab list, grid or dialog: widgets that move their own focus with Home/End. */
  compositeWidget: "compositeWidget",
  /** An element's own handler already took the key's default action (preventDefault). */
  defaultPrevented: "defaultPrevented",
  /** Nothing is focused; keys go to the page. */
  bodyFocus: "focus.body",
  /** Inside a region that owns its keys (`data-owns-input`), e.g. the annotation canvas. */
  inputOwner: "inputOwner",
  /** On such a region's own surface rather than a control inside it. */
  inputOwnerSurface: "inputOwner.surface",
  /** On the timeline scrubber, outside its toolbar. */
  timelineScrubber: "timeline.scrubber",
  /** A button of the timeline toolbar or moment track, or of a dialog, which Space presses. */
  toolbarButton: "toolbarButton",
} as const;

const NATIVE_CONTROL_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="slider"]',
  '[role="scrollbar"]',
  '[role="separator"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="treeitem"]',
].join(", ");

export function isEditable(target: Element): boolean {
  if (target.closest('input, textarea, select, [role="textbox"], .monaco-editor') != undefined) {
    return true;
  }
  const editable = target.closest("[contenteditable]");
  return editable != undefined && editable.getAttribute("contenteditable") !== "false";
}

function targetElement(event: KeyboardEvent): Element | undefined {
  return event.target instanceof Element ? event.target : undefined;
}

/** The value of a DOM context key for a key press, or undefined for keys this module does not own. */
export function domContextKey(key: string, event: KeyboardEvent): boolean | undefined {
  const target = targetElement(event);
  switch (key) {
    case DomContextKey.editableFocus:
      return target != undefined && isEditable(target);
    case DomContextKey.nativeControl:
      return target?.closest(NATIVE_CONTROL_SELECTOR) != undefined;
    case DomContextKey.rangeWidget:
      return (
        target?.closest(
          '[role="slider"], [role="scrollbar"], [role="separator"][tabindex], [role="spinbutton"]',
        ) != undefined
      );
    case DomContextKey.dialog:
      return target?.closest('dialog, [role="dialog"], [role="alertdialog"]') != undefined;
    case DomContextKey.menu:
      return target?.closest('[role="menu"], [role="listbox"]') != undefined;
    case DomContextKey.compositeWidget:
      return (
        target?.closest(
          '[role="menu"], [role="listbox"], [role="tablist"], [role="grid"], [role="dialog"]',
        ) != undefined
      );
    case DomContextKey.defaultPrevented:
      return event.defaultPrevented;
    case DomContextKey.bodyFocus:
      return (
        event.target === globalThis.document.body ||
        event.target === globalThis.document.documentElement
      );
    case DomContextKey.inputOwner:
      return isInputOwnedTarget(event.target);
    case DomContextKey.inputOwnerSurface:
      return isInputOwnerSurfaceTarget(event.target);
    case DomContextKey.timelineScrubber:
      return isTimelineKeyboardEvent(event);
    case DomContextKey.toolbarButton:
      return (
        target?.closest("button") != undefined &&
        target.closest("[data-timeline-toolbar], [data-moment-track-controls], [role=dialog]") !=
          undefined
      );
    default:
      return undefined;
  }
}

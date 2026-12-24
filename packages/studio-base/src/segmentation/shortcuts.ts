// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useCommandShortcut } from "@foxglove/studio-base/keybindings/KeybindingsContext";
import { formatChord } from "@foxglove/studio-base/keybindings/chord";

const DEFAULT_UNDO = formatChord({ key: "z", mod: true });

/**
 * The undo chord as the user has it bound, for hints such as "press ⌘ + Z to undo". The default
 * chord if undo has none (the hint still names the default key the app bar's Undo shows).
 */
export function useUndoShortcutLabel(): string {
  return useCommandShortcut("segmentation.edit.undo")[0] ?? DEFAULT_UNDO;
}

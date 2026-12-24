// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { useTranslation } from "react-i18next";

import { useCommandShortcut } from "@foxglove/studio-base/keybindings/KeybindingsContext";

/** Point to the app bar's Undo button if the user has removed every undo key. */
export function useUndoShortcutLabel(): string {
  const { t } = useTranslation("segmentation");
  return useCommandShortcut("segmentation.edit.undo")[0] ?? t("undoAnnotation");
}

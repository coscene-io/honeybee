// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

/**
 * Whether a key press switches between brush and eraser: numpad 0 or Tab. They are matched by
 * the physical `code`, so NumLock (Numpad 0 reports Insert) and keyboard layouts do not matter.
 * Shift+Tab is not a toggle (it keeps moving focus backwards). Callers only consume the event while
 * brush editing, so Tab keeps its normal focus movement everywhere else.
 */
export function isBrushToggleKey(event: Pick<KeyboardEvent, "code" | "shiftKey">): boolean {
  return (event.code === "Numpad0" || event.code === "Tab") && !event.shiftKey;
}

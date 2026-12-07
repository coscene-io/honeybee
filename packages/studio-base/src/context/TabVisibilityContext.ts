// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { createContext, useContext } from "react";

/**
 * Tracks whether the enclosing Tab panel tab is currently visible (active).
 * Composes across nested Tab panels and stays accurate even when
 * `IS_RENDER_ALL_TABS` keeps inactive tabs mounted via CSS `visibility: hidden`.
 * Defaults to `true` outside of any Tab panel.
 */
export const TabVisibilityContext = createContext<boolean>(true);
TabVisibilityContext.displayName = "TabVisibilityContext";

export function useTabVisible(): boolean {
  return useContext(TabVisibilityContext);
}

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import i18next from "i18next";

import { segmentation as en } from "@foxglove/studio-base/i18n/en/segmentation";
import { segmentation as zh } from "@foxglove/studio-base/i18n/zh/segmentation";

const NAMESPACE = "segmentation";

/**
 * Adds the editor's copy (en, zh) to i18next. It is not in the startup resources (`i18n/en`,
 * `i18n/zh`): the editor is flag-gated, so its strings are downloaded with its code instead of by
 * every user. `createSegmentationHost` calls this before anything of the feature renders; React
 * components do not re-render when a bundle is added, so it must not come later. Modules that
 * translate outside React (errors, camera labels, frame steps) call it too. Japanese falls back to
 * the configured fallback language, as before. Does nothing before i18next is initialized
 * (workers, module load) and when the bundles are already there.
 */
export function registerSegmentationTranslations(): void {
  if (!i18next.isInitialized) {
    return;
  }
  for (const [language, bundle] of [
    ["en", en],
    ["zh", zh],
  ] as const) {
    if (!i18next.hasResourceBundle(language, NAMESPACE)) {
      i18next.addResourceBundle(language, NAMESPACE, bundle);
    }
  }
}

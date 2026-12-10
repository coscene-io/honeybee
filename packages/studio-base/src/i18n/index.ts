// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import i18n from "i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import { initReactI18next } from "react-i18next";

import * as en from "./en";
import type { segmentation } from "./en/segmentation";
import * as ja from "./ja";
import * as zh from "./zh";
import { getAppConfig } from "../util/appConfig";

export const translations: {
  en: typeof en;
  zh: typeof zh;
  ja: typeof ja;
} = {
  en,
  zh,
  ja,
};

export type Language = keyof typeof translations;

/**
 * Namespaces that a flag-gated feature adds when its code loads (`i18n.addResourceBundle`), so they
 * are not in the startup resources above. Listed here only so their keys are type-checked.
 */
export type OnDemandTranslations = {
  segmentation: typeof segmentation;
};

export const defaultNS = "general";

export async function initI18n(options?: { context?: "browser" | "electron-main" }): Promise<void> {
  const { context = "browser" } = options ?? {};
  if (context === "browser") {
    i18n.use(initReactI18next);
    i18n.use(LanguageDetector);
  }

  const appConfig = getAppConfig();

  await i18n.init({
    lng: appConfig.LANGUAGE?.options.length === 1 ? appConfig.LANGUAGE.default : undefined,
    resources: translations,
    detection:
      context === "browser" &&
      appConfig.LANGUAGE?.options.length != undefined &&
      appConfig.LANGUAGE.options.length > 1
        ? { order: ["localStorage"], caches: ["localStorage"] }
        : undefined,
    fallbackLng: appConfig.LANGUAGE?.default,
    // Preserve the pre-v27 behavior for intentionally empty translations.
    returnEmptyString: true,
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Preserve existing language-code handling during the v27 migration.
    cleanCode: false,
    defaultNS,
    interpolation: {
      escapeValue: false, // not needed for react as it escapes by default
    },
  });
}

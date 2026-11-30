// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import i18n from "i18next";

import { translations } from "@foxglove/studio-base/i18n";
import { segmentation as en } from "@foxglove/studio-base/i18n/en/segmentation";
import { segmentation as zh } from "@foxglove/studio-base/i18n/zh/segmentation";

import { registerSegmentationTranslations } from "./translations";

// Nothing in this file creates a host, so i18next holds only what initI18n gave it.
describe("segmentation translations", () => {
  it("are not in the startup resources every user downloads", () => {
    for (const resources of Object.values(translations)) {
      expect(Object.keys(resources)).not.toContain("segmentation");
    }
    expect(i18n.hasResourceBundle("en", "segmentation")).toBe(false);
    expect(i18n.hasResourceBundle("zh", "segmentation")).toBe(false);
  });

  it("are added in English and Chinese on registration, once", async () => {
    registerSegmentationTranslations();
    const added = i18n.getResourceBundle("en", "segmentation") as unknown;
    registerSegmentationTranslations();
    expect(i18n.getResourceBundle("en", "segmentation")).toBe(added);
    expect(i18n.getResourceBundle("en", "segmentation")).toEqual(en);
    expect(i18n.getResourceBundle("zh", "segmentation")).toEqual(zh);

    await i18n.changeLanguage("zh");
    expect(i18n.t("segmentation:editSpatialAnnotation")).toBe("编辑空间标注");
    await i18n.changeLanguage("en");
    expect(i18n.t("segmentation:editSpatialAnnotation")).toBe("Edit spatial annotation");
  });
});

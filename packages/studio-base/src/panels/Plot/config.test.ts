// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  isFloatingLegendDisplay,
  isReferenceLinePlotPathType,
  normalizePlotXAxisVal,
} from "./config";

describe("isFloatingLegendDisplay", () => {
  it.each([
    "floating",
    "floating-top-right",
    "floating-bottom-left",
    "floating-bottom-right",
  ] as const)("returns true for '%s'", (display) => {
    expect(isFloatingLegendDisplay(display)).toBe(true);
  });

  it.each(["left", "top", "none"] as const)("returns false for '%s'", (display) => {
    expect(isFloatingLegendDisplay(display)).toBe(false);
  });
});

describe("normalizePlotXAxisVal", () => {
  it("migrates the deprecated partial timestamp layout value", () => {
    expect(normalizePlotXAxisVal("partialTimestamp")).toBe("timestamp");
  });

  it.each(["timestamp", "index", "custom", "currentCustom"] as const)(
    "keeps the active '%s' value",
    (value) => {
      expect(normalizePlotXAxisVal(value)).toBe(value);
    },
  );
});

describe("isReferenceLinePlotPathType", () => {
  it.each(["0", "1.2", "1e6"])("returns true for '%s'", (value) => {
    expect(
      isReferenceLinePlotPathType({ value, enabled: true, timestampMethod: "receiveTime" }),
    ).toBe(true);
  });

  it.each([
    "",
    "x",
    "x.y",
    ".y",
    '/tf{child_frame_id=="base_link"}',
    '"topic with spaces"."field with spaces"',
  ])("returns false for '%s'", (value) => {
    expect(
      isReferenceLinePlotPathType({ value, enabled: true, timestampMethod: "receiveTime" }),
    ).toBe(false);
  });
});

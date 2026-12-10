// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2018-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import * as formatTime from "./formatTime";

describe("formatTime.format", () => {
  it("formats date and time based on provided timezone", () => {
    expect(formatTime.format({ sec: 1, nsec: 0 }, "Asia/Bangkok")).toBe(
      "1970-01-01 7:00:01.000 AM +07",
    );
    expect(formatTime.format({ sec: 1, nsec: 1 }, "Australia/Currie")).toBe(
      "1970-01-01 11:00:01.000 AM AEDT",
    );
    expect(formatTime.format({ sec: 1000000, nsec: 0 }, "Pacific/Midway")).toBe(
      "1970-01-12 2:46:40.000 AM SST",
    );
    expect(formatTime.format({ sec: 1100000, nsec: 1000000000 }, "America/Los_Angeles")).toBe(
      "1970-01-13 9:33:21.000 AM PST",
    );
  });
});

describe("formatTime.formatDate", () => {
  it("formats date based on provided timezone", () => {
    expect(formatTime.formatDate({ sec: 1, nsec: 0 }, "Asia/Bangkok")).toBe("1970-01-01");
    expect(formatTime.formatDate({ sec: 1, nsec: 1 }, "Australia/Currie")).toBe("1970-01-01");
    expect(formatTime.formatDate({ sec: 1000000, nsec: 0 }, "Pacific/Midway")).toBe("1970-01-12");
    expect(formatTime.formatDate({ sec: 1100000, nsec: 1000000000 }, "America/Los_Angeles")).toBe(
      "1970-01-13",
    );
  });
});

describe("formatTime.formatDuration", () => {
  it("uses milliseconds and pads values with zeros", () => {
    expect(formatTime.formatDuration({ sec: 0, nsec: 0 })).toEqual("00:00:00.000");
    expect(formatTime.formatDuration({ sec: 0, nsec: 999 })).toEqual("00:00:00.000");
    expect(formatTime.formatDuration({ sec: 0, nsec: 1000 })).toEqual("00:00:00.000");
    expect(formatTime.formatDuration({ sec: 0, nsec: 499999 })).toEqual("00:00:00.000");
    expect(formatTime.formatDuration({ sec: 0, nsec: 500000 })).toEqual("00:00:00.001");
    expect(formatTime.formatDuration({ sec: 0, nsec: 999e3 })).toEqual("00:00:00.001");
    expect(formatTime.formatDuration({ sec: 0, nsec: 999e6 })).toEqual("00:00:00.999");
    expect(formatTime.formatDuration({ sec: 1, nsec: 999e6 })).toEqual("00:00:01.999");
    expect(formatTime.formatDuration({ sec: 1, nsec: 999999e3 })).toEqual("00:00:02.000");
    expect(formatTime.formatDuration({ sec: 1, nsec: 999999999 })).toEqual("00:00:02.000");
    expect(formatTime.formatDuration({ sec: 3 * 60 * 60 + 2 * 60 + 1, nsec: 999e6 })).toEqual(
      "03:02:01.999",
    );
    expect(formatTime.formatDuration({ sec: 3 * 60 * 60 + 59 * 60 + 59, nsec: 99e6 })).toEqual(
      "03:59:59.099",
    );
    expect(formatTime.formatDuration({ sec: -1, nsec: 0 })).toEqual("-00:00:01.000");
    expect(formatTime.formatDuration({ sec: 0, nsec: -1000000 })).toEqual("-00:00:00.001");
  });
});

describe("formatTime.formatTime", () => {
  it("formats time based on provided timezone", () => {
    expect(formatTime.formatTime({ sec: 1, nsec: 0 }, "America/Phoenix")).toBe(
      "5:00:01.000 PM MST",
    );
    expect(formatTime.formatTime({ sec: 1, nsec: 1 }, "America/Detroit")).toBe(
      "7:00:01.000 PM EST",
    );
    expect(formatTime.formatTime({ sec: 1, nsec: 999999999 }, "America/Phoenix")).toBe(
      "5:00:01.999 PM MST",
    );
    expect(formatTime.formatTime({ sec: 1, nsec: 1000000000 }, "America/Los_Angeles")).toBe(
      "4:00:02.000 PM PST",
    );
  });
});

describe("formatTime.parseTimeStr", () => {
  it("returns undefined if the input string is formatted incorrectly", () => {
    expect(formatTime.parseTimeStr("")).toEqual(undefined);
    expect(formatTime.parseTimeStr("018-07")).toEqual(undefined);
    expect(formatTime.parseTimeStr("0")).toEqual(undefined);
  });

  it("returns the correct time with no time zone specified", () => {
    const originalTime = { sec: 1532382320, nsec: 317124567 };
    const timeStr = `${formatTime.formatDate(originalTime)} ${formatTime.formatTime(originalTime)}`;
    expect(formatTime.parseTimeStr(timeStr)).toEqual({
      nsec: 317000000, // time string loses precision
      sec: 1532382320,
    });
  });

  it("returns the correct time with time zone specified", () => {
    const timeStr = "2018-07-23 2:45:20.317 PM PDT";

    {
      const time = formatTime.parseTimeStr(timeStr, "America/Los_Angeles");
      expect(time).toEqual({ sec: 1532382320, nsec: 317000000 });
    }

    {
      const time = formatTime.parseTimeStr(timeStr, "America/Detroit");
      // 3 hours ahead results in seconds value 10800 less than America/Los_Angeles seconds value
      expect(time).toEqual({ sec: 1532371520, nsec: 317000000 });
    }
  });
});

describe("formatTime.getValidatedTimeAndMethodFromString", () => {
  const commonArgs = { timezone: "America/Los_Angeles" };
  it("takes a string and gets a validated ROS or TOD time", () => {
    expect(formatTime.getValidatedTimeAndMethodFromString({ ...commonArgs, text: "" })).toEqual(
      undefined,
    );
    expect(formatTime.getValidatedTimeAndMethodFromString({ ...commonArgs, text: "abc" })).toEqual(
      undefined,
    );
    expect(
      formatTime.getValidatedTimeAndMethodFromString({ ...commonArgs, text: "123abc" }),
    ).toEqual(undefined);
    expect(
      formatTime.getValidatedTimeAndMethodFromString({
        ...commonArgs,
        text: "1:30:10.000 PM PST",
      }),
    ).toEqual(undefined);
    expect(
      formatTime.getValidatedTimeAndMethodFromString({
        ...commonArgs,
        text: "1598635994.000000000",
      }),
    ).toEqual({
      time: { nsec: 0, sec: 1598635994 },
      method: "SEC",
    });
    expect(
      formatTime.getValidatedTimeAndMethodFromString({
        ...commonArgs,
        text: "2020-01-01 1:30:10.000 PM PST",
      }),
    ).toEqual({
      time: { nsec: 0, sec: 1577914210 },
      method: "TOD",
    });
  });
});

it("parses relative playback input in the selected mode without interpreting it as Unix seconds", () => {
  expect(
    formatTime.getValidatedTimeAndMethodFromString({
      text: "14.605",
      timeFormat: "REL",
      playbackOrigin: { sec: 1700000000, nsec: 500000000 },
    }),
  ).toEqual({ time: { sec: 1700000015, nsec: 105000000 }, method: "REL" });
  expect(
    formatTime.getValidatedTimeAndMethodFromString({ text: "14.605", timeFormat: "REL" }),
  ).toBeUndefined();
});

describe("formatTime.formatSourceTime", () => {
  it.each([
    { sec: 0, nsec: 0 },
    { sec: 100, nsec: 123456789 },
  ])("preserves simulation/source-relative time %o without a calendar date", (stamp) => {
    expect(formatTime.formatSourceTime(stamp, "UTC")).toBe(
      `${stamp.sec}.${String(stamp.nsec).padStart(9, "0")}`,
    );
  });
  it("keeps calendar formatting for epoch-based timestamps", () => {
    const stamp = { sec: 1700000000, nsec: 123000000 };
    expect(formatTime.formatSourceTime(stamp, "UTC")).toBe(formatTime.format(stamp, "UTC"));
  });
});

describe("formatTime integer-second cache", () => {
  it("formats sub-second timestamps consistently within a cached second and across rollovers", () => {
    expect(formatTime.format({ sec: 1700000000, nsec: 0 }, "UTC")).toBe(
      "2023-11-14 10:13:20.000 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 5_000_000 }, "UTC")).toBe(
      "2023-11-14 10:13:20.005 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 99_000_000 }, "UTC")).toBe(
      "2023-11-14 10:13:20.099 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 99_999_999 }, "UTC")).toBe(
      "2023-11-14 10:13:20.100 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 999_000_000 }, "UTC")).toBe(
      "2023-11-14 10:13:20.999 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 1_234_567_890 }, "UTC")).toBe(
      "2023-11-14 10:13:21.234 PM UTC",
    );
    expect(formatTime.format({ sec: 1700000000, nsec: 5_000_000 }, "America/Los_Angeles")).toBe(
      "2023-11-14 2:13:20.005 PM PST",
    );
    expect(formatTime.formatTime({ sec: 1700000000, nsec: 42_000_000 }, "Asia/Shanghai")).toBe(
      "6:13:20.042 AM CST",
    );
  });

  it("remains accurate across cache eviction beyond 64 distinct seconds", () => {
    const baseSec = 1700000100;
    for (let i = 0; i < 80; i++) {
      const stamp = { sec: baseSec + i, nsec: (i % 10) * 100_000_000 };
      const expected = `${formatTime.formatDate(stamp, "UTC")} ${formatTime.formatTime(stamp, "UTC")}`;
      expect(formatTime.format(stamp, "UTC")).toBe(expected);
    }
    expect(formatTime.format({ sec: baseSec, nsec: 123_000_000 }, "UTC")).toBe(
      "2023-11-14 10:15:00.123 PM UTC",
    );
  });

  it("preserves negative timestamp error guards", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(formatTime.formatDate({ sec: -1, nsec: 0 }, "UTC")).toBe("(invalid negative time)");
      expect(formatTime.formatTime({ sec: 0, nsec: -1 }, "UTC")).toBe("(invalid negative time)");
      expect(formatTime.format({ sec: -1, nsec: 0 }, "UTC")).toBe(
        "(invalid negative time) (invalid negative time)",
      );
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

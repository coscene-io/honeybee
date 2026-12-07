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

import momentDurationFormatSetup from "moment-duration-format";
import moment from "moment-timezone";

// Educate the unused-dependency checker that we implicitly use moment via moment-timezone
// foxglove-depcheck-used: moment

import { Time, toDate, fromDate } from "@foxglove/rostime";
import { TimeDisplayMethod } from "@foxglove/studio-base/types/panels";

import parseFuzzyRosTime from "./parseFuzzyRosTime";
import { parseRelativeTime } from "./relativeTime";
import { formatTimeRaw, isAbsoluteTime } from "./time";

// All time functions that require `moment` should live in this file.

momentDurationFormatSetup(moment);

type SecondFormatCacheEntry = {
  date: string;
  timePrefix: string;
  timeSuffix: string;
};

const MAX_SECOND_FORMAT_CACHE_ENTRIES = 64;
const MAX_ECMASCRIPT_TIME_MS = 8.64e15;
const secondFormatCache = new Map<string, SecondFormatCacheEntry>();

function getNormalizedMillis(stamp: Time): number | undefined {
  const millis = Math.trunc(stamp.sec * 1000 + stamp.nsec / 1e6);
  if (!Number.isFinite(millis) || Math.abs(millis) > MAX_ECMASCRIPT_TIME_MS) {
    return undefined;
  }
  return millis;
}

function getCachedSecondFormat(wholeSec: number, timezone?: string): SecondFormatCacheEntry {
  const resolvedTimezone = timezone ?? moment.tz.guess();
  const key = `${wholeSec}|${resolvedTimezone}|${moment.locale()}`;
  const cached = secondFormatCache.get(key);
  if (cached != undefined) {
    return cached;
  }

  const m = moment.tz(wholeSec * 1000, resolvedTimezone);
  const entry: SecondFormatCacheEntry = {
    date: m.format("YYYY-MM-DD"),
    timePrefix: m.format("h:mm:ss."),
    timeSuffix: m.format(" A z"),
  };
  if (secondFormatCache.size >= MAX_SECOND_FORMAT_CACHE_ENTRIES) {
    const oldestKey = secondFormatCache.keys().next().value;
    if (oldestKey != undefined) {
      secondFormatCache.delete(oldestKey);
    }
  }
  secondFormatCache.set(key, entry);
  return entry;
}

export function format(stamp: Time, timezone?: string): string {
  if (stamp.sec < 0 || stamp.nsec < 0) {
    return `${formatDate(stamp, timezone)} ${formatTime(stamp, timezone)}`;
  }
  const totalMillis = getNormalizedMillis(stamp);
  if (totalMillis == undefined) {
    return `${formatDate(stamp, timezone)} ${formatTime(stamp, timezone)}`;
  }
  const wholeSec = Math.floor(totalMillis / 1000);
  const ms = totalMillis - wholeSec * 1000;
  const entry = getCachedSecondFormat(wholeSec, timezone);
  return `${entry.date} ${entry.timePrefix}${String(ms).padStart(3, "0")}${entry.timeSuffix}`;
}

/** Preserve simulation/source-relative timestamps instead of inventing a calendar date. */
export function formatSourceTime(stamp: Time, timezone?: string): string {
  return isAbsoluteTime(stamp) ? format(stamp, timezone) : formatTimeRaw(stamp);
}

export function formatDate(stamp: Time, timezone?: string): string {
  if (stamp.sec < 0 || stamp.nsec < 0) {
    console.error("Times are not allowed to be negative");
    return "(invalid negative time)";
  }
  const totalMillis = getNormalizedMillis(stamp);
  if (totalMillis == undefined) {
    return moment.tz(toDate(stamp), timezone ?? moment.tz.guess()).format("YYYY-MM-DD");
  }
  return getCachedSecondFormat(Math.floor(totalMillis / 1000), timezone).date;
}

export function formatTime(stamp: Time, timezone?: string): string {
  if (stamp.sec < 0 || stamp.nsec < 0) {
    console.error("Times are not allowed to be negative");
    return "(invalid negative time)";
  }
  const totalMillis = getNormalizedMillis(stamp);
  if (totalMillis == undefined) {
    return moment.tz(toDate(stamp), timezone ?? moment.tz.guess()).format("h:mm:ss.SSS A z");
  }
  const wholeSec = Math.floor(totalMillis / 1000);
  const ms = totalMillis - wholeSec * 1000;
  const entry = getCachedSecondFormat(wholeSec, timezone);
  return `${entry.timePrefix}${String(ms).padStart(3, "0")}${entry.timeSuffix}`;
}

export function formatDuration(stamp: Time): string {
  return moment
    .duration(Math.round(stamp.sec * 1000 + stamp.nsec / 1e6))
    .format("hh:mm:ss.SSS", { trim: false });
}

export function parseTimeStr(str: string, timezone?: string): Time | undefined {
  const newMomentTimeObj =
    timezone != undefined
      ? moment.tz(str, "YYYY-MM-DD h:mm:ss.SSS A z", timezone)
      : moment(str, "YYYY-MM-DD h:mm:ss.SSS A z");
  const date = newMomentTimeObj.toDate();
  const result = newMomentTimeObj.isValid() ? fromDate(date) : undefined;

  if (!result || result.sec <= 0 || result.nsec < 0) {
    return undefined;
  }
  return result;
}

const todDateTimeRegex = /^\d+-\d+-\d+\s+\d+:\d+:\d+.\d+\s[PpAa][Mm]\s[A-Za-z$]+/;
export const getValidatedTimeAndMethodFromString = ({
  text,
  timezone,
  timeFormat,
  playbackOrigin,
}: {
  text?: string;
  timezone?: string;
  timeFormat?: TimeDisplayMethod;
  playbackOrigin?: Time;
}): { time?: Time | "unrepresentable"; method: TimeDisplayMethod } | undefined => {
  if (text == undefined || text === "") {
    return;
  }
  if (timeFormat === "REL") {
    const time = parseRelativeTime(text, playbackOrigin);
    return time == undefined ? undefined : { time, method: "REL" };
  }
  const isInvalidRawTime = isNaN(+text);
  const isInvalidTodTime = !(todDateTimeRegex.test(text) && parseTimeStr(text, timezone));

  if (isInvalidRawTime && isInvalidTodTime) {
    return;
  }

  return {
    time: !isInvalidRawTime ? parseFuzzyRosTime(text) : parseTimeStr(text, timezone),
    method: isInvalidRawTime ? "TOD" : "SEC",
  };
};

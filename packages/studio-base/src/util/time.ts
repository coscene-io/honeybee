// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { DurationSchema } from "@bufbuild/protobuf/wkt";
import type { Duration } from "@bufbuild/protobuf/wkt";

import log from "@foxglove/log";
import type { Time } from "@foxglove/rostime";
import type { MessageEvent } from "@foxglove/studio-base/players/types";
import type { MarkerArray, StampedMessage } from "@foxglove/studio-base/types/Messages";

export type TimestampMethod = "receiveTime" | "headerStamp";

export function hasIntegerTime(time?: Partial<Time>): time is Time {
  return Number.isSafeInteger(time?.sec) && Number.isSafeInteger(time?.nsec);
}

export function formatTimeRaw(stamp: Time): string {
  if (stamp.sec < 0 || stamp.nsec < 0) {
    log.error("Times are not allowed to be negative");
    return "(invalid negative time)";
  }
  return `${stamp.sec}.${stamp.nsec.toFixed().padStart(9, "0")}`;
}

const DURATION_20_YEARS_SEC = 20 * 365 * 24 * 60 * 60;

// Values "too small" to be absolute epoch-based times are probably relative durations.
export function isAbsoluteTime(time: Time): boolean {
  return time.sec > DURATION_20_YEARS_SEC;
}

export function formatFrame({ sec, nsec }: Time): string {
  return `${sec}.${String.prototype.padStart.call(nsec, 9, "0")}`;
}

export function getTimestampForMessageEvent(
  messageEvent: MessageEvent,
  timestampMethod?: TimestampMethod,
): Time | undefined {
  return timestampMethod === "headerStamp"
    ? getTimestampForMessage(messageEvent.message)
    : messageEvent.receiveTime;
}

export function getTimestampForMessage(message: unknown): Time | undefined {
  if ((message as Partial<StampedMessage>).header != undefined) {
    // This message has a "header" field
    const stamp = (message as Partial<StampedMessage>).header?.stamp;
    if (stamp != undefined && typeof stamp === "object" && "sec" in stamp && "nsec" in stamp) {
      return stamp;
    }
  } else if ((message as Partial<MarkerArray>).markers?.[0]?.header != undefined) {
    // This is a marker array message with a "markers" array and at least one entry
    const stamp = (message as MarkerArray).markers[0]?.header.stamp;
    if (stamp != undefined && typeof stamp === "object" && "sec" in stamp && "nsec" in stamp) {
      return stamp;
    }
  }

  return undefined;
}

export const timestampToTime = (timestamp: number): Time => {
  const sec = Math.floor(timestamp / 1000);
  const nsec = (timestamp % 1000) * 1000000;
  return { sec, nsec };
};

export const formateTimeToReadableFormat = (time: Time): string => {
  const h = Math.floor(time.sec / 3600);
  const m = Math.floor((time.sec % 3600) / 60);
  const s = Math.floor(time.sec % 60);

  return `${h < 10 ? 0 : ""}${h}:${m < 10 ? 0 : ""}${m}:${s < 10 ? 0 : ""}${s}.${
    Math.floor(time.nsec / 1e7) < 10 ? 0 : ""
  }${Math.floor(time.nsec / 1e7)}`;
};

type DurationLike = Pick<Readonly<Duration>, "seconds" | "nanos">;

export const durationToSeconds = (duration?: DurationLike): number => {
  if (!duration) {
    return 0;
  }

  return Number(duration.seconds) + duration.nanos / 1e9;
};

export const durationToNanoSeconds = (duration?: DurationLike): bigint => {
  if (!duration) {
    return BigInt(0);
  }

  return duration.seconds * 1_000_000_000n + BigInt(duration.nanos);
};

export const secondsToDuration = (seconds: number): Duration => {
  const nonNegativeSeconds = Math.max(seconds, 0);
  let sec = Math.floor(nonNegativeSeconds);
  let nsec = Math.round((nonNegativeSeconds - sec) * 1e9);

  if (nsec >= 1e9) {
    sec += Math.floor(nsec / 1e9);
    nsec %= 1e9;
  }

  const duration = create(DurationSchema, {
    seconds: BigInt(sec),
    nanos: nsec,
  });

  return duration;
};

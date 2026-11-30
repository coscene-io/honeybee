// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  isDefaultVideoProfile,
  profileHeight,
  profileToOption,
  RAW_PROFILE,
  saveShardProfilePreference,
} from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import type {
  ManifestProfile,
  ShardProfileOption,
} from "@foxglove/studio-base/players/IterablePlayer/coScene-shard-manifest/profilePreference";
import {
  MANIFEST_URL_PARAM,
  SHARD_MODE_MANIFEST,
  SHARD_MODE_PARAM,
} from "@foxglove/studio-base/util/shardManifestUrlParams";

import { reloadWithSearch } from "./reloadWithSearch";

/**
 * Annotation is fixed to one transcode quality. Every transcode profile of a camera is the same
 * topic (`…/h264`) at another size, and a mask is bound to the size it was drawn at, so masks
 * drawn at 720p cannot be read at 480p. The raw image is another topic: it keeps its own
 * annotations and is never switched.
 */
export const SEGMENTATION_PROFILE_HEIGHT = 720;

export type SegmentationProfileDecision =
  | { type: "keep" }
  | {
      type: "switch";
      option: ShardProfileOption;
      height: number;
      /** False when the record has no 720p profile and this is the closest one. */
      exact: boolean;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != undefined && !Array.isArray(value);
}

/**
 * A manifest profile, or undefined for an entry without a string id. Fields of an unexpected type
 * are left out rather than failing the profile, as lenient as the player's own manifest parser
 * (`params: null` is a profile without parameters).
 */
function manifestProfile(value: unknown): ManifestProfile | undefined {
  if (!isRecord(value) || typeof value.id !== "string") {
    return undefined;
  }
  const profile: ManifestProfile = { id: value.id };
  if (typeof value.modality === "string") {
    profile.modality = value.modality;
  }
  if (typeof value.label === "string") {
    profile.label = value.label;
  }
  if (isRecord(value.params)) {
    const { h, height, fps, codec } = value.params;
    profile.params = {};
    if (typeof h === "number") {
      profile.params.h = h;
    }
    if (typeof height === "number") {
      profile.params.height = height;
    }
    if (typeof fps === "number") {
      profile.params.fps = fps;
    }
    if (typeof codec === "string") {
      profile.params.codec = codec;
    }
  }
  return profile;
}

/**
 * The profiles a shard manifest offers; undefined when it cannot be read. A malformed entry is
 * skipped and never hides the others.
 */
export async function loadManifestProfiles(
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<ManifestProfile[] | undefined> {
  try {
    const response = await (signal ? fetch(manifestUrl, { signal }) : fetch(manifestUrl));
    if (!response.ok) {
      return undefined;
    }
    const manifest: unknown = await response.json();
    if (!isRecord(manifest)) {
      return undefined;
    }
    if (manifest.profiles == undefined) {
      return [];
    }
    return Array.isArray(manifest.profiles)
      ? manifest.profiles.flatMap((entry: unknown) => manifestProfile(entry) ?? [])
      : undefined;
  } catch {
    return undefined;
  }
}

/** The page query that selects a profile: the default profile has no `ds.profile`. */
export function profileSearchParams(
  search: string,
  profile: string,
  defaultProfile: string,
): URLSearchParams {
  const next = new URLSearchParams(search);
  if (profile !== "" && profile !== defaultProfile) {
    next.set("ds.profile", profile);
  } else {
    next.delete("ds.profile");
  }
  return next;
}

function isVideoProfile(profile: ManifestProfile): boolean {
  return (
    profile.id !== "" &&
    profile.id !== "full" &&
    profile.id !== RAW_PROFILE &&
    isDefaultVideoProfile(profile) &&
    profileHeight(profile) > 0
  );
}

/**
 * Which profile annotation needs, given the profiles the manifest offers and the one in use
 * (`ds.profile`, empty for the default, which is the lowest quality).
 *
 * - Raw stays raw. A source without a shard manifest or without video profiles is left alone.
 * - Otherwise the 720p profile; a record without one uses the closest (the higher on a tie), so
 *   everyone annotating that record agrees on the size.
 */
export function decideSegmentationProfile(input: {
  shardMode: string | undefined;
  profiles: readonly ManifestProfile[];
  currentProfile: string;
}): SegmentationProfileDecision {
  const { shardMode, profiles, currentProfile } = input;
  if (shardMode !== SHARD_MODE_MANIFEST || currentProfile === RAW_PROFILE) {
    return { type: "keep" };
  }
  const videos = profiles
    .filter(isVideoProfile)
    .sort((a, b) => profileHeight(a) - profileHeight(b));
  const lowest = videos[0];
  if (!lowest) {
    return { type: "keep" };
  }
  const inUse = videos.find((profile) => profile.id === currentProfile) ?? lowest;
  const target = videos.reduce((best, profile) => {
    const distance = Math.abs(profileHeight(profile) - SEGMENTATION_PROFILE_HEIGHT);
    const bestDistance = Math.abs(profileHeight(best) - SEGMENTATION_PROFILE_HEIGHT);
    return distance < bestDistance ||
      (distance === bestDistance && profileHeight(profile) > profileHeight(best))
      ? profile
      : best;
  });
  if (target.id === inUse.id) {
    return { type: "keep" };
  }
  return {
    type: "switch",
    option: profileToOption(target),
    height: profileHeight(target),
    exact: profileHeight(target) === SEGMENTATION_PROFILE_HEIGHT,
  };
}

const NOTICE_KEY = "studio.segmentation.profileSwitchNotice";

export type ProfileSwitchNotice = { height: number; exact: boolean };

/** Remembers, across the reload a profile change needs, to tell the user about it. */
export function rememberProfileSwitch(notice: ProfileSwitchNotice): void {
  try {
    globalThis.sessionStorage.setItem(NOTICE_KEY, JSON.stringify(notice)!);
  } catch {
    // The switch still happens; only the explanation is lost.
  }
}

/** The pending notice, once: reading clears it. */
export function takeProfileSwitchNotice(): ProfileSwitchNotice | undefined {
  try {
    const stored = globalThis.sessionStorage.getItem(NOTICE_KEY);
    if (stored == undefined) {
      return undefined;
    }
    globalThis.sessionStorage.removeItem(NOTICE_KEY);
    const parsed = JSON.parse(stored) as Partial<ProfileSwitchNotice>;
    return typeof parsed.height === "number" && typeof parsed.exact === "boolean"
      ? { height: parsed.height, exact: parsed.exact }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a session start has to look at the profile first (a shard manifest source). */
export function needsSegmentationProfileCheck(
  urlState: { parameters?: Record<string, string | undefined> } | undefined,
): boolean {
  const parameters = urlState?.parameters;
  return parameters?.[SHARD_MODE_PARAM] === SHARD_MODE_MANIFEST && !!parameters[MANIFEST_URL_PARAM];
}

/**
 * Called before a session starts. Switches the page to the annotation profile when the source is
 * on another one: returns "reloading" (the page is going away, do not enter) or "ready".
 * Anything unexpected (no manifest, a read failure) lets annotation go on as it is.
 */
export async function ensureSegmentationProfile(
  urlState: { parameters?: Record<string, string | undefined> } | undefined,
  check?: { signal: AbortSignal; isCurrent: () => boolean },
): Promise<"ready" | "reloading" | "cancelled"> {
  const parameters = urlState?.parameters;
  const manifestUrl = parameters?.[MANIFEST_URL_PARAM];
  if (parameters?.[SHARD_MODE_PARAM] !== SHARD_MODE_MANIFEST || !manifestUrl) {
    return "ready";
  }
  const profiles = await loadManifestProfiles(manifestUrl, check?.signal);
  if (check && (check.signal.aborted || !check.isCurrent())) {
    return "cancelled";
  }
  if (!profiles) {
    return "ready";
  }
  const decision = decideSegmentationProfile({
    shardMode: parameters[SHARD_MODE_PARAM],
    profiles,
    currentProfile: parameters.profile ?? "",
  });
  if (decision.type === "keep") {
    return "ready";
  }
  saveShardProfilePreference(decision.option);
  rememberProfileSwitch({ height: decision.height, exact: decision.exact });
  const lowest = profiles
    .filter(isVideoProfile)
    .sort((a, b) => profileHeight(a) - profileHeight(b))[0];
  reloadWithSearch(
    profileSearchParams(window.location.search, decision.option.value, lowest?.id ?? ""),
  );
  return "reloading";
}

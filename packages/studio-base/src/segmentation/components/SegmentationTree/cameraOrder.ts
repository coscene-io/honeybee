// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { MosaicNode, getLeaves } from "react-mosaic-component";

import type { SavedProps } from "@foxglove/studio-base/types/panels";
import { isTabPanel } from "@foxglove/studio-base/util/layout";

import type { SegmentationFrame, SegmentationVideo } from "../../types";

/**
 * Panel ids in the order the layout shows them: the mosaic's leaves first to last (left to right,
 * top to bottom), with each Tab panel's tabs expanded in place.
 */
export function panelIdsInLayoutOrder(
  layout: MosaicNode<string> | undefined,
  configById: SavedProps | undefined,
): string[] {
  const result: string[] = [];
  const visit = (node: MosaicNode<string> | undefined, depth: number) => {
    if (node == undefined || depth > 8) {
      return;
    }
    for (const panelId of getLeaves(node)) {
      result.push(panelId);
      if (!isTabPanel(panelId)) {
        continue;
      }
      const tabs = (
        configById?.[panelId] as { tabs?: { layout?: MosaicNode<string> }[] } | undefined
      )?.tabs;
      for (const tab of tabs ?? []) {
        visit(tab.layout, depth + 1);
      }
    }
  };
  visit(layout, 0);
  return result;
}

/** The image topic a panel's saved config names, if any. */
function configuredTopic(config: unknown): string | undefined {
  const topic = (config as { imageMode?: { imageTopic?: unknown } } | undefined)?.imageMode
    ?.imageTopic;
  return typeof topic === "string" && topic !== "" ? topic : undefined;
}

/**
 * Camera (video) ids in the order the tree lists them: cameras shown in an Image panel follow the
 * panels' order in the layout; the others come after, by topic name. A panel's camera is the topic
 * its config names, else the camera of the frame it shows. Stable across frames and reloads.
 */
export function cameraOrderOf(input: {
  videos: readonly Pick<SegmentationVideo, "id" | "topic" | "name">[];
  panelOrder: readonly string[];
  configById: SavedProps | undefined;
  /** Panel id → the frame it shows (session surfaces or preview frames). */
  panelFrames: Readonly<Record<string, string | undefined>>;
  frameById: ReadonlyMap<string, Pick<SegmentationFrame, "videoId">> | undefined;
}): string[] {
  const { videos, panelOrder, configById, panelFrames, frameById } = input;
  const topicOf = (video: Pick<SegmentationVideo, "topic" | "name">) => video.topic ?? video.name;
  const videoByTopic = new Map(videos.map((video) => [topicOf(video), video.id]));
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const panelId of panelOrder) {
    const topic = configuredTopic(configById?.[panelId]);
    const frameId = panelFrames[panelId];
    const videoId =
      (topic != undefined ? videoByTopic.get(topic) : undefined) ??
      (frameId != undefined ? frameById?.get(frameId)?.videoId : undefined);
    if (videoId != undefined && !seen.has(videoId)) {
      seen.add(videoId);
      ordered.push(videoId);
    }
  }
  const rest = videos
    .filter((video) => !seen.has(video.id))
    .sort((a, b) => {
      const byTopic = topicOf(a).localeCompare(topicOf(b));
      return byTopic !== 0 ? byTopic : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  return [...ordered, ...rest.map((video) => video.id)];
}

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { cameraOrderOf, panelIdsInLayoutOrder } from "./cameraOrder";

const video = (id: string, topic: string) => ({ id, topic, name: id });

describe("panelIdsInLayoutOrder", () => {
  it("lists the mosaic's panels first to last and expands Tab panels in place", () => {
    const layout = {
      direction: "row" as const,
      first: "Image!head",
      second: {
        direction: "column" as const,
        first: "Tab!t",
        second: "3D!scene",
      },
    };
    const configById = {
      "Tab!t": {
        activeTabIdx: 0,
        tabs: [
          { title: "a", layout: "Image!wrist" },
          { title: "b", layout: { direction: "row" as const, first: "Image!x", second: "Plot!p" } },
        ],
      },
    };
    expect(panelIdsInLayoutOrder(layout, configById)).toEqual([
      "Image!head",
      "Tab!t",
      "Image!wrist",
      "Image!x",
      "Plot!p",
      "3D!scene",
    ]);
    expect(panelIdsInLayoutOrder(undefined, undefined)).toEqual([]);
  });
});

describe("cameraOrderOf", () => {
  // Registered in whatever order the panels happened to initialize.
  const videos = [
    video("v-wrist", "/cam_wrist_left"),
    video("v-zed", "/zed"),
    video("v-head", "/cam_head"),
    video("v-aux", "/aux"),
  ];
  const frameById = new Map([
    ["h1", { videoId: "v-head" }],
    ["w1", { videoId: "v-wrist" }],
  ]);

  it("follows the layout's Image panels, then the other cameras by topic name", () => {
    const order = cameraOrderOf({
      videos,
      panelOrder: ["Image!a", "3D!scene", "Image!b"],
      configById: {
        "Image!a": { imageMode: { imageTopic: "/cam_head" } },
        "Image!b": { imageMode: { imageTopic: "/cam_wrist_left" } },
      },
      panelFrames: {},
      frameById,
    });
    expect(order).toEqual(["v-head", "v-wrist", "v-aux", "v-zed"]);
  });

  it("does not depend on registration order or on which panel published its frame last", () => {
    const input = {
      panelOrder: ["Image!a", "Image!b"],
      configById: {},
      frameById,
    };
    const first = cameraOrderOf({
      ...input,
      videos,
      panelFrames: { "Image!a": "h1", "Image!b": "w1" },
    });
    const second = cameraOrderOf({
      ...input,
      videos: [...videos].reverse(),
      panelFrames: { "Image!b": "w1", "Image!a": "h1" },
    });
    // Without a configured topic, a panel's camera is the one of the frame it shows.
    expect(first).toEqual(["v-head", "v-wrist", "v-aux", "v-zed"]);
    expect(second).toEqual(first);
  });

  it("lists a camera shown by two panels once, at its first panel", () => {
    const order = cameraOrderOf({
      videos,
      panelOrder: ["Image!a", "Image!b", "Image!c"],
      configById: {
        "Image!a": { imageMode: { imageTopic: "/cam_wrist_left" } },
        "Image!b": { imageMode: { imageTopic: "/cam_head" } },
        "Image!c": { imageMode: { imageTopic: "/cam_wrist_left" } },
      },
      panelFrames: {},
      frameById,
    });
    expect(order.slice(0, 2)).toEqual(["v-wrist", "v-head"]);
    expect(order).toHaveLength(videos.length);
  });
});

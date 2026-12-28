/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, render, screen } from "@testing-library/react";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import { CoreDataContext } from "@foxglove/studio-base/context/CoreDataContext";
import { SEGMENTATION_FEATURE_FLAG } from "@foxglove/studio-base/segmentation/featureFlag";
import { createSegmentationHost } from "@foxglove/studio-base/segmentation/segmentationHost";
import { SegmentationHostContext } from "@foxglove/studio-base/segmentation/segmentationHostContext";
import { createCoreDataSourceStore } from "@foxglove/studio-base/segmentation/testing/coreDataSource";
import {
  SyncPresentationContext,
  type SyncPresentationCoordinator,
} from "@foxglove/studio-base/services/videoSync";

import { ImagePanel, shouldUseThreeDeeRenderer } from "./index";

jest.mock("./ThreeDeeRender", () => ({ ThreeDeeRender: () => ReactNull }));
jest.mock("./SceneExtensionConfig", () => ({}));
jest.mock("@foxglove/studio-base/components/PanelExtensionAdapter/mountPanel", () => ({
  mountPanel: jest.fn(),
}));
const mockAdapterProps = jest.fn();
const mockFastImagePanelProps = jest.fn();

jest.mock("./FastImagePanel", () => ({
  FastImagePanel: (props: Record<string, unknown>) => {
    mockFastImagePanelProps(props);
    return <div data-testid="image-renderer" />;
  },
}));

jest.mock("@foxglove/studio-base/components/Panel", () => ({
  __esModule: true,
  default: (component: unknown) => component,
}));
jest.mock("@foxglove/studio-base/components/PanelContext", () => ({
  usePanelContext: () => ({ id: "Image!1", enterFullscreen: jest.fn() }),
}));
jest.mock("@foxglove/studio-base/components/PanelExtensionAdapter", () => ({
  PanelExtensionAdapter: (props: Record<string, unknown>) => {
    mockAdapterProps(props);
    return <div data-testid="three-dee-image-renderer" />;
  },
}));
jest.mock("@foxglove/studio-base/hooks/useTopicPublishFrequences", () => ({
  useTopicPublishFrequencies: () => ({}),
}));
jest.mock("@foxglove/studio-base/context/AppContext", () => ({
  INJECTED_FEATURE_KEYS: {},
  useAppContext: () => ({}),
}));
jest.mock("@foxglove/studio-base/components/ForwardAnalyticsContextProvider", () => ({
  useForwardAnalytics: () => ({}),
}));
jest.mock("@foxglove/studio-base/segmentation/components/SegmentationImageEntry", () => ({
  SegmentationImageEntry: () => <div data-testid="segmentation-entry" />,
}));
jest.mock("@foxglove/studio-base/segmentation/components/SegmentationPanelOverlay", () => ({
  SegmentationPanelOverlay: () => <div data-testid="segmentation-panel-overlay" />,
}));
jest.mock("@foxglove/studio-base/segmentation/components/SegmentationPropagateButton", () => ({
  SegmentationPropagateButton: () => <div data-testid="segmentation-propagate" />,
}));

const appConfig = {
  get: jest.fn<boolean | undefined, [string]>(),
  set: jest.fn(),
  addChangeListener: jest.fn(),
  removeChangeListener: jest.fn(),
};

const Image = ImagePanel as unknown as (props: {
  config: Record<string, unknown>;
  saveConfig: () => void;
}) => React.JSX.Element;

// The real rollout gate (no featureFlag mock): flag from cos-config, record from Core Data.
function renderOnSource(
  source?: Parameters<typeof createCoreDataSourceStore>[0],
  hostStatus: "available" | "loading" = "available",
  config: Record<string, unknown> = { imageMode: { imageTopic: "/camera" } },
  syncCoordinator?: SyncPresentationCoordinator,
): { host: ReturnType<typeof createSegmentationHost> | undefined } {
  // The workspace extension supplies the host once the flag is on; here the test does.
  const host =
    hostStatus === "available" && window.cosConfig ? createSegmentationHost() : undefined;
  const core = createCoreDataSourceStore(source);
  render(
    <AppConfigurationContext.Provider value={appConfig}>
      <CoreDataContext.Provider value={core}>
        <SegmentationHostContext.Provider value={host}>
          <SyncPresentationContext.Provider value={syncCoordinator}>
            <Image config={config} saveConfig={jest.fn()} />
          </SyncPresentationContext.Provider>
        </SegmentationHostContext.Provider>
      </CoreDataContext.Provider>
    </AppConfigurationContext.Provider>,
  );
  return { host };
}

describe("Image panel rollout gate", () => {
  afterEach(() => {
    appConfig.get.mockReset();
    window.cosConfig = undefined;
    mockAdapterProps.mockClear();
    mockFastImagePanelProps.mockClear();
  });

  it("restores the previous Image renderer when synchronized playback is disabled", () => {
    appConfig.get.mockImplementation((key) =>
      key === AppSetting.SYNC_PLAYBACK_PIPELINE_ENABLED ? false : undefined,
    );
    renderOnSource();
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("image-renderer")).toBeNull();
  });

  it("stays the plain Image panel while the flag is off", () => {
    renderOnSource();
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("segmentation-entry")).toBeNull();
    expect(screen.queryByTestId("segmentation-panel-overlay")).toBeNull();
    const props = mockFastImagePanelProps.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(props.additionalToolbarIcons).toBeUndefined();
  });

  it("renders the Image panel before the segmentation host is available", () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    renderOnSource(undefined, "loading");
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("segmentation-entry")).toBeNull();
  });

  it("mounts the editor (loaded on demand) once the flag is on", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    renderOnSource();
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("segmentation-entry")).toBeNull();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    expect(screen.getByTestId("segmentation-panel-overlay")).toBeTruthy();
    const props = mockFastImagePanelProps.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(props.additionalToolbarIcons).toBeDefined();
  });

  it("stays the plain Image panel on a local file even with the flag on and a stale record", () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    renderOnSource({
      recordName: "warehouses/w/projects/p/records/r",
      dataSourceId: "remote-file",
    });
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("segmentation-entry")).toBeNull();
  });

  it("escalates dynamically to Tier-3 ThreeDeeRender when segmentation maskOverlay becomes active", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const { host } = renderOnSource();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();

    act(() => {
      host!.maskOverlay.set({
        frame: () => undefined,
        upcoming: (topic) =>
          topic === "/camera"
            ? [
                {
                  id: 1,
                  topic: "/camera",
                  logTimeNs: "1000",
                  width: 64,
                  height: 64,
                  instanceIds: ["inst-1"],
                  counts: ["0"],
                },
              ]
            : [],
      });
    });
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("image-renderer")).toBeNull();

    act(() => {
      host!.maskOverlay.set(undefined);
    });
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
  });

  describe("switching to the 3D renderer around the start of playback", () => {
    let startedAt: number | undefined;
    const coordinator = {
      getPlaybackStartedAtMs: () => startedAt,
    } as unknown as SyncPresentationCoordinator;
    const masksOn = (host: ReturnType<typeof createSegmentationHost>) => {
      act(() => {
        host.maskOverlay.set({
          frame: () => undefined,
          upcoming: (topic) =>
            topic === "/camera"
              ? [
                  {
                    id: 1,
                    topic: "/camera",
                    logTimeNs: "1000",
                    width: 64,
                    height: 64,
                    instanceIds: ["inst-1"],
                    counts: ["0"],
                  },
                ]
              : [],
        });
      });
    };
    const renderWithFlag = async () => {
      window.cosConfig = {
        FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
      } as typeof window.cosConfig;
      const { host } = renderOnSource(undefined, "available", undefined, coordinator);
      expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      return host!;
    };

    it("switches at once while paused", async () => {
      startedAt = undefined;
      const host = await renderWithFlag();
      masksOn(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("image-renderer")).toBeNull();
    });

    it("holds a switch due in the first second of playback until that second is over", async () => {
      startedAt = performance.now() - 300;
      const host = await renderWithFlag();
      masksOn(host);
      // Still the fast renderer while playback is starting.
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 850));
      });
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("image-renderer")).toBeNull();
    });

    it("switches at once later in playback", async () => {
      startedAt = performance.now() - 5000;
      const host = await renderWithFlag();
      masksOn(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    });

    it("keeps a switch made before playback started", async () => {
      startedAt = undefined;
      const host = await renderWithFlag();
      masksOn(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      // Playback starts; the overlay changes as more masks load.
      startedAt = performance.now();
      masksOn(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("image-renderer")).toBeNull();
    });

    it("returns to the fast renderer when the masks go away, as before", async () => {
      startedAt = performance.now() - 5000;
      const host = await renderWithFlag();
      masksOn(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      act(() => {
        host.maskOverlay.set(undefined);
      });
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
    });
  });

  it("evaluates shouldUseThreeDeeRenderer escalation rules accurately", () => {
    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" } },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(false);

    expect(
      shouldUseThreeDeeRenderer({
        config: {
          imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" },
          topics: { "/lidar": { visible: true } },
        },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);

    expect(
      shouldUseThreeDeeRenderer({
        config: {
          imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" },
          layers: { grid1: { layerId: "foxglove.Grid" } },
        },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);

    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" }, scene: { enableStats: true } },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);

    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" } },
        customSceneExtensions: {},
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);

    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" } },
        hasActiveSegmentationMaskOverlay: true,
      }),
    ).toBe(true);

    // Saved layout with calibrationTopic + visible TF transforms escalates to ThreeDeeRender.
    expect(
      shouldUseThreeDeeRenderer({
        config: {
          imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" },
          transforms: { "frame:base_link": { visible: true } },
        },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);

    // Without calibrationTopic, transforms alone do not escalate.
    expect(
      shouldUseThreeDeeRenderer({
        config: {
          imageMode: { imageTopic: "/cam0" },
          transforms: { "frame:base_link": { visible: true } },
        },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(false);

    // forceThreeDeeOverlay escalates only when calibrationTopic is set.
    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" } },
        hasActiveSegmentationMaskOverlay: false,
        forceThreeDeeOverlay: true,
      }),
    ).toBe(true);
    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" } },
        hasActiveSegmentationMaskOverlay: false,
        forceThreeDeeOverlay: true,
      }),
    ).toBe(false);

    // debugPicking (either in config.scene or via prop) escalates unconditionally.
    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" }, scene: { debugPicking: true } },
        hasActiveSegmentationMaskOverlay: false,
      }),
    ).toBe(true);
    expect(
      shouldUseThreeDeeRenderer({
        config: { imageMode: { imageTopic: "/cam0" } },
        hasActiveSegmentationMaskOverlay: false,
        debugPicking: true,
      }),
    ).toBe(true);
  });

  it("escalates dynamically when FastImagePanel invokes onRequestThreeDeeEscalation on a calibrated panel", () => {
    renderOnSource(undefined, "available", {
      imageMode: { imageTopic: "/camera", calibrationTopic: "/camera/info" },
    });
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();

    const fastProps = mockFastImagePanelProps.mock.calls.at(-1)![0] as {
      onRequestThreeDeeEscalation?: () => void;
    };
    expect(typeof fastProps.onRequestThreeDeeEscalation).toBe("function");

    act(() => {
      fastProps.onRequestThreeDeeEscalation?.();
    });
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("image-renderer")).toBeNull();
  });
});

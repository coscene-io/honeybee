/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, cleanup, render, screen } from "@testing-library/react";
import { createContext, useContext } from "react";

import { AppSetting } from "@foxglove/studio-base/AppSetting";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import { CoreDataContext } from "@foxglove/studio-base/context/CoreDataContext";
import {
  resetFastImageMaskOverlayForTests,
  setFastImageMaskOverlayEnabled,
} from "@foxglove/studio-base/segmentation/fastImageMaskSetting";
import { SEGMENTATION_FEATURE_FLAG } from "@foxglove/studio-base/segmentation/featureFlag";
import type {
  SegmentationPanelBridge,
  SegmentationRendererSources,
} from "@foxglove/studio-base/segmentation/imageSource";
import { createSegmentationHost } from "@foxglove/studio-base/segmentation/segmentationHost";
import { SegmentationHostContext } from "@foxglove/studio-base/segmentation/segmentationHostContext";
import { createCoreDataSourceStore } from "@foxglove/studio-base/segmentation/testing/coreDataSource";
import {
  SyncPresentationContext,
  type SyncPresentationCoordinator,
} from "@foxglove/studio-base/services/videoSync";

import { ImagePanel, shouldUseThreeDeeRenderer } from "./index";

jest.mock("./ThreeDeeRender", () => ({ ThreeDeeRender: () => ReactNull }));
const mockSetSubscriptions = jest.fn();
const mockSeekPlayback = jest.fn();
let mockPresence = "PRESENT";
let mockIsPlaying = false;
let mockBackfillPending = false;
let mockEpoch = 1;
let mockPlayerId = "player";
let mockLastSeekTime: number | undefined;
const mockPipelineGetter = () => ({
  setSubscriptions: mockSetSubscriptions,
  seekPlayback: mockSeekPlayback,
  playerState: {
    presence: mockPresence,
    playerId: mockPlayerId,
    activeData: {
      isPlaying: mockIsPlaying,
      currentTime: { sec: 7, nsec: 0 },
      lastSeekTime: mockLastSeekTime,
      acceptedSeek: mockBackfillPending ? { backfillPending: true } : undefined,
    },
  },
});
jest.mock("@foxglove/studio-base/components/MessagePipeline", () => ({
  useMessagePipelineGetter: () => mockPipelineGetter,
  useMessagePipeline: (selector: (state: unknown) => unknown) =>
    selector({
      playerState: {
        presence: mockPresence,
        activeData: {
          lastSeekTime: mockLastSeekTime,
          acceptedSeek: mockBackfillPending ? { backfillPending: true } : undefined,
        },
      },
    }),
}));
// The bridges handed to staged 3D renderers, to play the renderer's side in tests.
const mockStagedBridges: Array<
  ReturnType<typeof import("./stagedSegmentationBridge").createStagedSegmentationBridge>
> = [];
jest.mock("./stagedSegmentationBridge", () => {
  const actual = jest.requireActual<typeof import("./stagedSegmentationBridge")>(
    "./stagedSegmentationBridge",
  );
  return {
    createStagedSegmentationBridge: (
      ...args: Parameters<typeof actual.createStagedSegmentationBridge>
    ) => {
      const bridge = actual.createStagedSegmentationBridge(...args);
      mockStagedBridges.push(bridge);
      return bridge;
    },
  };
});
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
const TestPanelIdContext = createContext("Image!1");
jest.mock("@foxglove/studio-base/components/PanelContext", () => ({
  usePanelContext: () => ({ id: useContext(TestPanelIdContext), enterFullscreen: jest.fn() }),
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
    cleanup();
    appConfig.get.mockReset();
    window.cosConfig = undefined;
    mockAdapterProps.mockClear();
    mockFastImagePanelProps.mockClear();
    mockSetSubscriptions.mockClear();
    mockSeekPlayback.mockClear();
    mockIsPlaying = false;
    mockPresence = "PRESENT";
    mockBackfillPending = false;
    mockPlayerId = "player";
    mockEpoch = 1;
    mockLastSeekTime = undefined;
    resetFastImageMaskOverlayForTests();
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
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
  });

  it("switches as soon as the timeline expects masks, keeping the last picture until the 3D renderer draws", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const { host } = renderOnSource();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
    // The fast renderer shows a picture.
    const fastBridge = (
      mockFastImagePanelProps.mock.calls.at(-1)![0] as { segmentation: SegmentationPanelBridge }
    ).segmentation;
    const fastSubscriptions = [
      { topic: "/camera", preloadType: "partial" as const },
      { topic: "/camera/annotations", preloadType: "partial" as const },
    ];
    const shown = {
      imageMetadata: () => ({}),
      image: () => ({ encodeImageUrl: () => "data:image/png;base64,c2hvd24=" }),
      bounds: () => new DOMRect(0, 30, 320, 240),
      subscriptions: () => fastSubscriptions,
    } as unknown as SegmentationRendererSources;
    const withdraw = fastBridge.publish(shown);

    // Another camera's timeline does not switch this one.
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/other",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();

    // No mask is loaded yet: the timeline alone switches the renderer.
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    withdraw();
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("image-renderer")).toBeNull();
    // The fast renderer's exact subscriptions stay held while the 3D renderer starts, so the
    // player's topics do not change (no seek-backfill of every camera).
    expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
      expect.stringContaining("renderer-handoff"),
      fastSubscriptions,
    );
    // Not an empty panel while the 3D renderer waits for its first image.
    const picture = screen.getByTestId("staged-image-picture");
    expect(picture.getAttribute("src")).toBe("data:image/png;base64,c2hvd24=");

    const staged = mockStagedBridges.at(-1)!;
    let drawn = false;
    act(() => {
      staged.publish({
        imageMetadata: () => (drawn ? {} : undefined),
      } as unknown as SegmentationRendererSources);
      // A frame without a picture yet.
      staged.notifyFrame();
    });
    expect(screen.getByTestId("staged-image-picture")).toBeTruthy();
    drawn = true;
    act(() => {
      staged.notifyFrame();
    });
    expect(screen.queryByTestId("staged-image-picture")).toBeNull();
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    // A cached picture can arrive before context.subscribe. Dropping the stand-in in
    // that gap would seek every camera and lock the play button during keyframe search.
    expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
      expect.stringContaining("renderer-handoff"),
      fastSubscriptions,
    );
    act(() => {
      staged.onSubscriptions?.([]);
      staged.onSubscriptions?.([{ topic: "/other" }]);
    });
    expect(mockSetSubscriptions).toHaveBeenCalledTimes(1);
    act(() => {
      staged.onSubscriptions?.(fastSubscriptions);
    });
    expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
      expect.stringContaining("renderer-handoff"),
      [],
    );
  });

  it("holds the camera's synchronized video track while the 3D renderer takes over", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const registered = new Set<string>();
    const coordinator = {
      getManagedVideoTopics: () => new Set(["/camera"]),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => undefined,
      registerParticipant: jest.fn((panelId: string) => {
        registered.add(panelId);
      }),
      unregisterParticipant: jest.fn((panelId: string) => {
        registered.delete(panelId);
      }),
    } as unknown as SyncPresentationCoordinator;
    const { host } = renderOnSource(undefined, "available", undefined, coordinator);
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    // A stand-in keeps the track from being disposed between the two renderers.
    expect([...registered].some((id) => id.includes("renderer-handoff"))).toBe(true);
    const staged = mockStagedBridges.at(-1)!;
    // The reverse order is also possible. Keep the video track until the first picture.
    act(() => {
      staged.onSubscriptions?.([{ topic: "/camera" }]);
    });
    expect([...registered].some((id) => id.includes("renderer-handoff"))).toBe(true);
    act(() => {
      staged.publish({
        imageMetadata: () => ({}),
      } as unknown as SegmentationRendererSources);
      staged.notifyFrame();
    });
    expect([...registered].some((id) => id.includes("renderer-handoff"))).toBe(false);
  });

  describe("switching around the start of playback", () => {
    let startedAt: number | undefined;
    const retry = jest.fn(() => false);
    const coordinator = {
      getManagedVideoTopics: () => new Set<string>(),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => startedAt,
      registerParticipant: jest.fn(),
      unregisterParticipant: jest.fn(),
      retryPausedTopic: retry,
    } as unknown as SyncPresentationCoordinator;
    const expectMasks = (host: ReturnType<typeof createSegmentationHost>) => {
      act(() => {
        host.maskOverlay.set({
          expects: (topic) => topic === "/camera",
          frame: () => undefined,
          upcoming: () => [],
        });
      });
    };
    const renderWithMasksFlag = async () => {
      window.cosConfig = {
        FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
      } as typeof window.cosConfig;
      const { host } = renderOnSource(undefined, "available", undefined, coordinator);
      expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
      return host!;
    };

    it("switches at once while paused", async () => {
      startedAt = undefined;
      const host = await renderWithMasksFlag();
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    });

    it("holds a switch due in the first second of playback until that second is over", async () => {
      startedAt = performance.now() - 300;
      const host = await renderWithMasksFlag();
      expectMasks(host);
      // Still the fast renderer while playback is starting.
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 900));
      });
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("image-renderer")).toBeNull();
    });

    it("switches at once later in playback", async () => {
      startedAt = performance.now() - 5000;
      const host = await renderWithMasksFlag();
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    });

    it("keeps a switch made before playback started", async () => {
      startedAt = undefined;
      const host = await renderWithMasksFlag();
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      // Playback starts; the overlay changes as masks load.
      startedAt = performance.now();
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("image-renderer")).toBeNull();
    });

    it("holds a switch while the player is buffering", async () => {
      startedAt = undefined;
      mockPresence = "BUFFERING";
      const host = await renderWithMasksFlag();
      expectMasks(host);
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
      // Buffering is over. (The mocked pipeline does not re-render on its own; the player's
      // presence change would.) Render again through the overlay.
      mockPresence = "PRESENT";
      act(() => {
        host.maskOverlay.set(undefined);
      });
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    });

    it("asks the player for the current frame again if the 3D renderer gets none while paused", async () => {
      jest.useFakeTimers({ doNotFake: ["performance"] });
      try {
        startedAt = undefined;
        const host = await renderWithMasksFlag();
        expectMasks(host);
        expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
        act(() => {
          jest.advanceTimersByTime(2400);
        });
        expect(mockSeekPlayback).not.toHaveBeenCalled();
        act(() => {
          jest.advanceTimersByTime(200);
        });
        expect(mockSeekPlayback).toHaveBeenCalledTimes(1);
        expect(mockSeekPlayback).toHaveBeenCalledWith({ sec: 7, nsec: 0 });
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not retry a drawn picture but bounds the wait for a missing subscription", async () => {
      jest.useFakeTimers({ doNotFake: ["performance"] });
      try {
        startedAt = undefined;
        const host = await renderWithMasksFlag();
        expectMasks(host);
        const staged = mockStagedBridges.at(-1)!;
        act(() => {
          staged.publish({ imageMetadata: () => ({}) } as unknown as SegmentationRendererSources);
          staged.notifyFrame();
        });
        act(() => {
          jest.advanceTimersByTime(5000);
        });
        expect(mockSeekPlayback).not.toHaveBeenCalled();
        expect(mockSetSubscriptions).toHaveBeenCalledTimes(1);
        act(() => {
          jest.advanceTimersByTime(10_000);
        });
        expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
          expect.stringContaining("renderer-handoff"),
          [],
        );
        expect(mockSeekPlayback).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not switch a camera whose masks are not expected (polygons only)", async () => {
      startedAt = undefined;
      const host = await renderWithMasksFlag();
      act(() => {
        host.maskOverlay.set({ expects: () => false, frame: () => undefined, upcoming: () => [] });
      });
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
    });

    it("holds a switch while seek backfill is pending and switches once it settles", async () => {
      startedAt = undefined;
      mockBackfillPending = true;
      const host = await renderWithMasksFlag();
      expectMasks(host);
      expect(screen.getByTestId("image-renderer")).toBeTruthy();
      expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
      mockBackfillPending = false;
      act(() => {
        host.maskOverlay.set(undefined);
      });
      expectMasks(host);
      expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    });

    it("retries the single managed paused topic via syncCoordinator instead of seekPlayback", async () => {
      jest.useFakeTimers({ doNotFake: ["performance"] });
      try {
        startedAt = undefined;
        const retryPausedTopic = jest.fn(() => true);
        const managedCoordinator = {
          getManagedVideoTopics: () => new Set(["/camera"]),
          getEpoch: () => mockEpoch,
          getPlaybackStartedAtMs: () => startedAt,
          registerParticipant: jest.fn(),
          unregisterParticipant: jest.fn(),
          retryPausedTopic,
        } as unknown as SyncPresentationCoordinator;
        window.cosConfig = {
          FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
        } as typeof window.cosConfig;
        const { host } = renderOnSource(undefined, "available", undefined, managedCoordinator);
        expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
        expectMasks(host!);
        act(() => {
          jest.advanceTimersByTime(2600);
        });
        expect(retryPausedTopic).toHaveBeenCalledTimes(1);
        expect(retryPausedTopic).toHaveBeenCalledWith("/camera");
        expect(mockSeekPlayback).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      [
        "seek backfill",
        () => {
          mockBackfillPending = true;
        },
      ],
      [
        "new sync epoch",
        () => {
          mockEpoch++;
        },
      ],
      [
        "new player",
        () => {
          mockPlayerId = "next";
        },
      ],
      [
        "new seek time",
        () => {
          mockLastSeekTime = 123;
        },
      ],
      [
        "buffering",
        () => {
          mockPresence = "BUFFERING";
        },
      ],
      [
        "playing",
        () => {
          mockIsPlaying = true;
        },
      ],
    ] as const)("does not retry an obsolete switch during %s", async (_label, change) => {
      jest.useFakeTimers({ doNotFake: ["performance"] });
      try {
        startedAt = undefined;
        retry.mockClear();
        expectMasks(await renderWithMasksFlag());
        change();
        act(() => {
          jest.advanceTimersByTime(2600);
        });
        expect(retry).not.toHaveBeenCalled();
        expect(mockSeekPlayback).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("releases the stand-in after the 15s handoff timeout if the 3D renderer never draws", async () => {
      jest.useFakeTimers({ doNotFake: ["performance"] });
      try {
        startedAt = undefined;
        const unregisterParticipant = jest.fn();
        const managedCoordinator = {
          getManagedVideoTopics: () => new Set(["/camera"]),
          getEpoch: () => mockEpoch,
          getPlaybackStartedAtMs: () => undefined,
          registerParticipant: jest.fn(),
          unregisterParticipant,
          retryPausedTopic: jest.fn(() => true),
        } as unknown as SyncPresentationCoordinator;
        window.cosConfig = {
          FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
        } as typeof window.cosConfig;
        const { host } = renderOnSource(undefined, "available", undefined, managedCoordinator);
        expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
        expectMasks(host!);
        expect(unregisterParticipant).not.toHaveBeenCalled();
        act(() => {
          jest.advanceTimersByTime(15_000);
        });
        expect(unregisterParticipant).toHaveBeenCalledWith(
          expect.stringContaining("renderer-handoff"),
          "/camera",
        );
        expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
          expect.stringContaining("renderer-handoff"),
          [],
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it("clears the snapshot canvas on ready and drops a stale cover if a seek happens during switch", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    mockLastSeekTime = 100;
    const host = createSegmentationHost();
    const core = createCoreDataSourceStore();
    const view = () => (
      <AppConfigurationContext.Provider value={appConfig}>
        <CoreDataContext.Provider value={core}>
          <SegmentationHostContext.Provider value={host}>
            <Image config={{ imageMode: { imageTopic: "/camera" } }} saveConfig={jest.fn()} />
          </SegmentationHostContext.Provider>
        </CoreDataContext.Provider>
      </AppConfigurationContext.Provider>
    );
    const { rerender } = render(view());
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    const fastBridge = (
      mockFastImagePanelProps.mock.calls.at(-1)![0] as { segmentation: SegmentationPanelBridge }
    ).segmentation;
    const copy = document.createElement("canvas");
    copy.width = 640;
    copy.height = 360;
    fastBridge.publish({
      imageMetadata: () => undefined,
      image: () => undefined,
      bounds: () => new DOMRect(0, 30, 320, 240),
      snapshot: () => copy,
    } as unknown as SegmentationRendererSources);
    act(() => {
      host.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.getByTestId("staged-image-picture").contains(copy)).toBe(true);
    // A seek occurs before the 3D renderer draws: never leave the pre-seek cover on screen.
    mockLastSeekTime = 200;
    rerender(view());
    expect(screen.queryByTestId("staged-image-picture")).toBeNull();
    expect(copy.width).toBe(0);
    expect(copy.height).toBe(0);
  });

  it("mounts directly without a stand-in when reopening a panel whose camera already expects masks", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const host = createSegmentationHost();
    host.maskOverlay.set({
      expects: (topic) => topic === "/camera",
      frame: () => undefined,
      upcoming: () => [],
    });
    const core = createCoreDataSourceStore();
    const registerParticipant = jest.fn();
    const coordinator = {
      getManagedVideoTopics: () => new Set(["/camera"]),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => undefined,
      registerParticipant,
      unregisterParticipant: jest.fn(),
      retryPausedTopic: jest.fn(),
    } as unknown as SyncPresentationCoordinator;
    render(
      <AppConfigurationContext.Provider value={appConfig}>
        <CoreDataContext.Provider value={core}>
          <SegmentationHostContext.Provider value={host}>
            <SyncPresentationContext.Provider value={coordinator}>
              <Image config={{ imageMode: { imageTopic: "/camera" } }} saveConfig={jest.fn()} />
            </SyncPresentationContext.Provider>
          </SegmentationHostContext.Provider>
        </CoreDataContext.Provider>
      </AppConfigurationContext.Provider>,
    );
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("staged-image-picture")).toBeNull();
    // No fast renderer was replaced, so no stand-in subscription or coordinator track hold is registered.
    expect(mockSetSubscriptions).not.toHaveBeenCalled();
    expect(registerParticipant).not.toHaveBeenCalled();
  });

  it("does not re-acquire a stand-in when calibration changes on an already-ready 3D panel", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const host = createSegmentationHost();
    const core = createCoreDataSourceStore();
    const registerParticipant = jest.fn();
    const coordinator = {
      getManagedVideoTopics: () => new Set(["/camera"]),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => undefined,
      registerParticipant,
      unregisterParticipant: jest.fn(),
    } as unknown as SyncPresentationCoordinator;
    const view = (calibrationTopic?: string) => (
      <AppConfigurationContext.Provider value={appConfig}>
        <CoreDataContext.Provider value={core}>
          <SegmentationHostContext.Provider value={host}>
            <SyncPresentationContext.Provider value={coordinator}>
              <Image
                config={{ imageMode: { imageTopic: "/camera", calibrationTopic } }}
                saveConfig={jest.fn()}
              />
            </SyncPresentationContext.Provider>
          </SegmentationHostContext.Provider>
        </CoreDataContext.Provider>
      </AppConfigurationContext.Provider>
    );
    const { rerender } = render(view(undefined));
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    act(() => {
      host.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    const staged = mockStagedBridges.at(-1)!;
    act(() => {
      staged.onSubscriptions?.([{ topic: "/camera" }]);
      staged.publish({ imageMetadata: () => ({}) } as unknown as SegmentationRendererSources);
      staged.notifyFrame();
    });
    mockSetSubscriptions.mockClear();
    registerParticipant.mockClear();

    rerender(view("/camera/info"));
    expect(mockSetSubscriptions).not.toHaveBeenCalled();
    expect(registerParticipant).not.toHaveBeenCalled();
  });

  it("keeps independent stand-ins when two Image panels view the same topic", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const host = createSegmentationHost();
    const core = createCoreDataSourceStore();
    const registered = new Set<string>();
    const coordinator = {
      getManagedVideoTopics: () => new Set(["/camera"]),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => undefined,
      registerParticipant: jest.fn((panelId: string) => {
        registered.add(panelId);
      }),
      unregisterParticipant: jest.fn((panelId: string) => {
        registered.delete(panelId);
      }),
    } as unknown as SyncPresentationCoordinator;
    const PanelSlot = ({ id }: { id: string }) => (
      <TestPanelIdContext.Provider value={id}>
        <Image config={{ imageMode: { imageTopic: "/camera" } }} saveConfig={jest.fn()} />
      </TestPanelIdContext.Provider>
    );
    mockStagedBridges.length = 0;
    render(
      <AppConfigurationContext.Provider value={appConfig}>
        <CoreDataContext.Provider value={core}>
          <SegmentationHostContext.Provider value={host}>
            <SyncPresentationContext.Provider value={coordinator}>
              <PanelSlot id="Image!A" />
              <PanelSlot id="Image!B" />
            </SyncPresentationContext.Provider>
          </SegmentationHostContext.Provider>
        </CoreDataContext.Provider>
      </AppConfigurationContext.Provider>,
    );
    expect(await screen.findAllByTestId("segmentation-entry")).toHaveLength(2);
    act(() => {
      host.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(registered.has("Image!A\u0000renderer-handoff")).toBe(true);
    expect(registered.has("Image!B\u0000renderer-handoff")).toBe(true);
    expect(mockStagedBridges).toHaveLength(2);

    // Both draw from the held track, but only the first has installed its real subscription.
    act(() => {
      mockStagedBridges[0]!.onSubscriptions?.([{ topic: "/camera" }]);
      mockStagedBridges[0]!.publish({
        imageMetadata: () => ({}),
      } as unknown as SegmentationRendererSources);
      mockStagedBridges[0]!.notifyFrame();
    });
    act(() => {
      mockStagedBridges[1]!.publish({
        imageMetadata: () => ({}),
      } as unknown as SegmentationRendererSources);
      mockStagedBridges[1]!.notifyFrame();
    });
    expect(registered.has("Image!A\u0000renderer-handoff")).toBe(false);
    expect(registered.has("Image!B\u0000renderer-handoff")).toBe(true);
    act(() => {
      mockStagedBridges[1]!.onSubscriptions?.([{ topic: "/camera" }]);
    });
    expect(registered.size).toBe(0);
  });

  it("does not encode a stale frame when the fast renderer declined a snapshot", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const { host } = renderOnSource();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    const fastBridge = (
      mockFastImagePanelProps.mock.calls.at(-1)![0] as { segmentation: SegmentationPanelBridge }
    ).segmentation;
    const image = jest.fn();
    fastBridge.publish({
      imageMetadata: () => ({}),
      image,
      bounds: () => new DOMRect(0, 30, 320, 240),
      snapshot: () => undefined,
    } as unknown as SegmentationRendererSources);
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("staged-image-picture")).toBeNull();
    expect(image).not.toHaveBeenCalled();
  });

  it("covers the switch with a copy of the canvas when the frame itself is gone", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const { host } = renderOnSource();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    const fastBridge = (
      mockFastImagePanelProps.mock.calls.at(-1)![0] as { segmentation: SegmentationPanelBridge }
    ).segmentation;
    const copy = document.createElement("canvas");
    // Playback released the frame: no metadata and no PNG, but the canvas still shows it.
    fastBridge.publish({
      imageMetadata: () => undefined,
      image: () => undefined,
      bounds: () => new DOMRect(0, 30, 320, 240),
      snapshot: () => copy,
    } as unknown as SegmentationRendererSources);
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.getByTestId("staged-image-picture").contains(copy)).toBe(true);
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

  it("keeps FastImage and registers no retained participant when the mask overlay flag is on", async () => {
    appConfig.get.mockImplementation((key) =>
      key === AppSetting.FASTIMAGE_MASK_OVERLAY ? true : undefined,
    );
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const registerParticipant = jest.fn();
    const coordinator = {
      getManagedVideoTopics: () => new Set(["/camera"]),
      getEpoch: () => mockEpoch,
      getPlaybackStartedAtMs: () => undefined,
      registerParticipant,
      unregisterParticipant: jest.fn(),
    } as unknown as SyncPresentationCoordinator;
    const { host } = renderOnSource(undefined, "available", undefined, coordinator);
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
    expect(screen.queryByTestId("staged-image-picture")).toBeNull();
    expect(registerParticipant).not.toHaveBeenCalled();
    expect(mockSetSubscriptions).not.toHaveBeenCalled();
    const props = mockFastImagePanelProps.mock.calls.at(-1)![0] as {
      drawSegmentationMasks?: boolean;
    };
    expect(props.drawSegmentationMasks).toBe(true);
  });

  it("returns to FastImage without a handoff when the mask overlay flag is turned on", async () => {
    window.cosConfig = {
      FEATURE_FLAG_GROWTHBOOK: { [SEGMENTATION_FEATURE_FLAG]: true },
    } as typeof window.cosConfig;
    const { host } = renderOnSource();
    expect(await screen.findByTestId("segmentation-entry")).toBeTruthy();
    act(() => {
      host!.maskOverlay.set({
        expects: (topic) => topic === "/camera",
        frame: () => undefined,
        upcoming: () => [],
      });
    });
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    mockSetSubscriptions.mockClear();

    act(() => {
      setFastImageMaskOverlayEnabled("on");
    });
    expect(screen.getByTestId("image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("three-dee-image-renderer")).toBeNull();
    // The stand-in only drops the subscriptions it was holding. Nothing new is subscribed.
    expect(mockSetSubscriptions).toHaveBeenCalledTimes(1);
    expect(mockSetSubscriptions).toHaveBeenLastCalledWith(
      expect.stringContaining("renderer-handoff"),
      [],
    );
    const props = mockFastImagePanelProps.mock.calls.at(-1)![0] as {
      drawSegmentationMasks?: boolean;
    };
    expect(props.drawSegmentationMasks).toBe(true);
  });

  it("still uses the 3D renderer for other Tier-3 reasons when the mask overlay flag is on", () => {
    appConfig.get.mockImplementation((key) =>
      key === AppSetting.FASTIMAGE_MASK_OVERLAY ? true : undefined,
    );
    renderOnSource(undefined, "available", {
      imageMode: { imageTopic: "/camera", calibrationTopic: "/camera/info" },
      topics: { "/lidar": { visible: true } },
    });
    expect(screen.getByTestId("three-dee-image-renderer")).toBeTruthy();
    expect(screen.queryByTestId("image-renderer")).toBeNull();
  });
});

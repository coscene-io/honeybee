/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { SnackbarProvider } from "notistack";
import { Profiler, type ReactNode, useContext, useLayoutEffect } from "react";
import { createStore } from "zustand";

import type { MessageEvent, SettingsTree } from "@foxglove/studio";
import { useAutoDisconnection } from "@foxglove/studio-base/components/AppBar/hooks/useAutoDisconnection";
import {
  ContextInternal,
  MessagePipelineProvider,
  type MessagePipelineContext,
  useMessagePipeline,
  usePresentedTime,
  usePresentedTimeGetter,
  usePresentedTimeSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import FakePlayer from "@foxglove/studio-base/components/MessagePipeline/FakePlayer";
import {
  createMessagePipelineStore,
  type MessagePipelineInternalState,
} from "@foxglove/studio-base/components/MessagePipeline/store";
import PanelContext, { type PanelContextType } from "@foxglove/studio-base/components/PanelContext";
import type { MessagePathDropConfig } from "@foxglove/studio-base/components/PanelExtensionAdapter";
import { PANEL_ROOT_CLASS_NAME } from "@foxglove/studio-base/components/PanelRoot";
import AnalyticsContext from "@foxglove/studio-base/context/AnalyticsContext";
import AppConfigurationContext, {
  type AppConfigurationValue,
  type IAppConfiguration,
} from "@foxglove/studio-base/context/AppConfigurationContext";
import CurrentLayoutContext from "@foxglove/studio-base/context/CurrentLayoutContext";
import MockS3FileServiceContextProvider from "@foxglove/studio-base/context/MockS3FileServiceContextProvider";
import MockUrdfStorageContextProvider from "@foxglove/studio-base/context/MockUrdfStorageContextProvider";
import { PanelStateContext } from "@foxglove/studio-base/context/PanelStateContext";
import { TabVisibilityContext } from "@foxglove/studio-base/context/TabVisibilityContext";
import {
  PlayerCapabilities,
  PlayerPresence,
  type PlaybackSpeed,
  type PlayerState,
  type Topic,
  type TopicStats,
} from "@foxglove/studio-base/players/types";
import MockCurrentLayoutProvider from "@foxglove/studio-base/providers/CurrentLayoutProvider/MockCurrentLayoutProvider";
import { PanelStateContextProvider } from "@foxglove/studio-base/providers/PanelStateContextProvider";
import {
  createSegmentationMaskOverlay,
  type SegmentationImageMetadata,
  type SegmentationPanelBridge,
  type SegmentationRendererSources,
} from "@foxglove/studio-base/segmentation/imageSource";
import { createSegmentationPanelBridge } from "@foxglove/studio-base/segmentation/panelBridge";
import type IAnalytics from "@foxglove/studio-base/services/IAnalytics";
import { AppEvent } from "@foxglove/studio-base/services/IAnalytics";
import type { IUrdfStorage } from "@foxglove/studio-base/services/IUrdfStorage";
import type { S3FileService } from "@foxglove/studio-base/services/S3FileService";
import {
  PlaybackDiagnostics,
  PlaybackDiagnosticsContext,
} from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  SyncPresentationContext,
  type FullResSnapshotResult,
  type ImperativeCommitPayload,
  type ParticipantRegistrationOptions,
  type ParticipantViewportState,
  type PausedFrameCloneResult,
  type SyncPresentationCoordinator,
} from "@foxglove/studio-base/services/videoSync";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";
import type { PanelConfig } from "@foxglove/studio-base/types/panels";

import { FastImagePanel, type FastImagePanelProps } from "./FastImagePanel";
import type {
  FastImageFrameMeta,
  FastImageInputFrame,
  FastImageViewportCallbacks,
  IFastImageViewport,
  PickedAnnotation2D,
} from "./fastImage";
import type { CompressedVideo } from "./renderables/Images/ImageTypes";
import {
  decodeCompressedImageToBitmap,
  getSharedDecodedImageBitmapCache,
  resetSharedDecodedImageBitmapCache,
} from "./renderables/Images/decodeImage";

jest.mock("./renderables/Images/decodeImage", () => {
  const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
    "./renderables/Images/decodeImage",
  );
  return {
    ...actual,
    decodeCompressedImageToBitmap: jest.fn(actual.decodeCompressedImageToBitmap),
  };
});

// Mock PanelToolbar so tests focus purely on FastImagePanel behavior without full layout chrome.
jest.mock("@foxglove/studio-base/components/PanelToolbar", () => ({
  __esModule: true,
  default: ({ additionalIcons }: { additionalIcons?: ReactNode }) => (
    <div data-testid="mock-panel-toolbar">{additionalIcons}</div>
  ),
}));

// Expose getItems callback from PanelContextMenu so tests can invoke Download PNG directly.
let latestContextMenuGetItems:
  | (() => Array<{ type: string; label?: string; onclick?: () => unknown; disabled?: boolean }>)
  | undefined;
jest.mock("@foxglove/studio-base/components/PanelContextMenu", () => ({
  PanelContextMenu: ({
    getItems,
  }: {
    getItems: () => Array<{
      type: string;
      label?: string;
      onclick?: () => unknown;
      disabled?: boolean;
    }>;
  }) => {
    latestContextMenuGetItems = getItems;
    return <div data-testid="mock-panel-context-menu" />;
  },
}));

// Stub ImageData in jsdom if not already provided.
if (typeof globalThis.ImageData === "undefined") {
  class PolyfillImageData {
    public readonly width: number;
    public readonly height: number;
    public readonly data: Uint8ClampedArray;
    public constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
    }
  }
  (globalThis as unknown as { ImageData: typeof PolyfillImageData }).ImageData = PolyfillImageData;
}

type MockVideoFrame = VideoFrame & {
  close: jest.Mock;
  clone: jest.Mock;
  clones: MockVideoFrame[];
};

function createMockVideoFrame(width = 640, height = 480): MockVideoFrame {
  const clones: MockVideoFrame[] = [];
  const frame = {
    displayWidth: width,
    displayHeight: height,
    codedWidth: width,
    codedHeight: height,
    close: jest.fn(),
    clone: jest.fn(() => {
      const copy = createMockVideoFrame(width, height);
      clones.push(copy);
      return copy;
    }),
    clones,
  } as unknown as MockVideoFrame;
  return frame;
}

function makeCompressedVideoEvent(
  topic: string,
  sec: number,
  nsec = 0,
): MessageEvent<CompressedVideo> {
  return {
    topic,
    schemaName: "foxglove.CompressedVideo",
    receiveTime: { sec, nsec },
    sizeInBytes: 100,
    message: {
      timestamp: { sec, nsec },
      frame_id: "cam0",
      data: new Uint8Array([0, 0, 0, 1, 0x65]),
      format: "h264",
    },
  };
}

class FakeViewport implements IFastImageViewport {
  public readonly callbacks: FastImageViewportCallbacks;
  public readonly canvas: HTMLCanvasElement;
  public readonly presentFrame = jest.fn((input: FastImageInputFrame, meta: FastImageFrameMeta) => {
    this.lastInput = input;
    this.lastMeta = meta;
    this.captureBlocked = false;
    this.decodedIdentity = {};
    this.callbacks.onFramePresented?.();
  });
  public readonly clearDisplay = jest.fn(() => {
    this.lastInput = undefined;
    this.lastMeta = undefined;
    this.decodedIdentity = undefined;
  });
  public readonly invalidateForSeek = jest.fn(() => {
    this.captureBlocked = true;
  });
  public readonly setAnnotations = jest.fn();
  public readonly setSettings = jest.fn();
  public readonly setCameraInfo = jest.fn();
  public readonly setPlaybackActive = jest.fn();
  public readonly setPickingEnabled = jest.fn();
  // eslint-disable-next-line @coscene-io/no-boolean-parameters -- Implements IFastImageViewport.setTabVisible
  public readonly setTabVisible = jest.fn((visible: boolean) => {
    this.tabVisible = visible;
    this.callbacks.onViewportStateChange?.({
      visible,
      cssWidth: 640,
      cssHeight: 480,
      dpr: 2,
    });
  });
  public readonly resetView = jest.fn();
  public readonly zoomAt = jest.fn();
  public readonly panBy = jest.fn();
  public readonly dispose = jest.fn();
  public readonly exportPngBlob = jest.fn(async () => new Blob(["png"], { type: "image/png" }));
  public readonly encodeDataUrlSync = jest.fn(() => "data:image/png;base64,TEST");

  public lastInput: FastImageInputFrame | undefined;
  public lastMeta: FastImageFrameMeta | undefined;
  public decodedIdentity: object | undefined;
  public captureBlocked = false;
  public tabVisible = true;
  public modified = false;

  public constructor(callbacks: FastImageViewportCallbacks) {
    this.callbacks = callbacks;
    this.canvas = document.createElement("canvas");
    this.canvas.width = 640;
    this.canvas.height = 480;
  }

  public mount(container: HTMLElement): void {
    container.appendChild(this.canvas);
    this.callbacks.onViewportStateChange?.({
      visible: this.tabVisible,
      cssWidth: 640,
      cssHeight: 480,
      dpr: 2,
    });
  }

  public hasModifiedView(): boolean {
    return this.modified;
  }

  public getCanvasElement(): HTMLCanvasElement | undefined {
    return this.canvas;
  }

  public getNativeImageView(): undefined {
    return undefined;
  }

  public getDisplayedMetadata(): SegmentationImageMetadata | undefined {
    if (this.captureBlocked || !this.lastMeta || !this.decodedIdentity) {
      return undefined;
    }
    return {
      imageWidth: 640,
      imageHeight: 480,
      topic: this.lastMeta.topic,
      timestamp: this.lastMeta.timestamp,
      receiveTime: this.lastMeta.receiveTime,
      decodedIdentity: this.decodedIdentity,
    };
  }
}

function createMockSyncCoordinator() {
  let registeredCallback: ((payload: ImperativeCommitPayload) => void) | undefined;
  let currentEpoch = 1;
  const cached: MessageEvent[] = [];

  const unregisterIndependentImagePanel = jest.fn();
  const coordinator = {
    registerIndependentImagePanel: jest.fn((_panelId: string) => unregisterIndependentImagePanel),
    unregisterIndependentImagePanel,
    isTopicManaged: jest.fn(() => true),
    isActive: jest.fn(() => true),
    getEpoch: jest.fn(() => currentEpoch),
    setEpoch(nextEpoch: number) {
      currentEpoch = nextEpoch;
    },
    registerParticipant: jest.fn(
      (_panelId: string, _topic: string, options?: ParticipantRegistrationOptions) => {
        registeredCallback = options?.onImperativeCommit;
      },
    ),
    unregisterParticipant: jest.fn(() => {
      registeredCallback = undefined;
    }),
    setParticipantViewport: jest.fn((_panelId: string, _state: ParticipantViewportState) => {}),
    clonePausedFrame: jest.fn((): PausedFrameCloneResult | undefined => undefined),
    requestFullResSnapshot: jest.fn(
      async (): Promise<FullResSnapshotResult | undefined> => undefined,
    ),
    cachedFrames: jest.fn(() => cached),
    emitCommit(payload: ImperativeCommitPayload) {
      registeredCallback?.(payload);
    },
    cached,
  };

  return coordinator;
}

function makePlayerState(opts: {
  topics?: Topic[];
  topicStats?: Map<string, TopicStats>;
  messages?: MessageEvent[];
  currentTimeSec?: number;
  isPlaying?: boolean;
  lastSeekTime?: number;
  speed?: PlaybackSpeed;
}): PlayerState {
  return {
    presence: PlayerPresence.PRESENT,
    progress: {},
    capabilities: [PlayerCapabilities.playbackControl],
    profile: "ros2",
    playerId: "player-1",
    activeData: {
      messages: opts.messages ?? [],
      totalBytesReceived: 0,
      currentTime: { sec: opts.currentTimeSec ?? 10, nsec: 0 },
      startTime: { sec: 0, nsec: 0 },
      endTime: { sec: 100, nsec: 0 },
      isPlaying: opts.isPlaying ?? true,
      repeatEnabled: false,
      speed: opts.speed ?? 1,
      lastSeekTime: opts.lastSeekTime ?? 0,
      topics: opts.topics ?? [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
      topicStats:
        opts.topicStats ??
        new Map([
          [
            "/cam0",
            {
              numMessages: 301,
              firstMessageTime: { sec: 0, nsec: 0 },
              lastMessageTime: { sec: 10, nsec: 0 },
            },
          ],
        ]),
      datatypes: new Map(),
    },
  };
}

function setupHarness(options?: {
  config?: Record<string, unknown>;
  topics?: Topic[];
  tabVisible?: boolean;
  initiallyManaged?: boolean;
  segmentation?: SegmentationPanelBridge;
  onDownloadImage?: (blob: Blob, fileName: string) => void;
  onRequestThreeDeeEscalation?: () => void;
  panelId?: string;
  existingStore?: ReturnType<typeof createMessagePipelineStore>;
}) {
  const store =
    options?.existingStore ??
    createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: undefined,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });
  const topics = options?.topics ?? [
    { name: "/cam0", schemaName: "foxglove.CompressedVideo" },
    { name: "/cam0/annotations", schemaName: "foxglove.ImageAnnotations" },
    { name: "/other/annotations", schemaName: "foxglove.ImageAnnotations" },
  ];
  if (!options?.existingStore) {
    store.getState().dispatch({
      type: "update-player-state",
      playerState: makePlayerState({ topics }),
    });
  }

  const syncCoordinator = createMockSyncCoordinator();
  if (options?.initiallyManaged === false) {
    syncCoordinator.isTopicManaged.mockReturnValue(false);
  }
  const diagnostics = new PlaybackDiagnostics();
  const bindSpy = jest.spyOn(diagnostics, "bind");
  const saveConfig = jest.fn();
  const logEvent = jest.fn(async () => {});
  const analytics: IAnalytics = {
    logEvent,
    setSpeed: jest.fn(),
    initPlayer: jest.fn(),
  };
  let dropConfig: MessagePathDropConfig | undefined;
  const setMessagePathDropConfig = jest.fn((cfg: MessagePathDropConfig | undefined) => {
    dropConfig = cfg;
  });

  const panelContextValue: PanelContextType<PanelConfig> = {
    type: "Image",
    id: options?.panelId ?? "Image!test",
    title: "Image",
    config: options?.config ?? { imageMode: { imageTopic: "/cam0" } },
    saveConfig,
    updatePanelConfigs: jest.fn(),
    openSiblingPanel: jest.fn(),
    replacePanel: jest.fn(),
    enterFullscreen: jest.fn(),
    exitFullscreen: jest.fn(),
    isFullscreen: false,
    hasFullscreenDescendant: false,
    setHasFullscreenDescendant: jest.fn(),
    setMessagePathDropConfig,
  };

  let createdViewport: FakeViewport | undefined;
  const createViewport: FastImagePanelProps["createViewport"] = (cbs) => {
    createdViewport = new FakeViewport(cbs ?? {});
    return createdViewport;
  };

  const updateSettingsTree = jest.fn();
  const panelStateStore = createStore(() => ({
    sequenceNumbers: {},
    settingsTrees: {},
    defaultTitles: {},
    incrementSequenceNumber: jest.fn(),
    updateSettingsTree,
    updateDefaultTitle: jest.fn(),
  }));

  const appConfigValues = new Map<string, AppConfigurationValue>();
  const appConfig: IAppConfiguration = {
    get: (key) => appConfigValues.get(key),
    set: async (key, value) => {
      appConfigValues.set(key, value);
    },
    addChangeListener: jest.fn(),
    removeChangeListener: jest.fn(),
  };

  let commitCount = 0;

  const renderElement = (override?: { config?: Record<string, unknown>; tabVisible?: boolean }) => (
    <ThemeProvider isDark>
      <AppConfigurationContext.Provider value={appConfig}>
        <SnackbarProvider>
          <AnalyticsContext.Provider value={analytics}>
            <PlaybackDiagnosticsContext.Provider value={diagnostics}>
              <SyncPresentationContext.Provider
                value={syncCoordinator as unknown as SyncPresentationCoordinator}
              >
                <ContextInternal.Provider value={store}>
                  <PanelStateContext.Provider value={panelStateStore}>
                    <PanelContext.Provider value={panelContextValue}>
                      <TabVisibilityContext.Provider
                        value={override?.tabVisible ?? options?.tabVisible ?? true}
                      >
                        <div className={PANEL_ROOT_CLASS_NAME} data-testid="panel-root">
                          <Profiler
                            id="FastImagePanel"
                            onRender={() => {
                              commitCount++;
                            }}
                          >
                            <FastImagePanel
                              config={override?.config ?? panelContextValue.config}
                              saveConfig={saveConfig}
                              onDownloadImage={options?.onDownloadImage}
                              segmentation={options?.segmentation}
                              onRequestThreeDeeEscalation={options?.onRequestThreeDeeEscalation}
                              createViewport={createViewport}
                            />
                          </Profiler>
                        </div>
                      </TabVisibilityContext.Provider>
                    </PanelContext.Provider>
                  </PanelStateContext.Provider>
                </ContextInternal.Provider>
              </SyncPresentationContext.Provider>
            </PlaybackDiagnosticsContext.Provider>
          </AnalyticsContext.Provider>
        </SnackbarProvider>
      </AppConfigurationContext.Provider>
    </ThemeProvider>
  );

  const utils = render(renderElement());

  return {
    ...utils,
    rerenderPanel: (override?: { config?: Record<string, unknown>; tabVisible?: boolean }) => {
      utils.rerender(renderElement(override));
    },
    store,
    syncCoordinator,
    diagnostics,
    bindSpy,
    saveConfig,
    analytics,
    logEvent,
    panelStateStore,
    updateSettingsTree,
    getViewport: () => createdViewport!,
    getDropConfig: () => dropConfig,
    getCommitCount: () => commitCount,
    resetCommitCount: () => {
      commitCount = 0;
    },
  };
}

describe("FastImagePanel", () => {
  beforeEach(() => {
    latestContextMenuGetItems = undefined;
  });

  afterEach(() => {
    resetSharedDecodedImageBitmapCache();
  });

  it("passes 20 borrowed frames to the viewport without React re-renders and updates FPS and diagnostics", () => {
    const stableTopics: Topic[] = [
      { name: "/cam0", schemaName: "foxglove.CompressedVideo" },
      { name: "/cam0/annotations", schemaName: "foxglove.ImageAnnotations" },
    ];
    const stableTopicStats = new Map<string, TopicStats>([
      [
        "/cam0",
        {
          numMessages: 301,
          firstMessageTime: { sec: 0, nsec: 0 },
          lastMessageTime: { sec: 10, nsec: 0 },
        },
      ],
    ]);
    const harness = setupHarness({ topics: stableTopics });
    const viewport = harness.getViewport();

    // Verify FPS pill DOM element was updated imperatively (300 intervals / 10s = 30.00 Hz).
    const fpsEl = screen.getByTestId("image-topic-frequency");
    const fpsValue = fpsEl.querySelector("[data-topic-stat='frequency']")!;
    expect(fpsValue.getAttribute("data-topic")).toBe("/cam0");
    expect(fpsValue.textContent).toBe("30.00 Hz");

    expect(harness.syncCoordinator.registerParticipant).toHaveBeenCalledWith(
      "Image!test",
      "/cam0",
      expect.objectContaining({ mode: "imperative" }),
    );
    expect(harness.bindSpy).toHaveBeenCalledWith("Image!test", "/cam0");

    // Present frame 0 so the initial "waiting for images" HUD clears before measuring steady-state playback.
    const initialFrame = createMockVideoFrame(1280, 720);
    act(() => {
      harness.syncCoordinator.emitCommit({
        commitId: 0,
        epoch: 1,
        targetTimeNs: 10_000_000_000n,
        isPlaying: true,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: initialFrame,
              frameSeq: 0,
              event: makeCompressedVideoEvent("/cam0", 10),
              receiveTimeNs: 10_000_000_000n,
              mediaTimeNs: 10_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    harness.resetCommitCount();

    const frames: MockVideoFrame[] = [];
    for (let i = 1; i <= 20; i++) {
      const frame = createMockVideoFrame(1280, 720);
      frames.push(frame);
      const event = makeCompressedVideoEvent("/cam0", 10 + i);
      const timeNs = BigInt(10 + i) * 1_000_000_000n;

      act(() => {
        // Advance presentedTimeStore AND player currentTime AND imperative commit.
        harness.store
          .getState()
          .presentedTimeStore?.setState({ presentedTime: { sec: 10 + i, nsec: 0 } });
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            topics: stableTopics,
            topicStats: stableTopicStats,
            currentTimeSec: 10 + i,
            isPlaying: true,
          }),
        });
        harness.syncCoordinator.emitCommit({
          commitId: i,
          epoch: 1,
          targetTimeNs: timeNs,
          isPlaying: true,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "ready",
                frame,
                frameSeq: i,
                event,
                receiveTimeNs: timeNs,
                mediaTimeNs: timeNs,
                skewMs: 0,
              },
            ],
          ]),
        });
      });
    }

    // ZERO React commits across 20 steady-state playback frames!
    expect(harness.getCommitCount()).toBe(0);
    expect(viewport.presentFrame).toHaveBeenCalledTimes(21);
    for (const frame of frames) {
      expect(frame.clone).not.toHaveBeenCalled();
      expect(frame.close).not.toHaveBeenCalled();
    }
    expect(viewport.lastInput).toEqual(
      expect.objectContaining({ kind: "video-frame", borrowed: true, width: 1280, height: 720 }),
    );
    expect(harness.diagnostics.panel("Image!test", "/cam0").status).toBe("displayed");

    // Verify waiting_keyframe updates diagnostics status to "waiting".
    act(() => {
      harness.syncCoordinator.emitCommit({
        commitId: 21,
        epoch: 1,
        targetTimeNs: 31_000_000_000n,
        isPlaying: true,
        borrowedFrames: true,
        slots: new Map([["/cam0", { status: "waiting_keyframe" }]]),
      });
    });
    expect(harness.diagnostics.panel("Image!test", "/cam0").status).toBe("waiting");
  });

  it("keeps an existing viewport at its playback speed when another panel mounts or closes", () => {
    const first = setupHarness();
    act(() => {
      first.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ isPlaying: true, speed: 4 }),
      });
    });
    const second = setupHarness({ panelId: "Image!second" });
    expect(first.getViewport().setPlaybackActive).toHaveBeenLastCalledWith(true, 2, 4);
    second.unmount();
    expect(first.getViewport().setPlaybackActive).toHaveBeenLastCalledWith(true, 1, 4);
  });

  it("reports independently rendered images only while their tab is visible", () => {
    const harness = setupHarness({
      topics: [{ name: "/cam0", schemaName: "foxglove.CompressedImage" }],
    });
    const { registerIndependentImagePanel, unregisterIndependentImagePanel } =
      harness.syncCoordinator;
    expect(registerIndependentImagePanel).toHaveBeenCalledWith("Image!test");
    harness.rerenderPanel({ tabVisible: false });
    expect(unregisterIndependentImagePanel).toHaveBeenCalledTimes(1);
    harness.rerenderPanel({ tabVisible: true });
    expect(registerIndependentImagePanel).toHaveBeenCalledTimes(2);
    harness.unmount();
    expect(unregisterIndependentImagePanel).toHaveBeenCalledTimes(2);
  });

  it("propagates TabVisibilityContext changes to FastImageViewport and syncCoordinator.setParticipantViewport", () => {
    const harness = setupHarness({ tabVisible: true });
    const viewport = harness.getViewport();

    harness.rerenderPanel({ tabVisible: false });
    expect(viewport.setTabVisible).toHaveBeenCalledWith(false);
    expect(harness.syncCoordinator.setParticipantViewport).toHaveBeenCalledWith(
      "Image!test",
      expect.objectContaining({ visible: false }),
    );

    harness.rerenderPanel({ tabVisible: true });
    expect(viewport.setTabVisible).toHaveBeenCalledWith(true);
    expect(harness.syncCoordinator.setParticipantViewport).toHaveBeenCalledWith(
      "Image!test",
      expect.objectContaining({ visible: true }),
    );
  });

  it("holds at most 1 cloned deferred candidate VideoFrame in synchronize mode and flushes when matching annotations arrive", () => {
    const harness = setupHarness({
      config: {
        imageMode: {
          imageTopic: "/cam0",
          synchronize: true,
          annotations: { "/cam0/annotations": { visible: true } },
        },
      },
    });
    const viewport = harness.getViewport();

    // Commit frame t=10s before annotations arrive -> cloned & deferred, NOT painted yet.
    const frame10 = createMockVideoFrame();
    const event10 = makeCompressedVideoEvent("/cam0", 10);
    act(() => {
      harness.syncCoordinator.emitCommit({
        commitId: 1,
        epoch: 1,
        targetTimeNs: 10_000_000_000n,
        isPlaying: true,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: frame10,
              frameSeq: 1,
              event: event10,
              receiveTimeNs: 10_000_000_000n,
              mediaTimeNs: 10_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    expect(viewport.presentFrame).not.toHaveBeenCalled();
    expect(frame10.clone).toHaveBeenCalledTimes(1);
    const clone10 = frame10.clones[0]!;
    expect(clone10.close).not.toHaveBeenCalled();

    // Commit frame t=11s before t=10s annotations arrive -> t=10s clone MUST be closed immediately.
    const frame11 = createMockVideoFrame();
    const event11 = makeCompressedVideoEvent("/cam0", 11);
    act(() => {
      harness.syncCoordinator.emitCommit({
        commitId: 2,
        epoch: 1,
        targetTimeNs: 11_000_000_000n,
        isPlaying: true,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: frame11,
              frameSeq: 2,
              event: event11,
              receiveTimeNs: 11_000_000_000n,
              mediaTimeNs: 11_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    expect(clone10.close).toHaveBeenCalledTimes(1);
    expect(frame11.clone).toHaveBeenCalledTimes(1);
    const clone11 = frame11.clones[0]!;
    expect(viewport.presentFrame).not.toHaveBeenCalled();

    // Matching annotation at t=11s arrives -> deferred clone11 is presented with borrowed: false!
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({
          topics: [
            { name: "/cam0", schemaName: "foxglove.CompressedVideo" },
            { name: "/cam0/annotations", schemaName: "foxglove.ImageAnnotations" },
            { name: "/other/annotations", schemaName: "foxglove.ImageAnnotations" },
          ],
          currentTimeSec: 11,
          messages: [
            {
              topic: "/cam0/annotations",
              schemaName: "foxglove.ImageAnnotations",
              receiveTime: { sec: 11, nsec: 0 },
              sizeInBytes: 64,
              message: {
                circles: [
                  {
                    timestamp: { sec: 11, nsec: 0 },
                    position: { x: 100, y: 120 },
                    diameter: 20,
                    thickness: 2,
                    outline_color: { r: 1, g: 0, b: 0, a: 1 },
                    fill_color: { r: 0, g: 0, b: 0, a: 0 },
                  },
                ],
                points: [],
                texts: [],
              },
            },
          ],
        }),
      });
    });

    expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
    expect(viewport.lastInput).toEqual(
      expect.objectContaining({ kind: "video-frame", frame: clone11, borrowed: false }),
    );
    expect(viewport.setAnnotations).toHaveBeenCalled();

    // Unmatched frame t=12s followed by unmount closes its clone without leaking.
    const frame12 = createMockVideoFrame();
    act(() => {
      harness.syncCoordinator.emitCommit({
        commitId: 3,
        epoch: 1,
        targetTimeNs: 12_000_000_000n,
        isPlaying: true,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: frame12,
              frameSeq: 3,
              event: makeCompressedVideoEvent("/cam0", 12),
              receiveTimeNs: 12_000_000_000n,
              mediaTimeNs: 12_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });
    const clone12 = frame12.clones[0]!;
    expect(clone12.close).not.toHaveBeenCalled();
    harness.unmount();
    expect(clone12.close).toHaveBeenCalledTimes(1);
    (console.warn as jest.Mock).mockClear();
  });

  it("publishes SettingsTree with conditional raw-image colorMode fields, prefix-sorted annotations, and preserves sibling config keys", () => {
    const siblingConfig = {
      cameraState: { distance: 15 },
      topics: { "/lidar": { visible: false } },
      imageMode: { imageTopic: "/cam0" },
    };
    const harness = setupHarness({
      config: siblingConfig,
      topics: [
        { name: "/cam0", schemaName: "foxglove.CompressedVideo" },
        { name: "/raw_cam", schemaName: "sensor_msgs/Image" },
        { name: "/other/ann", schemaName: "foxglove.ImageAnnotations" },
        { name: "/cam0/ann", schemaName: "foxglove.ImageAnnotations" },
      ],
    });

    const updateTreeMock = harness.updateSettingsTree;
    const latestTreeCall = updateTreeMock.mock.calls.at(-1)!;
    const tree = latestTreeCall[1] as {
      enableFilter: boolean;
      actionHandler: (action: unknown) => void;
      nodes: {
        imageMode: { fields: Record<string, unknown> };
        imageAnnotations: { children: Record<string, unknown> };
      };
    };

    expect(tree.enableFilter).toBe(true);
    expect(tree.nodes.imageMode.fields.colorMode).toBeUndefined();
    expect(Object.keys(tree.nodes.imageAnnotations.children)).toEqual(["/cam0/ann", "/other/ann"]);

    // Updating rotation preserves untouched sibling keys (cameraState, topics).
    act(() => {
      tree.actionHandler({
        action: "update",
        payload: { path: ["imageMode", "rotation"], value: 90, input: "toggle" },
      });
    });
    expect(harness.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        cameraState: { distance: 15 },
        topics: { "/lidar": { visible: false } },
        imageMode: expect.objectContaining({ imageTopic: "/cam0", rotation: 90 }),
      }),
    );

    // Switching to RawImage topic enables colorModeSettingsFields.
    harness.rerenderPanel({
      config: { ...siblingConfig, imageMode: { imageTopic: "/raw_cam" } },
    });
    const rawTree = updateTreeMock.mock.calls.at(-1)![1] as {
      nodes: { imageMode: { fields: Record<string, unknown> } };
    };
    expect(rawTree.nodes.imageMode.fields.colorMode).toBeDefined();
  });

  it("handles drag-and-drop for image topics (replace) and annotation topics (add)", () => {
    const harness = setupHarness({
      config: { cameraState: { distance: 10 }, imageMode: { imageTopic: "/cam0" } },
    });
    const dropConfig = harness.getDropConfig()!;
    expect(dropConfig).toBeDefined();

    expect(
      dropConfig.getDropStatus([
        {
          path: "/cam1",
          rootSchemaName: "foxglove.CompressedVideo",
          isTopic: true,
          isLeaf: false,
          topicName: "/cam1",
        },
      ]),
    ).toEqual({ canDrop: true, effect: "replace" });

    expect(
      dropConfig.getDropStatus([
        {
          path: "/cam0/annotations",
          rootSchemaName: "foxglove.ImageAnnotations",
          isTopic: true,
          isLeaf: false,
          topicName: "/cam0/annotations",
        },
      ]),
    ).toEqual({ canDrop: true, effect: "add" });

    expect(
      dropConfig.getDropStatus([
        {
          path: "/imu",
          rootSchemaName: "sensor_msgs/Imu",
          isTopic: true,
          isLeaf: false,
          topicName: "/imu",
        },
      ]),
    ).toEqual({ canDrop: false });

    act(() => {
      dropConfig.handleDrop([
        {
          path: "/cam1",
          rootSchemaName: "foxglove.CompressedVideo",
          isTopic: true,
          isLeaf: false,
          topicName: "/cam1",
        },
        {
          path: "/cam0/annotations",
          rootSchemaName: "foxglove.ImageAnnotations",
          isTopic: true,
          isLeaf: false,
          topicName: "/cam0/annotations",
        },
      ]);
    });

    expect(harness.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        cameraState: { distance: 10 },
        imageMode: expect.objectContaining({
          imageTopic: "/cam1",
          annotations: { "/cam0/annotations": { visible: true } },
        }),
      }),
    );
  });

  it("downloads the displayed source directly while paused or playing", async () => {
    const onDownloadImage = jest.fn();
    const harness = setupHarness({ onDownloadImage });
    const viewport = harness.getViewport();

    // Initially disabled before any frame is displayed.
    expect(latestContextMenuGetItems!()[0]!.disabled).toBe(true);

    // Pause and present frame at timestamp 123.456.
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 123, isPlaying: false }),
      });
      const liveFrame = createMockVideoFrame();
      harness.syncCoordinator.emitCommit({
        commitId: 1,
        epoch: 1,
        targetTimeNs: 123_000_000_456n,
        isPlaying: false,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: liveFrame,
              frameSeq: 1,
              event: makeCompressedVideoEvent("/cam0", 123, 456),
              receiveTimeNs: 123_000_000_456n,
              mediaTimeNs: 123_000_000_456n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    const download = async () => {
      const item = latestContextMenuGetItems!()[0]!;
      expect(item.disabled).toBe(false);
      await act(async () => {
        await item.onclick!();
      });
    };
    await download();
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 124, isPlaying: true }),
      });
    });
    await download();
    expect(onDownloadImage).toHaveBeenCalledWith(expect.any(Blob), "cam0-123-456");
    expect(harness.logEvent).toHaveBeenCalledWith(AppEvent.IMAGE_DOWNLOAD);
    expect(viewport.exportPngBlob).toHaveBeenCalledTimes(2);
    expect(harness.syncCoordinator.requestFullResSnapshot).not.toHaveBeenCalled();
    expect(onDownloadImage).toHaveBeenCalledTimes(2);
  });

  it("registers with SyncPresentationCoordinator even when isTopicManaged() is initially false on mount and supports hover Interactions", () => {
    const harness = setupHarness({ initiallyManaged: false });
    const viewport = harness.getViewport();

    // Parent MessagePipelineProvider attaches AFTER child FastImagePanel mounts:
    // participant MUST already be registered on mount even though isTopicManaged() was false!
    expect(harness.syncCoordinator.registerParticipant).toHaveBeenCalledWith(
      "Image!test",
      "/cam0",
      expect.objectContaining({ mode: "imperative" }),
    );

    // Once parent attaches (with ZERO React re-renders of FastImagePanel!), synchronized commits work.
    harness.syncCoordinator.isTopicManaged.mockReturnValue(true);
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 15, isPlaying: false }),
      });
      harness.syncCoordinator.emitCommit({
        commitId: 9,
        epoch: 1,
        targetTimeNs: 15_000_000_000n,
        isPlaying: false,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: createMockVideoFrame(),
              frameSeq: 9,
              event: makeCompressedVideoEvent("/cam0", 15),
              receiveTimeNs: 15_000_000_000n,
              mediaTimeNs: 15_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    expect(viewport.presentFrame).toHaveBeenCalled();

    // Hovering panel root reveals <Interactions /> inside a pointer-events: auto container.
    expect(screen.queryByRole("button", { name: "Inspect objects" })).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId("panel-root"));
    const inspectBtn = screen.getByRole("button", { name: "Inspect objects" });
    expect(inspectBtn).toBeTruthy();
    expect(inspectBtn.closest("[style*='pointer-events: auto']")).toBeTruthy();
  });

  it("publishes SegmentationPanelBridge sources, blocks capture across seek, encodes paused frames synchronously, and dispatches wheel/mouseDown on canvas", () => {
    let publishedSources: SegmentationRendererSources | undefined;
    const unpublish = jest.fn();
    const notifyFrame = jest.fn();
    const covers = createSegmentationPanelBridge({
      maskOverlay: createSegmentationMaskOverlay(),
      maskPlanes: { get: () => ({}) as never, dispose: () => {} },
    });
    const bridge = {
      publish: jest.fn((sources: SegmentationRendererSources) => {
        publishedSources = sources;
        return unpublish;
      }),
      notifyFrame,
      coverPanel: covers.coverPanel,
      overlayCovers: covers.overlayCovers,
      subscribeOverlayCovers: covers.subscribeOverlayCovers,
      maskOverlay: {
        get: () => undefined,
        set: jest.fn(),
        invalidate: jest.fn(),
        subscribe: jest.fn(() => () => {}),
      },
    } as unknown as SegmentationPanelBridge;

    const harness = setupHarness({ segmentation: bridge });
    const viewport = harness.getViewport();
    expect(publishedSources).toBeDefined();

    // Cached frames delegates synchronously to syncCoordinator.cachedFrames.
    const cachedEv = makeCompressedVideoEvent("/cam0", 5);
    harness.syncCoordinator.cached.push(cachedEv);
    expect(publishedSources!.cachedFrames()).toEqual([cachedEv]);

    // Pause and present frame -> notifyFrame fires and imageMetadata returns fresh decodedIdentity.
    const displayedFrame = createMockVideoFrame();
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 10, isPlaying: false }),
      });
      harness.syncCoordinator.emitCommit({
        commitId: 1,
        epoch: 1,
        targetTimeNs: 10_000_000_000n,
        isPlaying: false,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              frame: displayedFrame,
              frameSeq: 1,
              event: makeCompressedVideoEvent("/cam0", 10),
              receiveTimeNs: 10_000_000_000n,
              mediaTimeNs: 10_000_000_000n,
              reorderedTargetNs: 10_000_000_000n,
              skewMs: 0,
            },
          ],
        ]),
      });
    });

    expect(notifyFrame).toHaveBeenCalled();
    const img = publishedSources!.image();
    expect(img).toBeDefined();
    expect(img!.topic).toBe("/cam0");

    expect(viewport.lastInput).toMatchObject({ borrowed: true, frame: displayedFrame });
    expect(img!.encodeImageUrl()).toBe("data:image/png;base64,TEST");
    expect(img!.encodeImageUrl()).toBe("data:image/png;base64,TEST");
    expect(viewport.encodeDataUrlSync).toHaveBeenCalledTimes(1);

    expect(publishedSources!.isReorderedFrame?.(10_000_000_000n, 10_000_000_000n)).toBe(true);
    expect(publishedSources!.isReorderedFrame?.(9_000_000_000n, 10_000_000_000n)).toBe(false);
    harness.syncCoordinator.setEpoch(2);
    expect(publishedSources!.isReorderedFrame?.(10_000_000_000n, 10_000_000_000n)).toBe(false);

    // Zero-sized canvas suppresses metadata.
    viewport.canvas.width = 0;
    expect(publishedSources!.imageMetadata()).toBeUndefined();
    viewport.canvas.width = 640;
    expect(publishedSources!.imageMetadata()).toBeDefined();

    // Seek invalidates capture until next frame paints.
    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 20, lastSeekTime: 1, isPlaying: false }),
      });
    });
    expect(viewport.invalidateForSeek).toHaveBeenCalledTimes(1);
    expect(publishedSources!.imageMetadata()).toBeUndefined();

    // viewControls.wheel and mouseDown dispatch on viewport.getCanvasElement().
    const wheelListener = jest.fn();
    const mouseDownListener = jest.fn();
    viewport.canvas.addEventListener("wheel", wheelListener);
    viewport.canvas.addEventListener("mousedown", mouseDownListener);
    publishedSources!.viewControls.wheel(new WheelEvent("wheel", { deltaY: -10 }));
    publishedSources!.viewControls.mouseDown(
      new MouseEvent("mousedown", { clientX: 50, clientY: 50 }),
    );
    expect(wheelListener).toHaveBeenCalledTimes(1);
    expect(mouseDownListener).toHaveBeenCalledTimes(1);

    // The editor reads whether the view is zoomed; while its overlay covers the panel, the
    // overlay draws the reset button and the panel's own (unclickable under it) is left out.
    viewport.modified = true;
    expect(publishedSources!.viewControls.hasModifiedView()).toBe(true);
    act(() => {
      viewport.callbacks.onViewModifiedChange?.(true);
    });
    expect(screen.getByTestId("reset-view")).toBeTruthy();
    const participant = harness.syncCoordinator.registerParticipant.mock.calls.at(-1)?.[2];
    expect(participant?.preferReceiveTime?.()).toBe(false);
    let uncover = () => {};
    act(() => {
      uncover = bridge.coverPanel();
    });
    expect(participant?.preferReceiveTime?.()).toBe(true);
    expect(screen.queryByTestId("reset-view")).toBeNull();
    act(() => {
      uncover();
    });
    expect(participant?.preferReceiveTime?.()).toBe(false);
    expect(screen.getByTestId("reset-view")).toBeTruthy();

    harness.unmount();
    expect(unpublish).toHaveBeenCalledTimes(1);
  });

  it("decodes non-managed RawImage messages and enforces foxgloveConfigVersion <= 1", async () => {
    const harness = setupHarness({
      config: { imageMode: { imageTopic: "/raw_cam" } },
      topics: [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }],
    });
    const viewport = harness.getViewport();

    await act(async () => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({
          topics: [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }],
          messages: [
            {
              topic: "/raw_cam",
              schemaName: "sensor_msgs/Image",
              receiveTime: { sec: 5, nsec: 0 },
              sizeInBytes: 12,
              message: {
                header: { seq: 1, stamp: { sec: 5, nsec: 0 }, frame_id: "cam0" },
                height: 2,
                width: 2,
                encoding: "rgb8",
                is_bigendian: 0,
                step: 6,
                data: new Uint8Array(12).fill(255),
              },
            },
          ],
        }),
      });
      await Promise.resolve();
    });

    expect(viewport.presentFrame).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "image-data", width: 2, height: 2 }),
      expect.objectContaining({ topic: "/raw_cam" }),
    );

    // Clicking reset view when viewport reports modified view works.
    act(() => {
      viewport.callbacks.onViewModifiedChange?.(true);
    });
    fireEvent.click(screen.getByTestId("reset-view"));
    expect(viewport.resetView).toHaveBeenCalledTimes(1);

    // Config version > 1 renders PanelConfigVersionError.
    harness.rerenderPanel({
      config: { foxgloveConfigVersion: 2, imageMode: { imageTopic: "/raw_cam" } },
    });
    expect(screen.queryByTestId("image-topic-frequency")).toBeNull();
  });

  it("falls back seamlessly to activeData.currentTime when presentedTimeStore is absent on ContextInternal", () => {
    const bareStore = createStore<MessagePipelineInternalState>(
      () =>
        ({
          public: {
            playerState: makePlayerState({ currentTimeSec: 77 }),
          },
        }) as unknown as MessagePipelineInternalState,
    );

    const observed: Array<{ sec: number; nsec: number } | undefined> = [];
    const { result } = renderHook(
      () => ({
        time: usePresentedTime(),
        getTime: usePresentedTimeGetter(),
        subscribe: usePresentedTimeSubscribe(),
      }),
      {
        wrapper: ({ children }) => (
          <PanelStateContextProvider>
            <ContextInternal.Provider value={bareStore}>{children}</ContextInternal.Provider>
          </PanelStateContextProvider>
        ),
      },
    );

    expect(result.current.time).toEqual({ sec: 77, nsec: 0 });
    expect(result.current.getTime()).toEqual({ sec: 77, nsec: 0 });

    const unsub = result.current.subscribe((t) => {
      observed.push(t);
    });
    act(() => {
      bareStore.setState({
        public: {
          ...bareStore.getState().public,
          playerState: makePlayerState({ currentTimeSec: 78 }),
        },
      });
    });
    expect(result.current.time).toEqual({ sec: 78, nsec: 0 });
    expect(observed).toEqual([{ sec: 78, nsec: 0 }]);
    unsub();
  });

  it("does not invalidate or clear an already-painted post-seek imperative frame when lastSeekTime arrives later", () => {
    jest.useFakeTimers();
    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/cam0" } },
      });
      const viewport = harness.getViewport();

      // Seek advances coordinator epoch to 2 and paints the post-seek frame BEFORE PlayerState's
      // debounced lastSeekTime update arrives.
      harness.syncCoordinator.setEpoch(2);
      const frame = createMockVideoFrame();
      const event = makeCompressedVideoEvent("/cam0", 12);
      act(() => {
        harness.syncCoordinator.emitCommit({
          commitId: 10,
          epoch: 2,
          targetTimeNs: 12_000_000_000n,
          isPlaying: false,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "ready",
                frame,
                event,
                frameSeq: 10,
                receiveTimeNs: 12_000_000_000n,
                mediaTimeNs: 12_000_000_000n,
                skewMs: 0,
              },
            ],
          ]),
        });
      });
      viewport.invalidateForSeek.mockClear();
      viewport.clearDisplay.mockClear();

      // Now the debounced PlayerState carrying the new lastSeekTime arrives.
      act(() => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({ currentTimeSec: 12, isPlaying: false, lastSeekTime: 123 }),
        });
      });

      expect(viewport.invalidateForSeek).not.toHaveBeenCalled();
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(viewport.clearDisplay).not.toHaveBeenCalled();
      expect(viewport.getDisplayedMetadata()?.topic).toBe("/cam0");
    } finally {
      jest.useRealTimers();
    }
  });

  it("bypasses React commits on steady imperative synced playback ticks while preserving pauseFrame & retained-participant fallbacks", async () => {
    const player = new FakePlayer();
    let attachedBridge: SyncPresentationCoordinator | undefined;
    Object.assign(player, {
      setPlaybackSyncBridge: jest.fn((bridge: SyncPresentationCoordinator | undefined) => {
        attachedBridge = bridge;
        return bridge != undefined;
      }),
    });

    const selectIsPlaying = (ctx: MessagePipelineContext) =>
      ctx.playerState.activeData?.isPlaying === true;
    const selectFirstMsgTopic = (ctx: MessagePipelineContext) =>
      ctx.playerState.activeData?.messages[0]?.topic;

    let stableConsumerRenders = 0;
    let volatileConsumerRenders = 0;
    let resumePauseFrame: (() => void) | undefined;
    let armPauseFrameOnNextLayout = false;
    let capturedCoordinator: SyncPresentationCoordinator | undefined;

    function TestTree() {
      capturedCoordinator = useContext(SyncPresentationContext);
      const isPlaying = useMessagePipeline(selectIsPlaying);
      stableConsumerRenders++;
      return (
        <div data-playing={String(isPlaying)}>
          <VolatileConsumer />
        </div>
      );
    }

    function VolatileConsumer() {
      const firstTopic = useMessagePipeline(selectFirstMsgTopic);
      const pauseFrame = useMessagePipeline((ctx) => ctx.pauseFrame);
      volatileConsumerRenders++;
      useLayoutEffect(() => {
        if (armPauseFrameOnNextLayout) {
          armPauseFrameOnNextLayout = false;
          resumePauseFrame = pauseFrame("test-extension");
        }
      });
      return <span data-topic={firstTopic ?? ""} />;
    }

    let providerCommits = 0;
    render(
      <MockS3FileServiceContextProvider>
        <MockUrdfStorageContextProvider>
          <MockCurrentLayoutProvider>
            <Profiler
              id="pipeline-root"
              onRender={() => {
                providerCommits++;
              }}
            >
              <MessagePipelineProvider player={player}>
                <TestTree />
              </MessagePipelineProvider>
            </Profiler>
          </MockCurrentLayoutProvider>
        </MockUrdfStorageContextProvider>
      </MockS3FileServiceContextProvider>,
    );

    expect(attachedBridge).toBeDefined();
    expect(capturedCoordinator).toBe(attachedBridge);
    const coordinator = attachedBridge!;

    const isActiveSpy = jest.spyOn(coordinator, "isActive").mockReturnValue(true);
    let retainedParticipants = false;
    Object.assign(coordinator, {
      hasRetainedParticipants: jest.fn(() => retainedParticipants),
    });

    const pendingSettlements = new Map<number, () => void>();
    const onDispatchedSpy = jest
      .spyOn(coordinator, "onPlayerStateDispatched")
      .mockImplementation(() => {});
    const awaitSettledSpy = jest
      .spyOn(coordinator, "awaitCommitSettled")
      .mockImplementation(async (commitId: number) => {
        await new Promise<void>((resolve) => {
          pendingSettlements.set(commitId, resolve);
        });
      });

    const makePlayingState = (
      sec: number,
      commitId: number,
      messages: MessageEvent[] = [],
    ): PlayerState => ({
      presence: PlayerPresence.PRESENT,
      progress: {},
      capabilities: [PlayerCapabilities.playbackControl],
      profile: "ros2",
      playerId: "p-fast",
      activeData: {
        messages,
        totalBytesReceived: sec * 100,
        currentTime: { sec, nsec: 0 },
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 100, nsec: 0 },
        isPlaying: true,
        repeatEnabled: false,
        speed: 4,
        lastSeekTime: 0,
        presentationCommitId: commitId,
        topics: [{ name: "/cam0", schemaName: "foxglove.CompressedVideo" }],
        topicStats: new Map(),
        datatypes: new Map(),
      },
    });

    // Warm-up tick 1 transitions isPlaying false -> true (commits once via <MessagePipelineRenderDone />).
    let p1!: Promise<void>;
    act(() => {
      p1 = player.emit(makePlayingState(1, 1));
    });
    await Promise.resolve();
    pendingSettlements.get(1)?.();
    await p1;

    // Tick 2 clears renderDone fn -> undefined on the leaf component once.
    let p2!: Promise<void>;
    act(() => {
      p2 = player.emit(makePlayingState(2, 2));
    });
    await Promise.resolve();
    pendingSettlements.get(2)?.();
    await p2;

    // Steady-state playback: 10 consecutive ticks MUST cause ZERO React commits!
    const commitsBefore = providerCommits;
    const stableBefore = stableConsumerRenders;
    const volatileBefore = volatileConsumerRenders;

    for (let i = 3; i <= 12; i++) {
      let resolved = false;
      const emitPromise = player.emit(makePlayingState(i, i)).then(() => {
        resolved = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      // Must still await coordinator.awaitCommitSettled(commitId)!
      expect(resolved).toBe(false);
      expect(onDispatchedSpy).toHaveBeenCalledWith(i);
      expect(awaitSettledSpy).toHaveBeenCalledWith(i);

      pendingSettlements.get(i)?.();
      await emitPromise;
      expect(resolved).toBe(true);
    }

    expect(providerCommits).toBe(commitsBefore);
    expect(stableConsumerRenders).toBe(stableBefore);
    expect(volatileConsumerRenders).toBe(volatileBefore);

    // Fallback 1: when a React consumer's selected slice DOES change and calls pauseFrame in
    // useLayoutEffect, listener() MUST wait for both pauseFrame release and awaitCommitSettled.
    armPauseFrameOnNextLayout = true;
    let fallbackResolved = false;
    let emitFallbackPromise!: Promise<void>;
    act(() => {
      emitFallbackPromise = player
        .emit(makePlayingState(13, 13, [makeCompressedVideoEvent("/cam0", 13)]))
        .then(() => {
          fallbackResolved = true;
        });
    });
    await Promise.resolve();
    expect(volatileConsumerRenders).toBe(volatileBefore + 1);
    expect(resumePauseFrame).toBeDefined();

    // Settling the rAF commit alone must NOT resolve while pauseFrame is still held.
    pendingSettlements.get(13)?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(fallbackResolved).toBe(false);

    // Releasing pauseFrame resolves listener().
    resumePauseFrame?.();
    await emitFallbackPromise;
    expect(fallbackResolved).toBe(true);

    // Fallback 2: when hasRetainedParticipants() is true, renderDone routes via React leaf.
    retainedParticipants = true;
    const commitsBeforeRetained = providerCommits;
    let pRetained!: Promise<void>;
    act(() => {
      pRetained = player.emit(makePlayingState(14, 14));
    });
    await Promise.resolve();
    pendingSettlements.get(14)?.();
    await pRetained;
    expect(providerCommits).toBeGreaterThan(commitsBeforeRetained);
    // MessagePipelineProvider's stable children STILL did not re-render!
    expect(stableConsumerRenders).toBe(stableBefore);

    isActiveSpy.mockRestore();
    onDispatchedSpy.mockRestore();
    awaitSettledSpy.mockRestore();
  });

  it("does not re-render useAutoDisconnection consumers on playback ticks while presence is unchanged", () => {
    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: undefined,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });
    const confirm = jest.fn(async () => "ok" as const);
    let renderCount = 0;

    function Probe() {
      renderCount++;
      useAutoDisconnection({
        confirm,
        foregroundTimeout: 60_000,
        backgroundTimeout: 60_000,
        disableTimeout: true,
      });
      return <div />;
    }

    render(
      <ContextInternal.Provider value={store}>
        <Probe />
      </ContextInternal.Provider>,
    );

    // First PRESENT tick updates presence NOT_PRESENT -> PRESENT.
    act(() => {
      store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 1 }),
      });
    });
    const rendersAfterPresent = renderCount;

    // 10 subsequent playback ticks with unchanged PRESENT presence MUST cause 0 re-renders.
    for (let sec = 2; sec <= 11; sec++) {
      act(() => {
        store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({ currentTimeSec: sec }),
        });
      });
    }
    expect(renderCount).toBe(rendersAfterPresent);
    store.getState().syncCoordinator?.dispose();
  });

  it("contains unsupported ROS RawImage encoding errors inside panel LayerErrors without breaking MessagePipeline dispatch", async () => {
    const harness = setupHarness({
      config: { imageMode: { imageTopic: "/raw_cam" } },
      topics: [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }],
    });
    const viewport = harness.getViewport();

    // Dispatch an unsupported encoding ("rgb16") — MUST NOT throw out of dispatch().
    await act(async () => {
      expect(() => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            topics: [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }],
            messages: [
              {
                topic: "/raw_cam",
                schemaName: "sensor_msgs/Image",
                receiveTime: { sec: 1, nsec: 0 },
                sizeInBytes: 24,
                message: {
                  header: { seq: 1, stamp: { sec: 1, nsec: 0 }, frame_id: "cam0" },
                  height: 2,
                  width: 2,
                  encoding: "rgb16",
                  is_bigendian: 0,
                  step: 12,
                  data: new Uint8Array(24),
                },
              },
            ],
          }),
        });
      }).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
    });

    const errTree = harness.updateSettingsTree.mock.calls.at(-1)![1] as SettingsTree;
    expect(errTree.nodes.imageMode?.fields?.imageTopic?.error).toContain("Error decoding image");
    expect(viewport.presentFrame).not.toHaveBeenCalled();

    // Subsequent valid rgb8 frame succeeds and clears the panel error.
    await act(async () => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({
          currentTimeSec: 2,
          topics: [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }],
          messages: [
            {
              topic: "/raw_cam",
              schemaName: "sensor_msgs/Image",
              receiveTime: { sec: 2, nsec: 0 },
              sizeInBytes: 12,
              message: {
                header: { seq: 2, stamp: { sec: 2, nsec: 0 }, frame_id: "cam0" },
                height: 2,
                width: 2,
                encoding: "rgb8",
                is_bigendian: 0,
                step: 6,
                data: new Uint8Array(12).fill(128),
              },
            },
          ],
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
    const clearedTree = harness.updateSettingsTree.mock.calls.at(-1)![1] as SettingsTree;
    expect(clearedTree.nodes.imageMode?.fields?.imageTopic?.error).toBeUndefined();
    (console.warn as jest.Mock).mockClear();
  });

  it("coalesces burst JPEG CompressedImage frames via single-flight scheduler without freezing under slow decode", async () => {
    const resolvers: Array<(bitmap: ImageBitmap) => void> = [];
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    decodeMock.mockReset();
    decodeMock.mockImplementation(
      async () =>
        await new Promise<ImageBitmap>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/jpeg_cam" } },
        topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
      });
      const viewport = harness.getViewport();

      const emitJpeg = (sec: number) => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: sec,
            topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
            messages: [
              {
                topic: "/jpeg_cam",
                schemaName: "foxglove.CompressedImage",
                receiveTime: { sec, nsec: 0 },
                sizeInBytes: 4,
                message: {
                  timestamp: { sec, nsec: 0 },
                  frame_id: "cam0",
                  data: new Uint8Array([0xff, 0xd8, 0xff, sec]),
                  format: "jpeg",
                },
              },
            ],
          }),
        });
      };

      // Frame 1 starts decoding; while slow, Frames 2, 3, and 4 arrive in a rapid burst.
      await act(async () => {
        emitJpeg(1);
        await Promise.resolve();
      });
      expect(decodeMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        emitJpeg(2);
        emitJpeg(3);
        emitJpeg(4);
        await Promise.resolve();
      });
      // Single-flight: STILL only 1 concurrent decode in flight (never spawns 4!).
      expect(decodeMock).toHaveBeenCalledTimes(1);

      // Resolve Frame 1: MUST paint Frame 1 (NOT dropped!) and immediately drain latest Frame 4.
      const close1 = jest.fn();
      const bmp1 = { width: 320, height: 240, close: close1 } as unknown as ImageBitmap;
      await act(async () => {
        resolvers[0]!(bmp1);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(close1).not.toHaveBeenCalled();
      expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", bitmap: bmp1 }),
        expect.objectContaining({ receiveTime: { sec: 1, nsec: 0 } }),
      );
      expect(decodeMock).toHaveBeenCalledTimes(2);

      // Resolve coalesced Frame 4 (skipped intermediate Frames 2 & 3).
      const close4 = jest.fn();
      const bmp4 = { width: 320, height: 240, close: close4 } as unknown as ImageBitmap;
      await act(async () => {
        resolvers[1]!(bmp4);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(close4).not.toHaveBeenCalled();
      expect(viewport.presentFrame).toHaveBeenCalledTimes(2);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", bitmap: bmp4 }),
        expect.objectContaining({ receiveTime: { sec: 4, nsec: 0 } }),
      );
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("discards stale in-flight JPEG bitmap when switching to another camera topic (Codex #4801293086)", async () => {
    let resolveStaleJpeg!: (bitmap: ImageBitmap) => void;
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    decodeMock.mockReset();
    decodeMock.mockImplementation(
      async () =>
        await new Promise<ImageBitmap>((resolve) => {
          resolveStaleJpeg = resolve;
        }),
    );

    try {
      const topics: Topic[] = [
        { name: "/jpeg_a", schemaName: "foxglove.CompressedImage" },
        { name: "/raw_b", schemaName: "sensor_msgs/Image" },
      ];
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/jpeg_a" } },
        topics,
      });
      const viewport = harness.getViewport();

      // Start an in-flight JPEG decode on /jpeg_a.
      await act(async () => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 1,
            topics,
            messages: [
              {
                topic: "/jpeg_a",
                schemaName: "foxglove.CompressedImage",
                receiveTime: { sec: 1, nsec: 0 },
                sizeInBytes: 4,
                message: {
                  timestamp: { sec: 1, nsec: 0 },
                  frame_id: "cam_a",
                  data: new Uint8Array([1, 2, 3, 4]),
                  format: "jpeg",
                },
              },
            ],
          }),
        });
        await Promise.resolve();
      });
      expect(decodeMock).toHaveBeenCalledTimes(1);

      // Switch panel to /raw_b and render a /raw_b frame BEFORE /jpeg_a's decode resolves.
      harness.rerenderPanel({ config: { imageMode: { imageTopic: "/raw_b" } } });
      await act(async () => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 2,
            topics,
            messages: [
              {
                topic: "/raw_b",
                schemaName: "sensor_msgs/Image",
                receiveTime: { sec: 2, nsec: 0 },
                sizeInBytes: 12,
                message: {
                  header: { seq: 1, stamp: { sec: 2, nsec: 0 }, frame_id: "cam_b" },
                  height: 2,
                  width: 2,
                  encoding: "rgb8",
                  is_bigendian: 0,
                  step: 6,
                  data: new Uint8Array(12).fill(200),
                },
              },
            ],
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "image-data" }),
        expect.objectContaining({ topic: "/raw_b" }),
      );

      // Now /jpeg_a's slow decode finally resolves: MUST close stale bitmap and NEVER overwrite /raw_b!
      const closeStale = jest.fn();
      const staleBitmap = { width: 640, height: 480, close: closeStale } as unknown as ImageBitmap;
      await act(async () => {
        resolveStaleJpeg(staleBitmap);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closeStale).toHaveBeenCalledTimes(1);
      expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
      expect(viewport.getDisplayedMetadata()?.topic).toBe("/raw_b");
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("retains hydrated cached RawImage on a second paused panel mount (Codex #4801293079)", async () => {
    const sharedStore = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: undefined,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });
    const topics: Topic[] = [{ name: "/raw_cam", schemaName: "sensor_msgs/Image" }];

    // Panel 1 is already subscribed and received a paused RawImage frame.
    sharedStore
      .getState()
      .public.setSubscriptions("Image!first", [{ topic: "/raw_cam", preloadType: "partial" }]);
    sharedStore.getState().dispatch({
      type: "update-player-state",
      playerState: makePlayerState({
        isPlaying: false,
        currentTimeSec: 5,
        topics,
        messages: [
          {
            topic: "/raw_cam",
            schemaName: "sensor_msgs/Image",
            receiveTime: { sec: 5, nsec: 0 },
            sizeInBytes: 12,
            message: {
              header: { seq: 1, stamp: { sec: 5, nsec: 0 }, frame_id: "cam0" },
              height: 2,
              width: 2,
              encoding: "rgb8",
              is_bigendian: 0,
              step: 6,
              data: new Uint8Array(12).fill(99),
            },
          },
        ],
      }),
    });

    // Mount Panel 2 on the same already-subscribed topic while paused (no new PlayerState emitted).
    let harness!: ReturnType<typeof setupHarness>;
    await act(async () => {
      harness = setupHarness({
        existingStore: sharedStore,
        panelId: "Image!second",
        config: { imageMode: { imageTopic: "/raw_cam" } },
        topics,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const viewport = harness.getViewport();
    expect(viewport.presentFrame).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "image-data", width: 2, height: 2 }),
      expect.objectContaining({ topic: "/raw_cam" }),
    );
    expect(viewport.clearDisplay).not.toHaveBeenCalled();
    expect(viewport.getDisplayedMetadata()?.topic).toBe("/raw_cam");
    sharedStore.getState().syncCoordinator?.dispose();
  });

  it("exposes full 6-section SettingsTree parity, 3D drag-and-drop, and escalation triggers without subscribing 3D topics prematurely", () => {
    const onRequestThreeDeeEscalation = jest.fn();
    const topics: Topic[] = [
      { name: "/cam0", schemaName: "foxglove.CompressedVideo" },
      { name: "/cam0/info", schemaName: "sensor_msgs/CameraInfo" },
      { name: "/cam0/annotations", schemaName: "foxglove.ImageAnnotations" },
      { name: "/lidar", schemaName: "sensor_msgs/PointCloud2" },
      { name: "/markers", schemaName: "visualization_msgs/MarkerArray" },
      { name: "/robot_description", schemaName: "std_msgs/String" },
    ];
    const harness = setupHarness({
      config: { imageMode: { imageTopic: "/cam0", calibrationTopic: "/cam0/info" } },
      topics,
      onRequestThreeDeeEscalation,
    });

    // 3D topics must NOT be subscribed while staying on FastImagePanel.
    const subscribedTopics = harness.store.getState().public.subscriptions.map((s) => s.topic);
    expect(subscribedTopics).toEqual(["/cam0", "/cam0/info"]);

    const tree = harness.updateSettingsTree.mock.calls.at(-1)![1] as SettingsTree;
    expect(Object.keys(tree.nodes)).toEqual([
      "imageMode",
      "scene",
      "imageAnnotations",
      "transforms",
      "topics",
      "layers",
    ]);
    expect(tree.nodes.scene?.defaultExpansionState).toBe("collapsed");
    expect(tree.nodes.topics?.children?.["/lidar"]).toBeDefined();
    expect(tree.nodes.topics?.children?.["/markers"]).toBeDefined();
    expect(tree.nodes.topics?.children?.["/robot_description"]).toBeDefined();

    // 1. Scene backgroundColor + enableStats + reset-scene
    tree.actionHandler({
      action: "update",
      payload: { path: ["scene", "backgroundColor"], input: "rgb", value: "#112233" },
    });
    expect(
      (harness.saveConfig.mock.calls.at(-1)![0] as { scene?: { backgroundColor?: string } }).scene
        ?.backgroundColor,
    ).toBe("#112233");

    tree.actionHandler({
      action: "update",
      payload: { path: ["scene", "enableStats"], input: "boolean", value: true },
    });
    expect(
      (harness.saveConfig.mock.calls.at(-1)![0] as { scene?: { enableStats?: boolean } }).scene
        ?.enableStats,
    ).toBe(true);

    tree.actionHandler({
      action: "perform-node-action",
      payload: { id: "reset-scene", path: ["scene"] },
    });
    expect((harness.saveConfig.mock.calls.at(-1)![0] as { scene?: unknown }).scene).toEqual({});

    // 2. Transforms show-all & settings on calibrated panel request escalation
    tree.actionHandler({
      action: "perform-node-action",
      payload: { id: "show-all", path: ["transforms"] },
    });
    expect(onRequestThreeDeeEscalation).toHaveBeenCalledTimes(1);

    tree.actionHandler({
      action: "update",
      payload: { path: ["transforms", "settings", "showLabel"], input: "boolean", value: false },
    });
    expect(onRequestThreeDeeEscalation).toHaveBeenCalledTimes(2);

    // 3. Toggling a 3D topic writes config.topics["/lidar"].visible = true
    tree.actionHandler({
      action: "update",
      payload: { path: ["topics", "/lidar", "visible"], input: "boolean", value: true },
    });
    expect(
      (
        harness.saveConfig.mock.calls.at(-1)![0] as {
          topics?: Record<string, { visible?: boolean }>;
        }
      ).topics?.["/lidar"]?.visible,
    ).toBe(true);

    // 4. Adding Grid and URDF custom layers writes exact layer config entries
    tree.actionHandler({
      action: "perform-node-action",
      payload: { id: "foxglove.Grid", path: ["layers"] },
    });
    const gridLayers = (
      harness.saveConfig.mock.calls.at(-1)![0] as {
        layers?: Record<string, { layerId?: string }>;
      }
    ).layers!;
    expect(Object.values(gridLayers).some((l) => l.layerId === "foxglove.Grid")).toBe(true);

    tree.actionHandler({
      action: "perform-node-action",
      payload: { id: "foxglove.Urdf", path: ["layers"] },
    });
    const urdfLayers = (
      harness.saveConfig.mock.calls.at(-1)![0] as {
        layers?: Record<string, { layerId?: string }>;
      }
    ).layers!;
    expect(Object.values(urdfLayers).some((l) => l.layerId === "foxglove.Urdf")).toBe(true);

    // 5. Dropping a 3D PointCloud2 topic returns add & marks visible: true
    const dropConfig = harness.getDropConfig()!;
    expect(
      dropConfig.getDropStatus([
        {
          path: "/lidar",
          rootSchemaName: "sensor_msgs/PointCloud2",
          isTopic: true,
          isLeaf: false,
          topicName: "/lidar",
        },
      ]),
    ).toEqual({ canDrop: true, effect: "add" });
    dropConfig.handleDrop([
      {
        path: "/lidar",
        rootSchemaName: "sensor_msgs/PointCloud2",
        isTopic: true,
        isLeaf: false,
        topicName: "/lidar",
      },
    ]);
    expect(
      (
        harness.saveConfig.mock.calls.at(-1)![0] as {
          topics?: Record<string, { visible?: boolean }>;
        }
      ).topics?.["/lidar"]?.visible,
    ).toBe(true);

    // 6. Without calibrationTopic, visible 3D topic displays calibration-required error
    harness.rerenderPanel({
      config: { imageMode: { imageTopic: "/cam0" }, topics: { "/lidar": { visible: true } } },
    });
    const uncalibratedTree = harness.updateSettingsTree.mock.calls.at(-1)![1] as SettingsTree;
    expect(uncalibratedTree.nodes.topics?.children?.["/lidar"]?.error).toBe(
      "Camera calibration information is required to display 3D topics",
    );
    (console.warn as jest.Mock).mockClear();
  });

  it("sets and clears SELECTED_ID_VARIABLE on annotation selection/deselection without clobbering on mount, and re-decodes paused RawImage on colorMode change", async () => {
    const setGlobalVariables = jest.fn();
    const layoutContextValue = {
      addLayoutStateListener: jest.fn(),
      removeLayoutStateListener: jest.fn(),
      addSelectedPanelIdsListener: jest.fn(),
      removeSelectedPanelIdsListener: jest.fn(),
      getSelectedPanelIds: jest.fn(() => []),
      setSelectedPanelIds: jest.fn(),
      actions: {
        setGlobalVariables,
        getCurrentLayoutState: jest.fn(() => ({ selectedLayout: undefined })),
      },
    } as unknown as React.ContextType<typeof CurrentLayoutContext>;

    const topics: Topic[] = [{ name: "/depth", schemaName: "sensor_msgs/Image" }];
    const store = createMessagePipelineStore({
      promisesToWaitForRef: { current: [] },
      initialPlayer: undefined,
      urdfStorage: {} as IUrdfStorage,
      s3FileService: {} as S3FileService,
    });
    store.getState().dispatch({
      type: "update-player-state",
      playerState: makePlayerState({ isPlaying: false, topics }),
    });

    const appConfig: IAppConfiguration = {
      get: () => undefined,
      set: async () => {},
      addChangeListener: jest.fn(),
      removeChangeListener: jest.fn(),
    };
    let createdViewport: FakeViewport | undefined;
    const createViewport: FastImagePanelProps["createViewport"] = (cbs) => {
      createdViewport = new FakeViewport(cbs ?? {});
      return createdViewport;
    };
    const renderTree = (cfg: Record<string, unknown>) => (
      <ThemeProvider isDark>
        <AppConfigurationContext.Provider value={appConfig}>
          <CurrentLayoutContext.Provider value={layoutContextValue}>
            <SnackbarProvider>
              <ContextInternal.Provider value={store}>
                <PanelStateContextProvider>
                  <PanelContext.Provider
                    value={{
                      type: "Image",
                      id: "Image!sel",
                      title: "Image",
                      config: cfg,
                      saveConfig: jest.fn(),
                      updatePanelConfigs: jest.fn(),
                      openSiblingPanel: jest.fn(),
                      replacePanel: jest.fn(),
                      enterFullscreen: jest.fn(),
                      exitFullscreen: jest.fn(),
                      isFullscreen: false,
                      hasFullscreenDescendant: false,
                      setHasFullscreenDescendant: jest.fn(),
                      setMessagePathDropConfig: jest.fn(),
                    }}
                  >
                    <FastImagePanel
                      config={cfg}
                      saveConfig={jest.fn()}
                      createViewport={createViewport}
                    />
                  </PanelContext.Provider>
                </PanelStateContextProvider>
              </ContextInternal.Provider>
            </SnackbarProvider>
          </CurrentLayoutContext.Provider>
        </AppConfigurationContext.Provider>
      </ThemeProvider>
    );

    const { rerender } = render(
      renderTree({ imageMode: { imageTopic: "/depth", colorMode: "gradient" } }),
    );
    // Must NOT clobber global variable on initial mount.
    expect(setGlobalVariables).not.toHaveBeenCalled();

    // Selecting an annotation sets selected_id; deselecting clears it to undefined.
    act(() => {
      createdViewport!.callbacks.onPickAnnotation?.(
        [
          {
            topic: "/cam0/annotations",
            annotation: {
              type: "circle",
              stamp: { sec: 1, nsec: 0 },
              position: { x: 10, y: 10 },
              radius: 5,
              thickness: 1,
              outlineColor: { r: 1, g: 0, b: 0, a: 1 },
              fillColor: undefined,
              style: "circle",
            },
            details: { id: 42 },
            originalMessage: {
              topic: "/cam0/annotations",
              schemaName: "foxglove.ImageAnnotations",
              receiveTime: { sec: 1, nsec: 0 },
              sizeInBytes: 10,
              message: { id: 42 } as unknown as PickedAnnotation2D["originalMessage"]["message"],
            },
          } as unknown as PickedAnnotation2D,
        ],
        { clientX: 10, clientY: 10 },
      );
    });
    expect(setGlobalVariables).toHaveBeenLastCalledWith({ selected_id: 42 });

    act(() => {
      createdViewport!.callbacks.onPickAnnotation?.([], { clientX: 20, clientY: 20 });
    });
    expect(setGlobalVariables).toHaveBeenLastCalledWith({ selected_id: undefined });

    // Deliver paused 16UC1 RawImage, then update colorMap while paused -> re-decodes safely!
    await act(async () => {
      store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({
          isPlaying: false,
          topics,
          messages: [
            {
              topic: "/depth",
              schemaName: "sensor_msgs/Image",
              receiveTime: { sec: 3, nsec: 0 },
              sizeInBytes: 8,
              message: {
                header: { seq: 1, stamp: { sec: 3, nsec: 0 }, frame_id: "depth" },
                height: 2,
                width: 2,
                encoding: "16UC1",
                is_bigendian: 0,
                step: 4,
                data: new Uint8Array([0, 1, 0, 2, 0, 3, 0, 4]),
              },
            },
          ],
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdViewport!.presentFrame).toHaveBeenCalledTimes(1);

    // Changing rotation alone does NOT trigger redundant RawImage re-decode.
    await act(async () => {
      rerender(
        renderTree({ imageMode: { imageTopic: "/depth", colorMode: "gradient", rotation: 90 } }),
      );
      await Promise.resolve();
    });
    expect(createdViewport!.presentFrame).toHaveBeenCalledTimes(1);

    // Changing colorMode/colorMap DOES re-decode the paused RawImage cleanly.
    await act(async () => {
      rerender(
        renderTree({
          imageMode: {
            imageTopic: "/depth",
            colorMode: "colormap",
            colorMap: "turbo",
            rotation: 90,
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdViewport!.presentFrame).toHaveBeenCalledTimes(2);
    store.getState().syncCoordinator?.dispose();
  });

  it("hits DecodedImageBitmapCache in O(1) on paused CompressedImage rewind/re-watch without re-decoding", async () => {
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    decodeMock.mockReset();
    const bitmaps = new Map<number, ImageBitmap>();
    decodeMock.mockImplementation(async (img) => {
      const id = img.data[3] ?? 0;
      const bmp = { width: 320, height: 240, close: jest.fn() } as unknown as ImageBitmap;
      bitmaps.set(id, bmp);
      return bmp;
    });

    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/jpeg_cam" } },
        topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
      });
      const viewport = harness.getViewport();

      const jpeg = (sec: number, id: number) => ({
        timestamp: { sec, nsec: 0 },
        frame_id: "cam0",
        data: new Uint8Array([0xff, 0xd8, 0xff, id]),
        format: "jpeg",
      });
      const first = jpeg(1, 1);
      const emitJpeg = (sec: number, message = sec === 1 ? first : jpeg(sec, sec)) => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: sec,
            isPlaying: false,
            topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
            messages: [
              {
                topic: "/jpeg_cam",
                schemaName: "foxglove.CompressedImage",
                receiveTime: { sec, nsec: 0 },
                sizeInBytes: 4,
                message,
              },
            ],
          }),
        });
      };

      await act(async () => {
        emitJpeg(1);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        emitJpeg(2);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(decodeMock).toHaveBeenCalledTimes(2);

      // Rewind back to t=1 while paused -> MUST hit DecodedImageBitmapCache with 0 additional decodes!
      await act(async () => {
        emitJpeg(1);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(decodeMock).toHaveBeenCalledTimes(2);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", bitmap: bitmaps.get(1) }),
        expect.objectContaining({ receiveTime: { sec: 1, nsec: 0 } }),
      );

      // A second message at the same receive time must replace the displayed pixels.
      await act(async () => {
        emitJpeg(1, jpeg(1, 3));
      });
      expect(decodeMock).toHaveBeenCalledTimes(3);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", bitmap: bitmaps.get(3) }),
        expect.objectContaining({ receiveTime: { sec: 1, nsec: 0 } }),
      );
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("inserts 0 entries into DecodedImageBitmapCache during active playback and evicts unpinned paused bitmaps immediately on startPlayback", async () => {
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    decodeMock.mockReset();
    const closeSpies = new Map<number, jest.Mock>();
    decodeMock.mockImplementation(async (img) => {
      const id = img.data[3] ?? 0;
      const close = jest.fn();
      closeSpies.set(id, close);
      return { width: 320, height: 240, close };
    });

    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/jpeg_cam" } },
        topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
      });
      const cache = getSharedDecodedImageBitmapCache();

      const emitJpeg = (sec: number, mode: "playing" | "paused") => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: sec,
            isPlaying: mode === "playing",
            topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
            messages: [
              {
                topic: "/jpeg_cam",
                schemaName: "foxglove.CompressedImage",
                receiveTime: { sec, nsec: 0 },
                sizeInBytes: 4,
                message: {
                  timestamp: { sec, nsec: 0 },
                  frame_id: "cam0",
                  data: new Uint8Array([0xff, 0xd8, 0xff, sec]),
                  format: "jpeg",
                },
              },
            ],
          }),
        });
      };

      // Active playback: 0 entries inserted into DecodedImageBitmapCache!
      await act(async () => {
        emitJpeg(1, "playing");
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        emitJpeg(2, "playing");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cache.getStats().size).toBe(0);

      // Paused stepping: frames ARE cached (t=3 unpinned once t=4 is displayed & pinned).
      await act(async () => {
        emitJpeg(3, "paused");
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        emitJpeg(4, "paused");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cache.getStats().size).toBe(2);
      expect(closeSpies.get(3)).not.toHaveBeenCalled();

      // Transitioning paused -> playing immediately evicts unpinned paused entry (t=3)!
      act(() => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 4,
            isPlaying: true,
            topics: [{ name: "/jpeg_cam", schemaName: "foxglove.CompressedImage" }],
            messages: [],
          }),
        });
      });
      expect(closeSpies.get(3)).toHaveBeenCalledTimes(1);
      expect(cache.getStats().size).toBe(1);

      // Next playing frame (t=5) replaces pinned t=4 and drops cache size all the way to 0!
      await act(async () => {
        emitJpeg(5, "playing");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closeSpies.get(4)).toHaveBeenCalledTimes(1);
      expect(cache.getStats().size).toBe(0);
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("never blanks a managed video panel after 500ms during slow seeks or slow-camera catch-up, and shows non-blocking catching-up indicator", () => {
    jest.useFakeTimers();
    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/cam0" } },
      });
      const viewport = harness.getViewport();

      // Paint initial frame at t=10s.
      act(() => {
        harness.syncCoordinator.emitCommit({
          commitId: 1,
          epoch: 1,
          targetTimeNs: 10_000_000_000n,
          isPlaying: true,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "ready",
                frame: createMockVideoFrame(),
                frameSeq: 1,
                event: makeCompressedVideoEvent("/cam0", 10),
                receiveTimeNs: 10_000_000_000n,
                mediaTimeNs: 10_000_000_000n,
                skewMs: 0,
              },
            ],
          ]),
        });
      });
      viewport.clearDisplay.mockClear();

      // Seek fires on managed topic; even after 1500ms while waiting for a slow GOP seek,
      // the panel MUST NOT blank via REMOVE_IMAGE_TIMEOUT_MS!
      act(() => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({ currentTimeSec: 50, isPlaying: false, lastSeekTime: 99 }),
        });
        jest.advanceTimersByTime(1500);
      });
      expect(viewport.clearDisplay).not.toHaveBeenCalled();

      // Slow-camera optional isCatchingUp/lagMs metadata on decoder_stalled (independent_bounded)
      // displays ONLY the non-blocking catching-up chip (NOT a duplicate decoderStalled chip!)
      // without clearing the last causally valid frame.
      act(() => {
        harness.syncCoordinator.emitCommit({
          commitId: 2,
          epoch: 2,
          targetTimeNs: 51_000_000_000n,
          isPlaying: true,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "decoder_stalled",
                stallDurationMs: 240,
                isCatchingUp: true,
                lagMs: 240,
              } as unknown as Parameters<
                typeof harness.syncCoordinator.emitCommit
              >[0]["slots"] extends ReadonlyMap<string, infer V>
                ? V
                : never,
            ],
          ]),
        });
      });
      expect(screen.getByText("Catching up (240 ms behind)")).toBeTruthy();
      expect(screen.queryByText(/Decoding lagged/i)).toBeNull();
      expect(viewport.clearDisplay).not.toHaveBeenCalled();

      // Genuine decoder_stalled WITHOUT isCatchingUp still shows the stalled notice cleanly.
      act(() => {
        harness.syncCoordinator.emitCommit({
          commitId: 3,
          epoch: 2,
          targetTimeNs: 51_500_000_000n,
          isPlaying: true,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "decoder_stalled",
                stallDurationMs: 600,
              },
            ],
          ]),
        });
      });
      expect(screen.queryByText("Catching up (240 ms behind)")).toBeNull();
      expect(screen.getByText("Decoding lagged (-600 ms)")).toBeTruthy();

      // Once caught up, the indicator clears cleanly.
      act(() => {
        harness.syncCoordinator.emitCommit({
          commitId: 4,
          epoch: 2,
          targetTimeNs: 52_000_000_000n,
          isPlaying: true,
          borrowedFrames: true,
          slots: new Map([
            [
              "/cam0",
              {
                status: "ready",
                frame: createMockVideoFrame(),
                frameSeq: 2,
                event: makeCompressedVideoEvent("/cam0", 52),
                receiveTimeNs: 52_000_000_000n,
                mediaTimeNs: 52_000_000_000n,
                skewMs: 0,
              },
            ],
          ]),
        });
      });
      expect(screen.queryByText("Catching up (240 ms behind)")).toBeNull();
      expect(screen.queryByText(/Decoding lagged/i)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("coalesces 5x MJPEG bursts to the latest frame, aligns paint to presentedTimeStore (0 skew), and upgrades to full resolution on pause", async () => {
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    const createdCloseSpies: jest.Mock[] = [];
    decodeMock.mockReset();
    decodeMock.mockImplementation(async (_img, resizeWidth) => {
      const width = resizeWidth ?? 1920;
      const height = Math.round((width * 1080) / 1920);
      const close = jest.fn();
      createdCloseSpies.push(close);
      return { width, height, close };
    });

    const make1080pJpeg = (tag: number): Uint8Array =>
      new Uint8Array([
        0xff,
        0xd8, // SOI
        0xff,
        0xc0,
        0x00,
        0x0b,
        0x08,
        (1080 >>> 8) & 0xff,
        1080 & 0xff,
        (1920 >>> 8) & 0xff,
        1920 & 0xff,
        0x03,
        0x01,
        0x11,
        tag & 0xff,
        0xff,
        0xda,
      ]);

    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/cam4/image" } },
        topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
      });
      const viewport = harness.getViewport();

      // Simulate active mixed-codec playback where SyncPresentationCoordinator's visible clock
      // is currently at t=4s while tick k emits a 5-frame 5x MJPEG burst [t=5..9s].
      const storeSyncActiveSpy = jest
        .spyOn(harness.store.getState().syncCoordinator!, "isActive")
        .mockReturnValue(true);
      harness.store.getState().presentedTimeStore?.setState({ presentedTime: { sec: 4, nsec: 0 } });

      const burstMessages: MessageEvent[] = [5, 6, 7, 8, 9].map((sec) => ({
        topic: "/cam4/image",
        schemaName: "foxglove.CompressedImage",
        receiveTime: { sec, nsec: 0 },
        sizeInBytes: 17,
        message: {
          timestamp: { sec, nsec: 0 },
          frame_id: "cam4",
          data: make1080pJpeg(sec),
          format: "jpeg",
        },
      }));

      await act(async () => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 9,
            isPlaying: true,
            speed: 5,
            topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
            messages: burstMessages,
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Strictly ONLY the latest frame (sec=9) was decoded, using display-sized resizeWidth=640!
      expect(decodeMock).toHaveBeenCalledTimes(1);
      expect(decodeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ timestamp: { sec: 9, nsec: 0 } }),
        640,
      );

      // Because presentedTimeStore is still at sec=4 (< sec=9), sec=9 MUST be staged (NOT painted
      // early ahead of CompressedVideo peers -> 0 causal violations!).
      expect(viewport.presentFrame).not.toHaveBeenCalled();

      // Active playback MUST NOT insert new entries into DecodedImageBitmapCache (0 playback cache RAM),
      // and evictUnpinned() MUST NOT close the staged playback bitmap awaiting vsync!
      expect(getSharedDecodedImageBitmapCache().getStats().size).toBe(0);
      getSharedDecodedImageBitmapCache().evictUnpinned();
      expect(createdCloseSpies[0]).not.toHaveBeenCalled();

      // The exact instant SyncPresentationCoordinator commits sec=9 to presentedTimeStore,
      // /cam4/image blits synchronously with exact logical 1920x1080 dimensions and non-closed bitmap!
      act(() => {
        harness.store
          .getState()
          .presentedTimeStore?.setState({ presentedTime: { sec: 9, nsec: 0 } });
      });
      expect(viewport.presentFrame).toHaveBeenCalledTimes(1);
      expect(createdCloseSpies[0]).not.toHaveBeenCalled();
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", width: 1920, height: 1080 }),
        expect.objectContaining({ receiveTime: { sec: 9, nsec: 0 } }),
      );

      // Transitioning to pause upgrades the playback-scaled 640px frame to full native 1920x1080!
      await act(async () => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 9,
            isPlaying: false,
            speed: 5,
            topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
            messages: [],
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(decodeMock).toHaveBeenCalledTimes(2);
      expect(decodeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ timestamp: { sec: 9, nsec: 0 } }),
        undefined,
      );
      expect(viewport.presentFrame).toHaveBeenCalledTimes(2);
      expect(getSharedDecodedImageBitmapCache().getStats().size).toBe(1);
      storeSyncActiveSpy.mockRestore();
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("upgrades in-flight scaled frame N on pause without reverting backward to older frame N-1", async () => {
    const resolvers: Array<{
      sec: number;
      resizeWidth: number | undefined;
      resolve: (bmp: ImageBitmap) => void;
    }> = [];
    const decodeMock = decodeCompressedImageToBitmap as jest.MockedFunction<
      typeof decodeCompressedImageToBitmap
    >;
    decodeMock.mockReset();
    decodeMock.mockImplementation(
      async (img, resizeWidth) =>
        await new Promise<ImageBitmap>((resolve) => {
          const sec = "timestamp" in img ? img.timestamp.sec : img.header.stamp.sec;
          resolvers.push({ sec, resizeWidth, resolve });
        }),
    );

    const make1080pJpeg = (tag: number): Uint8Array =>
      new Uint8Array([
        0xff,
        0xd8,
        0xff,
        0xc0,
        0x00,
        0x0b,
        0x08,
        (1080 >>> 8) & 0xff,
        1080 & 0xff,
        (1920 >>> 8) & 0xff,
        1920 & 0xff,
        0x03,
        0x01,
        0x11,
        tag & 0xff,
        0xff,
        0xda,
      ]);

    try {
      const harness = setupHarness({
        config: { imageMode: { imageTopic: "/cam4/image" } },
        topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
      });
      const viewport = harness.getViewport();

      const emitPlayingFrame = (sec: number) => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: sec,
            isPlaying: true,
            speed: 5,
            topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
            messages: [
              {
                topic: "/cam4/image",
                schemaName: "foxglove.CompressedImage",
                receiveTime: { sec, nsec: 0 },
                sizeInBytes: 17,
                message: {
                  timestamp: { sec, nsec: 0 },
                  frame_id: "cam4",
                  data: make1080pJpeg(sec),
                  format: "jpeg",
                },
              },
            ],
          }),
        });
      };

      // Frame N-1 (sec=1) completes at playback-scaled 640px.
      await act(async () => {
        emitPlayingFrame(1);
        resolvers[0]!.resolve({ width: 640, height: 360, close: jest.fn() });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(resolvers[0]!.resizeWidth).toBe(640);
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", width: 1920, height: 1080 }),
        expect.objectContaining({ receiveTime: { sec: 1, nsec: 0 } }),
      );

      // Frame N (sec=2) starts decoding at 640px and is STILL IN FLIGHT when user pauses!
      await act(async () => {
        emitPlayingFrame(2);
        await Promise.resolve();
      });
      expect(resolvers).toHaveLength(2);
      expect(resolvers[1]!.sec).toBe(2);
      expect(resolvers[1]!.resizeWidth).toBe(640);

      // Pause while Frame N (sec=2) is in flight: MUST NOT enqueue stale Frame N-1 (sec=1)!
      await act(async () => {
        harness.store.getState().dispatch({
          type: "update-player-state",
          playerState: makePlayerState({
            currentTimeSec: 2,
            isPlaying: false,
            speed: 5,
            topics: [{ name: "/cam4/image", schemaName: "foxglove.CompressedImage" }],
            messages: [],
          }),
        });
        await Promise.resolve();
      });
      expect(resolvers).toHaveLength(2);

      // Frame N (sec=2) finishes scaled decode -> immediately triggers full-res upgrade of sec=2!
      await act(async () => {
        resolvers[1]!.resolve({ width: 640, height: 360, close: jest.fn() });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(resolvers).toHaveLength(3);
      expect(resolvers[2]!.sec).toBe(2);
      expect(resolvers[2]!.resizeWidth).toBeUndefined();

      await act(async () => {
        resolvers[2]!.resolve({ width: 1920, height: 1080, close: jest.fn() });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(viewport.presentFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "bitmap", width: 1920, height: 1080 }),
        expect.objectContaining({ receiveTime: { sec: 2, nsec: 0 } }),
      );
    } finally {
      const actual = jest.requireActual<typeof import("./renderables/Images/decodeImage")>(
        "./renderables/Images/decodeImage",
      );
      decodeMock.mockImplementation(actual.decodeCompressedImageToBitmap);
    }
  });

  it("presents borrowed paused micro-ring previewBitmap slots with logical dimensions and upgrades Download PNG via requestFullResSnapshot", async () => {
    const onDownloadImage = jest.fn();
    const harness = setupHarness({ onDownloadImage });
    const viewport = harness.getViewport();

    const previewClose = jest.fn();
    const previewBitmap = {
      width: 640,
      height: 360,
      close: previewClose,
    } as unknown as ImageBitmap;
    const fullResFrame = createMockVideoFrame(1920, 1080);
    const onFullResClosed = jest.fn();
    harness.syncCoordinator.requestFullResSnapshot.mockResolvedValueOnce({
      frame: fullResFrame,
      onFrameClosed: onFullResClosed,
    });

    act(() => {
      harness.store.getState().dispatch({
        type: "update-player-state",
        playerState: makePlayerState({ currentTimeSec: 12, isPlaying: false }),
      });
      harness.syncCoordinator.emitCommit({
        commitId: 5,
        epoch: 1,
        targetTimeNs: 12_000_000_000n,
        isPlaying: false,
        borrowedFrames: true,
        slots: new Map([
          [
            "/cam0",
            {
              status: "ready",
              previewBitmap,
              logicalWidth: 1920,
              logicalHeight: 1080,
              frameSeq: 5,
              event: makeCompressedVideoEvent("/cam0", 12),
              receiveTimeNs: 12_000_000_000n,
              mediaTimeNs: 12_000_000_000n,
              skewMs: 0,
            } as unknown as Parameters<
              typeof harness.syncCoordinator.emitCommit
            >[0]["slots"] extends ReadonlyMap<string, infer V>
              ? V
              : never,
          ],
        ]),
      });
    });

    expect(viewport.presentFrame).toHaveBeenLastCalledWith(
      {
        kind: "bitmap",
        bitmap: previewBitmap,
        borrowed: true,
        width: 1920,
        height: 1080,
      },
      expect.objectContaining({ topic: "/cam0" }),
    );
    expect(previewClose).not.toHaveBeenCalled();

    // Clicking Download PNG while a downscaled paused previewBitmap is displayed upgrades via requestFullResSnapshot.
    const item = latestContextMenuGetItems!()[0]!;
    await act(async () => {
      await item.onclick!();
    });
    expect(harness.syncCoordinator.requestFullResSnapshot).toHaveBeenCalledWith(
      "/cam0",
      12_000_000_000n,
    );
    expect(viewport.exportPngBlob).toHaveBeenCalledWith(fullResFrame);
    expect(fullResFrame.close).toHaveBeenCalledTimes(1);
    expect(onFullResClosed).toHaveBeenCalledTimes(1);
    expect(previewClose).not.toHaveBeenCalled();
  });
});

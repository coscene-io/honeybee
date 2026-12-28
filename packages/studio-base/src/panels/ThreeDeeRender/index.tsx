// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import {
  StrictMode,
  Suspense,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { DeepPartial } from "ts-essentials";

import { useCrash } from "@foxglove/hooks";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import { CaptureErrorBoundary } from "@foxglove/studio-base/components/CaptureErrorBoundary";
import {
  ForwardAnalyticsContextProvider,
  ForwardedAnalytics,
  useForwardAnalytics,
} from "@foxglove/studio-base/components/ForwardAnalyticsContextProvider";
import Panel from "@foxglove/studio-base/components/Panel";
import { usePanelContext } from "@foxglove/studio-base/components/PanelContext";
import {
  BuiltinPanelExtensionContext,
  PanelExtensionAdapter,
} from "@foxglove/studio-base/components/PanelExtensionAdapter";
import { mountPanel } from "@foxglove/studio-base/components/PanelExtensionAdapter/mountPanel";
import { SYNC_PLAYBACK_PIPELINE_ENABLED_DEFAULT } from "@foxglove/studio-base/constants/appSettingsDefaults";
import { INJECTED_FEATURE_KEYS, useAppContext } from "@foxglove/studio-base/context/AppContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks/useAppConfigurationValue";
import { useTopicPublishFrequencies } from "@foxglove/studio-base/hooks/useTopicPublishFrequences";
import { TestOptions } from "@foxglove/studio-base/panels/ThreeDeeRender/IRenderer";
import { reportError } from "@foxglove/studio-base/reportError";
import { useSegmentationEnabled } from "@foxglove/studio-base/segmentation/featureFlag";
import type {
  SegmentationMaskOverlaySource,
  SegmentationPanelBridge,
} from "@foxglove/studio-base/segmentation/imageSource";
import { SegmentationHostContext } from "@foxglove/studio-base/segmentation/segmentationHostContext";
import {
  PlaybackDiagnosticsContext,
  type PanelDiagnostics,
} from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  SyncPresentationContext,
  type SyncPresentationCoordinator,
} from "@foxglove/studio-base/services/videoSync";
import { SaveConfig } from "@foxglove/studio-base/types/panels";

import { FastImagePanel } from "./FastImagePanel";
import { SceneExtensionConfig } from "./SceneExtensionConfig";
import { ThreeDeeRender } from "./ThreeDeeRender";
import { TOPIC_MESSAGE_FREQUENCIES_EXTENSION_DATA_KEY } from "./topicMessageFrequencies";
import { InterfaceMode } from "./types";

type InitPanelArgs = {
  diagnostics?: PanelDiagnostics;
  syncCoordinator?: SyncPresentationCoordinator;
  panelId: string;
  crash: ReturnType<typeof useCrash>;
  forwardedAnalytics: ForwardedAnalytics;
  interfaceMode: InterfaceMode;
  testOptions: TestOptions;
  customSceneExtensions?: DeepPartial<SceneExtensionConfig>;
  /** Connects the image to the segmentation editor (feature flag on and a cloud record open). */
  segmentation?: SegmentationPanelBridge;
};

function initPanel(args: InitPanelArgs, context: BuiltinPanelExtensionContext) {
  const { crash, forwardedAnalytics, interfaceMode, testOptions, customSceneExtensions } = args;
  return mountPanel(
    context.panelElement,
    <StrictMode>
      <CaptureErrorBoundary onError={crash}>
        <ForwardAnalyticsContextProvider forwardedAnalytics={forwardedAnalytics}>
          <ThreeDeeRender
            diagnostics={args.diagnostics}
            syncCoordinator={args.syncCoordinator}
            panelId={args.panelId}
            context={context}
            interfaceMode={interfaceMode}
            testOptions={testOptions}
            customSceneExtensions={customSceneExtensions}
            segmentation={args.segmentation}
          />
        </ForwardAnalyticsContextProvider>
      </CaptureErrorBoundary>
    </StrictMode>,
  );
}

type Props = {
  config: Record<string, unknown>;
  saveConfig: SaveConfig<Record<string, unknown>>;
  onDownloadImage?: (blob: Blob, fileName: string) => void;
  debugPicking?: boolean;
};

type AdapterContentProps = Props & {
  extensionData?: Record<string, unknown>;
  interfaceMode: InterfaceMode;
  additionalToolbarIcons?: ReactNode;
  segmentation?: SegmentationPanelBridge;
};

function ThreeDeeRenderAdapterContent(props: AdapterContentProps) {
  const { interfaceMode, additionalToolbarIcons, segmentation } = props;
  const crash = useCrash();
  const session = useContext(PlaybackDiagnosticsContext);
  const syncCoordinator = useContext(SyncPresentationContext);
  const { id: panelId } = usePanelContext();
  const diagnostics = useMemo(
    () => (session ? { session, panelId } : undefined),
    [session, panelId],
  );
  const imageTopic = (props.config.imageMode as { imageTopic?: string } | undefined)?.imageTopic;
  useEffect(() => {
    if (interfaceMode === "image" && imageTopic) {
      return session?.bind(panelId, imageTopic);
    }
    return undefined;
  }, [session, panelId, interfaceMode, imageTopic]);

  const forwardedAnalytics = useForwardAnalytics();
  const { injectedFeatures } = useAppContext();
  const customSceneExtensions = useMemo(() => {
    if (injectedFeatures == undefined) {
      return undefined;
    }
    const injectedSceneExtensions =
      injectedFeatures.availableFeatures[INJECTED_FEATURE_KEYS.customSceneExtensions]
        ?.customSceneExtensions;
    return injectedSceneExtensions;
  }, [injectedFeatures]);

  const boundInitPanel = useMemo(
    () =>
      initPanel.bind(undefined, {
        diagnostics,
        syncCoordinator,
        panelId,
        crash,
        forwardedAnalytics,
        interfaceMode,
        testOptions: { onDownloadImage: props.onDownloadImage, debugPicking: props.debugPicking },
        customSceneExtensions,
        segmentation,
      }),
    [
      diagnostics,
      syncCoordinator,
      panelId,
      crash,
      forwardedAnalytics,
      interfaceMode,
      props.onDownloadImage,
      props.debugPicking,
      customSceneExtensions,
      segmentation,
    ],
  );

  return (
    <PanelExtensionAdapter
      config={props.config}
      extensionData={props.extensionData}
      highestSupportedConfigVersion={1}
      saveConfig={props.saveConfig}
      initPanel={boundInitPanel}
      additionalToolbarIcons={additionalToolbarIcons}
    />
  );
}

/**
 * Determines whether an Image panel must escalate to the full Tier-3 WebGL ThreeDeeRender
 * pipeline. By default (plain images, calibrated 2D images, 2D annotations, brightness/contrast),
 * Image panels mount the zero-React, zero-per-panel-WebGL `FastImagePanel`.
 */
export function shouldUseThreeDeeRenderer(args: {
  config: Record<string, unknown>;
  customSceneExtensions?: DeepPartial<SceneExtensionConfig>;
  hasActiveSegmentationMaskOverlay: boolean;
  forceThreeDeeOverlay?: boolean;
  debugPicking?: boolean;
}): boolean {
  const {
    config,
    customSceneExtensions,
    hasActiveSegmentationMaskOverlay,
    forceThreeDeeOverlay = false,
    debugPicking = false,
  } = args;
  if (customSceneExtensions != undefined) {
    return true;
  }
  if (hasActiveSegmentationMaskOverlay) {
    return true;
  }
  if (debugPicking) {
    return true;
  }
  const scene = config.scene as { enableStats?: boolean; debugPicking?: boolean } | undefined;
  if (scene?.enableStats === true || scene?.debugPicking === true) {
    return true;
  }
  const imageMode = config.imageMode as { calibrationTopic?: string } | undefined;
  if (imageMode?.calibrationTopic != undefined) {
    if (forceThreeDeeOverlay) {
      return true;
    }
    const topics = config.topics as Record<string, { visible?: boolean } | undefined> | undefined;
    const hasVisible3DTopic =
      topics != undefined && Object.values(topics).some((topicCfg) => topicCfg?.visible === true);
    const layers = config.layers as Record<string, unknown> | undefined;
    const hasCustomLayers = layers != undefined && Object.keys(layers).length > 0;
    const transforms = config.transforms as
      Record<string, { visible?: boolean } | undefined> | undefined;
    const hasVisibleTransforms =
      transforms != undefined && Object.values(transforms).some((tfCfg) => tfCfg?.visible === true);
    if (hasVisible3DTopic || hasCustomLayers || hasVisibleTransforms) {
      return true;
    }
  }
  return false;
}

function TierThreeImageAdapterContent(
  props: Props & {
    additionalToolbarIcons?: ReactNode;
    segmentation?: SegmentationPanelBridge;
  },
) {
  const topicMessageFrequencies = useTopicPublishFrequencies();
  const extensionData = useMemo(
    () => ({ [TOPIC_MESSAGE_FREQUENCIES_EXTENSION_DATA_KEY]: topicMessageFrequencies }),
    [topicMessageFrequencies],
  );
  return (
    <ThreeDeeRenderAdapterContent {...props} interfaceMode="image" extensionData={extensionData} />
  );
}

function hasActiveMaskOverlayForTopic(
  source: SegmentationMaskOverlaySource | undefined,
  topic: string | undefined,
  lastKnownMaskLogTimeNsRef: RefObject<string | undefined>,
): boolean {
  if (source == undefined || topic == undefined) {
    lastKnownMaskLogTimeNsRef.current = undefined;
    return false;
  }
  // O(1) hit on the previously observed masked frame (avoids scanning on every brush stroke).
  const cachedLogTimeNs = lastKnownMaskLogTimeNsRef.current;
  if (cachedLogTimeNs != undefined && source.frame(topic, cachedLogTimeNs) != undefined) {
    return true;
  }
  if (source.frame(topic, "0") != undefined) {
    lastKnownMaskLogTimeNsRef.current = "0";
    return true;
  }
  // O(1) probe on the first frame before scanning further.
  const firstFrame = source.upcoming(topic, "-1", {
    minFrames: 1,
    maxFrames: 1,
    horizonNs: 0n,
  });
  if (firstFrame.length > 0) {
    lastKnownMaskLogTimeNsRef.current = firstFrame[0]!.logTimeNs;
    return true;
  }
  const upcoming = source.upcoming(topic, "-1", {
    minFrames: 1_000_000,
    maxFrames: 1_000_000,
    horizonNs: 0n,
  });
  if (upcoming.length > 0) {
    lastKnownMaskLogTimeNsRef.current = upcoming[0]!.logTimeNs;
    return true;
  }
  lastKnownMaskLogTimeNsRef.current = undefined;
  return false;
}

function ImagePanelContent(
  props: Props & {
    additionalToolbarIcons?: ReactNode;
    segmentation?: SegmentationPanelBridge;
  },
) {
  const { injectedFeatures } = useAppContext();
  const customSceneExtensions = useMemo(() => {
    if (injectedFeatures == undefined) {
      return undefined;
    }
    return injectedFeatures.availableFeatures[INJECTED_FEATURE_KEYS.customSceneExtensions]
      ?.customSceneExtensions;
  }, [injectedFeatures]);

  const segmentation = props.segmentation;
  const imageTopic = (props.config.imageMode as { imageTopic?: string } | undefined)?.imageTopic;
  const lastKnownMaskLogTimeNsRef = useRef<string | undefined>(undefined);
  const prevTopicForMaskCacheRef = useRef<string | undefined>(imageTopic);
  if (prevTopicForMaskCacheRef.current !== imageTopic) {
    prevTopicForMaskCacheRef.current = imageTopic;
    lastKnownMaskLogTimeNsRef.current = undefined;
  }
  const subscribeMaskOverlay = useCallback(
    (onStoreChange: () => void) => segmentation?.maskOverlay.subscribe(onStoreChange) ?? (() => {}),
    [segmentation],
  );
  const getHasActiveMaskOverlay = useCallback(
    () =>
      hasActiveMaskOverlayForTopic(
        segmentation?.maskOverlay.get(),
        imageTopic,
        lastKnownMaskLogTimeNsRef,
      ),
    [imageTopic, segmentation],
  );
  const hasActiveMaskOverlay = useSyncExternalStore(
    subscribeMaskOverlay,
    getHasActiveMaskOverlay,
    () => false,
  );
  // The first masks of a window can land just as the user presses Play. Switching renderers
  // then (the fast renderer leaves, the 3D one joins and rebuilds the camera's video track)
  // holds the start of playback; wait out the first second instead.
  const drawMasksNow = useSwitchOutsidePlaybackStart({ masksWanted: hasActiveMaskOverlay });

  const [forceThreeDeeOverlay, setForceThreeDeeOverlay] = useState(false);
  const requestThreeDeeEscalation = useCallback(() => {
    setForceThreeDeeOverlay(true);
  }, []);

  const [syncPipelineSetting] = useAppConfigurationValue<boolean>(
    AppSetting.SYNC_PLAYBACK_PIPELINE_ENABLED,
  );
  const syncPipelineEnabled =
    typeof syncPipelineSetting === "boolean"
      ? syncPipelineSetting
      : SYNC_PLAYBACK_PIPELINE_ENABLED_DEFAULT;

  const escalateToThreeDee = shouldUseThreeDeeRenderer({
    config: props.config,
    customSceneExtensions,
    hasActiveSegmentationMaskOverlay: drawMasksNow,
    forceThreeDeeOverlay,
    debugPicking: props.debugPicking,
  });

  if (!syncPipelineEnabled || escalateToThreeDee) {
    return <TierThreeImageAdapterContent {...props} />;
  }

  return (
    <FastImagePanel
      config={props.config}
      saveConfig={props.saveConfig}
      onDownloadImage={props.onDownloadImage}
      additionalToolbarIcons={props.additionalToolbarIcons}
      segmentation={segmentation}
      onRequestThreeDeeEscalation={requestThreeDeeEscalation}
    />
  );
}

/** No switch to the renderer that draws masks starts this soon after playback starts. */
const PLAYBACK_START_SWITCH_HOLD_MS = 1000;

/**
 * Whether the panel may switch to the 3D renderer for `masksWanted` now. Paused, before playback
 * starts, later in playback, or once switched, the answer is `masksWanted` itself. A switch due in
 * the first second after playback starts waits until that second is over: the coordinator's
 * `getPlaybackStartedAtMs()` is set as the player starts, before `isPlaying` reaches the panels.
 */
function useSwitchOutsidePlaybackStart({ masksWanted }: { masksWanted: boolean }): boolean {
  const syncCoordinator = useContext(SyncPresentationContext);
  const [switched, setSwitched] = useState(false);
  const [recheckCount, recheck] = useState(0);
  const startedAt = syncCoordinator?.getPlaybackStartedAtMs();
  const holdMs =
    startedAt == undefined ? 0 : startedAt + PLAYBACK_START_SWITCH_HOLD_MS - performance.now();
  const switchNow = masksWanted && (switched || holdMs <= 0);
  useEffect(() => {
    if (!masksWanted) {
      setSwitched(false);
      return;
    }
    if (switchNow) {
      setSwitched(true);
      return;
    }
    if (startedAt == undefined) {
      return;
    }
    // Render again once the first second is over (or at once if it passed since this render).
    const remainingMs = startedAt + PLAYBACK_START_SWITCH_HOLD_MS - performance.now();
    const timer = setTimeout(
      () => {
        recheck((count) => count + 1);
      },
      Math.max(1, Math.ceil(remainingMs)),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [masksWanted, recheckCount, startedAt, switchNow]);
  return switchNow;
}

function ImagePanelAdapter(props: Props) {
  // Segmentation is behind a rollout flag and needs a cloud record. Otherwise the Image
  // panel is exactly the plain one: no editor, no per-frame events, no AnnotationService calls.
  const segmentation = useSegmentationEnabled();

  if (!segmentation) {
    return <ImagePanelContent {...props} />;
  }
  return <SegmentationImagePanel {...props} />;
}

// The editor is loaded only when it is used (flag on and a cloud record open), so other Image
// panels and the 3D panel never download it.
type RenderImagePanel = (extra: {
  additionalToolbarIcons?: ReactNode;
  segmentation?: SegmentationPanelBridge;
}) => React.JSX.Element;

type ImageAdapter = (props: {
  imageTopic: string | undefined;
  renderPanel: RenderImagePanel;
}) => React.JSX.Element;

const SegmentationImagePanelAdapter = lazy<ImageAdapter>(async () => {
  try {
    const { SegmentationImagePanelAdapter: Adapter } =
      await import("@foxglove/studio-base/segmentation/components/SegmentationImagePanelAdapter");
    return { default: Adapter };
  } catch (error) {
    reportError(error instanceof Error ? error : new Error(String(error)));
    return { default: ({ renderPanel }) => renderPanel({}) };
  }
});

function SegmentationImagePanel(props: Props) {
  // The workspace's extension provides the host once the editor's core has loaded.
  const host = useContext(SegmentationHostContext);
  const imageTopic = (props.config.imageMode as { imageTopic?: string } | undefined)?.imageTopic;
  const renderPanel = useCallback<RenderImagePanel>(
    ({ additionalToolbarIcons, segmentation }) => (
      <ImagePanelContent
        {...props}
        additionalToolbarIcons={additionalToolbarIcons}
        segmentation={segmentation}
      />
    ),
    [props],
  );
  const plainPanel = renderPanel({});
  if (host == undefined) {
    return plainPanel;
  }
  return (
    <Suspense fallback={plainPanel}>
      <SegmentationImagePanelAdapter imageTopic={imageTopic} renderPanel={renderPanel} />
    </Suspense>
  );
}

function ThreeDeeRenderAdapter(interfaceMode: InterfaceMode, props: Props) {
  if (interfaceMode === "image") {
    return <ImagePanelAdapter {...props} />;
  }

  return <ThreeDeeRenderAdapterContent {...props} interfaceMode={interfaceMode} />;
}

/**
 * The Image panel is a special case of the 3D panel with `interfaceMode` set to `"image"`.
 */
export const ImagePanel = Panel<Record<string, unknown>, Props>(
  Object.assign(ThreeDeeRenderAdapter.bind(undefined, "image"), {
    panelType: "Image",
    defaultConfig: {},
  }),
);

export default Panel(
  Object.assign(ThreeDeeRenderAdapter.bind(undefined, "3d"), {
    panelType: "3D",
    defaultConfig: {},
  }),
);

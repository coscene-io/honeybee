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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { DeepPartial } from "ts-essentials";

import { useCrash } from "@foxglove/hooks";
import type { Subscription } from "@foxglove/studio";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import { CaptureErrorBoundary } from "@foxglove/studio-base/components/CaptureErrorBoundary";
import {
  ForwardAnalyticsContextProvider,
  ForwardedAnalytics,
  useForwardAnalytics,
} from "@foxglove/studio-base/components/ForwardAnalyticsContextProvider";
import {
  useMessagePipeline,
  useMessagePipelineGetter,
} from "@foxglove/studio-base/components/MessagePipeline";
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
import { createStagedSegmentationBridge } from "@foxglove/studio-base/panels/ThreeDeeRender/stagedSegmentationBridge";
import { PlayerPresence } from "@foxglove/studio-base/players/types";
import { reportError } from "@foxglove/studio-base/reportError";
import {
  fastImageMaskOverlayEnabled,
  subscribeFastImageMaskOverlay,
} from "@foxglove/studio-base/segmentation/fastImageMaskSetting";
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
  const [fastImageMaskSetting] = useAppConfigurationValue<boolean>(
    AppSetting.FASTIMAGE_MASK_OVERLAY,
  );
  // Explicitly on: masks stay in FastImage. Unset stays the 3D-renderer switch. A same-document
  // toggle (window.__setFastImageMaskOverlay) re-renders without a reload.
  const drawMasksOnFastImage = useSyncExternalStore(
    subscribeFastImageMaskOverlay,
    () => fastImageMaskOverlayEnabled(fastImageMaskSetting),
    () => false,
  );
  const lastKnownMaskLogTimeNsRef = useRef<string | undefined>(undefined);
  const prevTopicForMaskCacheRef = useRef<string | undefined>(imageTopic);
  if (prevTopicForMaskCacheRef.current !== imageTopic) {
    prevTopicForMaskCacheRef.current = imageTopic;
    lastKnownMaskLogTimeNsRef.current = undefined;
  }
  const subscribeMaskOverlay = useCallback(
    (onStoreChange: () => void) => {
      // While FastImage draws the masks there is nothing to switch, and a document update must
      // not re-render this panel (that would drop the zero-React fast path).
      if (drawMasksOnFastImage) {
        return () => {};
      }
      return segmentation?.maskOverlay.subscribe(onStoreChange) ?? (() => {});
    },
    [drawMasksOnFastImage, segmentation],
  );
  // Masks on screen, or expected on this camera (its timeline shows annotations): the renderer
  // that draws them starts while they load instead of after the first one arrives.
  const getMasksWanted = useCallback(() => {
    if (drawMasksOnFastImage) {
      return false;
    }
    const source = segmentation?.maskOverlay.get();
    return (
      hasActiveMaskOverlayForTopic(source, imageTopic, lastKnownMaskLogTimeNsRef) ||
      (imageTopic != undefined && source?.expects?.(imageTopic) === true)
    );
  }, [drawMasksOnFastImage, imageTopic, segmentation]);
  const masksWanted = useSyncExternalStore(subscribeMaskOverlay, getMasksWanted, () => false);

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

  // Masks aside, does this panel need the 3D renderer?
  const escalateToThreeDee = shouldUseThreeDeeRenderer({
    config: props.config,
    customSceneExtensions,
    hasActiveSegmentationMaskOverlay: false,
    forceThreeDeeOverlay,
    debugPicking: props.debugPicking,
  });

  if (!syncPipelineEnabled || escalateToThreeDee) {
    return <TierThreeImageAdapterContent {...props} />;
  }

  const fastPanel = (
    <FastImagePanel
      config={props.config}
      saveConfig={props.saveConfig}
      onDownloadImage={props.onDownloadImage}
      additionalToolbarIcons={props.additionalToolbarIcons}
      segmentation={segmentation}
      onRequestThreeDeeEscalation={requestThreeDeeEscalation}
      drawSegmentationMasks={drawMasksOnFastImage}
    />
  );
  // Masks are not a reason to leave FastImage while the flag is on, so there is no renderer
  // handoff and this panel stays an imperative participant.
  if (segmentation == undefined || drawMasksOnFastImage) {
    return fastPanel;
  }
  return (
    <StagedImagePanel
      panelProps={props}
      segmentation={segmentation}
      masksWanted={masksWanted}
      fastPanel={fastPanel}
    />
  );
}

const STAGE_STYLE: CSSProperties = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  width: "100%",
  height: "100%",
  overflow: "hidden",
};

type PanelContentProps = Props & {
  additionalToolbarIcons?: ReactNode;
  segmentation?: SegmentationPanelBridge;
};

/**
 * The Image panel of a camera whose masks are wanted: the 3D renderer, which draws them. It
 * replaces the fast renderer as soon as masks are expected, before any has loaded, so its start
 * overlaps their loading. Until it has drawn its first picture, the last picture the fast renderer
 * showed stays in place instead of an empty panel.
 *
 * The two renderers are not mounted together: both subscribe to the player under the panel's id.
 */
function StagedImagePanel({
  panelProps,
  segmentation,
  masksWanted,
  fastPanel,
}: {
  panelProps: PanelContentProps;
  segmentation: SegmentationPanelBridge;
  masksWanted: boolean;
  fastPanel: React.JSX.Element;
}): React.JSX.Element {
  const hadFastRendererRef = useRef(false);
  const switchNow = useSwitchOutsidePlaybackStart({ masksWanted });
  if (!switchNow) {
    hadFastRendererRef.current = true;
    return fastPanel;
  }
  return (
    <MaskImagePanel
      panelProps={panelProps}
      segmentation={segmentation}
      handoff={hadFastRendererRef.current}
    />
  );
}

/** No renderer switch starts this soon after playback starts. */
const PLAYBACK_START_SWITCH_HOLD_MS = 1000;

/**
 * Whether the panel may switch to the renderer that draws masks now. The 3D renderer takes part
 * in every synchronized commit, which waits for it to be ready; joining just as playback starts
 * holds those first commits while the player is still filling its buffers, and the start can stall
 * for seconds (or, rarely, not recover). A switch due in the first second after playback starts
 * therefore waits until that second is over. Paused, before playback starts, later in playback, or
 * once switched, the answer is immediate.
 */
function useSwitchOutsidePlaybackStart({ masksWanted }: { masksWanted: boolean }): boolean {
  const syncCoordinator = useContext(SyncPresentationContext);
  // Buffering or an in-flight seek backfill also holds a switch: the new renderer would join
  // while the player refills or while cached frames still belong to the pre-seek position.
  const holdForPlayer = useMessagePipeline(
    (state) =>
      state.playerState.presence === PlayerPresence.BUFFERING ||
      state.playerState.activeData?.acceptedSeek?.backfillPending === true,
  );
  const [switched, setSwitched] = useState(false);
  const [recheckCount, recheck] = useState(0);
  const startedAt = syncCoordinator?.getPlaybackStartedAtMs();
  const holdMs =
    startedAt == undefined ? 0 : startedAt + PLAYBACK_START_SWITCH_HOLD_MS - performance.now();
  const switchNow = masksWanted && (switched || (holdMs <= 0 && !holdForPlayer));
  useEffect(() => {
    if (!masksWanted) {
      setSwitched(false);
      return;
    }
    if (switchNow) {
      setSwitched(true);
      return;
    }
    if (startedAt == undefined || holdForPlayer) {
      // Waiting on player buffering/seek-backfill: the presence/seek change renders this again.
      return;
    }
    // If the deadline passed between render and this effect we still need one recheck.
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
  }, [holdForPlayer, masksWanted, recheckCount, startedAt, switchNow]);
  return switchNow;
}

/** The picture on screen and where it is, read from the renderer that is still mounted. */
type ShownPicture = {
  bounds: DOMRectReadOnly;
  canvas?: HTMLCanvasElement;
  url?: string;
};
function disposeShownPicture(picture: ShownPicture | undefined): void {
  if (picture?.canvas != undefined) {
    picture.canvas.width = 0;
    picture.canvas.height = 0;
  }
}
function captureShownPicture(segmentation: SegmentationPanelBridge): ShownPicture | undefined {
  const sources = segmentation.sources();
  if (sources == undefined) {
    return undefined;
  }
  try {
    const bounds = sources.bounds();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return undefined;
    }
    // What is on the canvas, whether or not the renderer still holds the frame it came from.
    if (sources.snapshot != undefined) {
      // A renderer can decline a snapshot when its pixels belong to an old seek.
      const canvas = sources.snapshot();
      return canvas == undefined ? undefined : { bounds, canvas };
    }
    if (sources.imageMetadata() == undefined) {
      return undefined;
    }
    const url = sources.image()?.encodeImageUrl() ?? "";
    return url !== "" ? { bounds, url } : undefined;
  } catch {
    return undefined;
  }
}

function ShownPictureCover({
  picture,
  placement,
}: {
  picture: ShownPicture;
  placement: CSSProperties;
}): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(ReactNull);
  useLayoutEffect(() => {
    const host = hostRef.current;
    const canvas = picture.canvas;
    if (!host || !canvas) {
      return;
    }
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    host.appendChild(canvas);
    return () => {
      canvas.remove();
    };
  }, [picture]);
  const style: CSSProperties = { position: "absolute", ...placement, pointerEvents: "none" };
  if (picture.canvas) {
    return <div ref={hostRef} style={style} data-testid="staged-image-picture" />;
  }
  return (
    <img
      src={picture.url}
      alt=""
      data-testid="staged-image-picture"
      style={{ ...style, objectFit: "contain" }}
    />
  );
}

/** How long a paused switch waits for the 3D renderer's first frame before asking for it again. */
const RENDERER_FIRST_FRAME_RETRY_MS = 2500;

/** Longest the camera's video track is held for a renderer that has not drawn yet. */
const RENDERER_HANDOFF_TIMEOUT_MS = 15_000;

/**
 * Keeps the camera's data flowing while the 3D renderer takes over from the fast one. The fast
 * renderer drops its player subscription and leaves the video-sync coordinator as it unmounts;
 * the 3D renderer subscribes and joins only once it has started. In between, the player would see
 * the camera's topics go and come back, and the coordinator would dispose the camera's video track
 * and build it again: playback of every camera then stalls until data is read and a keyframe
 * decoded again, and every camera's picture is dropped and recovered. A stand-in holds both, from
 * before the fast renderer leaves (a layout effect, ahead of its passive cleanup) until the 3D
 * renderer has both drawn its first picture and subscribed to the camera.
 */
function useRendererHandoff(
  panelProps: PanelContentProps,
  segmentation: SegmentationPanelBridge,
  {
    handoff,
    ready,
    subscriptions,
  }: {
    handoff: boolean;
    ready: boolean;
    subscriptions: readonly Subscription[];
  },
): void {
  const syncCoordinator = useContext(SyncPresentationContext);
  const getMessagePipeline = useMessagePipelineGetter();
  const { id: panelId } = usePanelContext();
  const imageMode = panelProps.config.imageMode as
    | {
        imageTopic?: string;
        calibrationTopic?: string;
      }
    | undefined;
  const imageTopic = imageMode?.imageTopic;
  const calibrationTopic = imageMode?.calibrationTopic;
  const releaseRef = useRef<(() => void) | undefined>(undefined);
  // Once the 3D renderer is ready (or if it mounted directly without replacing a fast renderer),
  // later topic/calibration edits must not re-acquire a stand-in.
  const handoffDoneRef = useRef(!handoff);
  useLayoutEffect(() => {
    if (!handoff || handoffDoneRef.current || imageTopic == undefined) {
      return;
    }
    const holderId = `${panelId}\u0000renderer-handoff`;
    // Exactly the fast renderer's set, which it offers while still mounted: a topic it did not
    // have, or one missing, changes the player's topics and makes it read everything again.
    const offered = segmentation.sources()?.subscriptions?.();
    const topics =
      offered ??
      [imageTopic, ...(calibrationTopic != undefined ? [calibrationTopic] : [])].map((topic) => ({
        topic,
        preloadType: "partial" as const,
      }));
    getMessagePipeline().setSubscriptions(holderId, topics);
    const holdsTrack = syncCoordinator?.getManagedVideoTopics().has(imageTopic) === true;
    if (holdsTrack) {
      syncCoordinator.registerParticipant(holderId, imageTopic, {
        mode: "imperative",
        handoff: "hold",
        diagnosticsPanelId: panelId,
        onImperativeCommit: () => {
          // Holds the track only; the 3D renderer presents the frames.
        },
      });
    }
    let held = true;
    const release = () => {
      if (!held) {
        return;
      }
      held = false;
      getMessagePipeline().setSubscriptions(holderId, []);
      if (holdsTrack) {
        syncCoordinator.unregisterParticipant(holderId, imageTopic);
      }
    };
    releaseRef.current = release;
    const timeout = setTimeout(release, RENDERER_HANDOFF_TIMEOUT_MS);
    return () => {
      clearTimeout(timeout);
      release();
      if (releaseRef.current === release) {
        releaseRef.current = undefined;
      }
    };
  }, [
    calibrationTopic,
    getMessagePipeline,
    handoff,
    imageTopic,
    panelId,
    segmentation,
    syncCoordinator,
  ]);
  const subscribed = subscriptions.some((sub) => sub.topic === imageTopic);
  useEffect(() => {
    if (ready) {
      handoffDoneRef.current = true;
      // The held track can draw a cached frame before context.subscribe runs. An early
      // release would drop the topic, seek every camera and lock playback during backfill.
      if (subscribed) {
        releaseRef.current?.();
      }
    }
  }, [ready, subscribed]);
  useEffect(() => {
    if (ready || !handoff || imageTopic == undefined) {
      return;
    }
    // Paused, the 3D renderer takes its first frame from the held track. If that track has no
    // frame to hand over, nothing else will read one, as the player's topics did not change: ask
    // the coordinator to re-deliver or recover this camera alone (IterablePlayer ignores same-time
    // seeks), falling back to seekPlayback only for unmanaged topics.
    const { playerId, activeData } = getMessagePipeline().playerState;
    const lastSeekTime = activeData?.lastSeekTime;
    const epoch = syncCoordinator?.getEpoch();
    const timer = setTimeout(() => {
      const pipeline = getMessagePipeline();
      const data = pipeline.playerState.activeData;
      if (
        data == undefined ||
        data.isPlaying ||
        pipeline.playerState.playerId !== playerId ||
        pipeline.playerState.presence === PlayerPresence.BUFFERING ||
        data.acceptedSeek?.backfillPending === true ||
        data.lastSeekTime !== lastSeekTime ||
        syncCoordinator?.getEpoch() !== epoch
      ) {
        return;
      }
      if (syncCoordinator?.retryPausedTopic(imageTopic) === true) {
        return;
      }
      pipeline.seekPlayback?.(data.currentTime);
    }, RENDERER_FIRST_FRAME_RETRY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [getMessagePipeline, handoff, imageTopic, ready, syncCoordinator]);
}

function MaskImagePanel({
  panelProps,
  segmentation,
  handoff,
}: {
  panelProps: PanelContentProps;
  segmentation: SegmentationPanelBridge;
  handoff: boolean;
}): React.JSX.Element {
  // Read while rendering the switch, before the fast renderer unmounts and withdraws it.
  const [shownPicture, setShownPicture] = useState<ShownPicture | undefined>(() =>
    handoff ? captureShownPicture(segmentation) : undefined,
  );
  const shownPictureRef = useRef(shownPicture);
  shownPictureRef.current = shownPicture;
  const [ready, setReady] = useState(false);
  const [subscriptions, setSubscriptions] = useState<readonly Subscription[]>([]);
  const lastSeekTime = useMessagePipeline((state) => state.playerState.activeData?.lastSeekTime);
  const initialSeekTimeRef = useRef(lastSeekTime);
  const staged = useMemo(
    () =>
      createStagedSegmentationBridge(
        handoff ? { ...segmentation, onSubscriptions: setSubscriptions } : segmentation,
        () => {
          setReady(true);
        },
      ),
    [handoff, segmentation],
  );
  useRendererHandoff(panelProps, segmentation, { handoff, ready, subscriptions });
  // Release the snapshot canvas as soon as the 3D renderer draws, or if a seek moves away from
  // the picture's timestamp before it does (never show a pre-seek frame after seeking).
  useEffect(() => {
    if (shownPicture == undefined) {
      return;
    }
    if (ready || lastSeekTime !== initialSeekTimeRef.current) {
      disposeShownPicture(shownPicture);
      setShownPicture(undefined);
    }
  }, [lastSeekTime, ready, shownPicture]);
  useEffect(
    () => () => {
      disposeShownPicture(shownPictureRef.current);
    },
    [],
  );
  const stageRef = useRef<HTMLDivElement>(ReactNull);
  const [placement, setPlacement] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (shownPicture == undefined || stage == undefined) {
      return;
    }
    const rect = stage.getBoundingClientRect();
    setPlacement({
      left: shownPicture.bounds.left - rect.left,
      top: shownPicture.bounds.top - rect.top,
      width: shownPicture.bounds.width,
      height: shownPicture.bounds.height,
    });
  }, [shownPicture]);
  return (
    <div ref={stageRef} style={STAGE_STYLE} data-testid="staged-image-panel">
      <TierThreeImageAdapterContent {...panelProps} segmentation={staged} />
      {!ready &&
        lastSeekTime === initialSeekTimeRef.current &&
        shownPicture != undefined &&
        placement != undefined && (
          <ShownPictureCover picture={shownPicture} placement={placement} />
        )}
    </div>
  );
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

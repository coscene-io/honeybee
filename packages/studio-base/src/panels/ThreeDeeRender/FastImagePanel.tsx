// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { Button, Chip, Menu, MenuItem, Paper, useTheme } from "@mui/material";
import i18n, { t } from "i18next";
import * as _ from "lodash-es";
import { useSnackbar } from "notistack";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import tc from "tinycolor2";
import { makeStyles } from "tss-react/mui";
import { v4 as uuidv4 } from "uuid";
import { createStore, useStore } from "zustand";

import { filterMap } from "@foxglove/den/collection";
import { PinholeCameraModel } from "@foxglove/den/image";
import Logger from "@foxglove/log";
import { fromMillis, subtract as subtractTimes, toNanoSec } from "@foxglove/rostime";
import type {
  CompressedImage,
  ImageAnnotations as FoxgloveImageAnnotations,
  RawImage,
} from "@foxglove/schemas";
import type {
  Immutable,
  LayoutActions,
  MessageEvent,
  RegisterMessageConverterArgs,
  SettingsTreeAction,
  SettingsTreeChildren,
  SettingsTreeFields,
  SettingsTreeNodes,
  Topic,
} from "@foxglove/studio";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import EmptyState from "@foxglove/studio-base/components/EmptyState";
import {
  type MessagePipelineContext,
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
  usePresentedTimeGetter,
  usePresentedTimeSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { usePanelContext } from "@foxglove/studio-base/components/PanelContext";
import {
  PanelContextMenu,
  type PanelContextMenuItem,
} from "@foxglove/studio-base/components/PanelContextMenu";
import {
  type DraggedMessagePath,
  type MessagePathDropStatus,
} from "@foxglove/studio-base/components/PanelExtensionAdapter";
import { PanelConfigVersionError } from "@foxglove/studio-base/components/PanelExtensionAdapter/PanelConfigVersionError";
import { VERSION_CONFIG_KEY } from "@foxglove/studio-base/components/PanelExtensionAdapter/PanelExtensionAdapter";
import PanelToolbar from "@foxglove/studio-base/components/PanelToolbar";
import { useAnalytics } from "@foxglove/studio-base/context/AnalyticsContext";
import CurrentLayoutContext from "@foxglove/studio-base/context/CurrentLayoutContext";
import { ExtensionCatalogContext } from "@foxglove/studio-base/context/ExtensionCatalogContext";
import {
  type PlaybackInteractionStateStore,
  usePlaybackInteractionState,
} from "@foxglove/studio-base/context/PlaybackInteractionStateContext";
import { useTabVisible } from "@foxglove/studio-base/context/TabVisibilityContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks/useAppConfigurationValue";
import { usePanelMousePresence } from "@foxglove/studio-base/hooks/usePanelMousePresence";
import {
  calculateLiveTopicFrequency,
  calculateStaticTopicFrequency,
  smoothTopicFrequency,
  type TopicFrequencyStatSample,
} from "@foxglove/studio-base/hooks/useTopicPublishFrequences";
import {
  getRemoteVideoFrame,
  REMOTE_VIDEO_FRAME_REFERENCE_DATATYPES,
  type RemoteVideoFrameReference,
} from "@foxglove/studio-base/players/IterablePlayer/Mp4/RemoteVideoFrameRegistry";
import {
  PlayerCapabilities,
  PlayerPresence,
  type SubscribePayload,
} from "@foxglove/studio-base/players/types";
import {
  useDefaultPanelTitle,
  usePanelSettingsTreeUpdate,
} from "@foxglove/studio-base/providers/PanelStateContextProvider";
import type {
  SegmentationImage,
  SegmentationImageMetadata,
  SegmentationPanelBridge,
} from "@foxglove/studio-base/segmentation/imageSource";
import { AppEvent } from "@foxglove/studio-base/services/IAnalytics";
import { PlaybackDiagnosticsContext } from "@foxglove/studio-base/services/playbackDiagnostics";
import {
  closeVideoFrameSafe,
  SyncPresentationContext,
  type ImperativeCommitPayload,
  type ParticipantViewportState,
  type TopicPresentationSlot,
} from "@foxglove/studio-base/services/videoSync";
import type {
  ImageMarker as RosImageMarker,
  ImageMarkerArray as RosImageMarkerArray,
} from "@foxglove/studio-base/types/Messages";
import type { PanelConfig, SaveConfig } from "@foxglove/studio-base/types/panels";
import { downloadFiles } from "@foxglove/studio-base/util/download";

import { type HUDItem, HUDItemManager } from "./HUDItemManager";
import type { ImageModeConfig, IRenderer } from "./IRenderer";
import { Interactions, type SelectionObject, type TabType } from "./Interactions";
import { LayerErrors } from "./LayerErrors";
import { SELECTED_ID_VARIABLE } from "./Renderable";
import {
  FastImageViewport,
  type FastImageFrameMeta,
  type FastImageInputFrame,
  type FastImageViewSettings,
  type IFastImageViewport,
  type PickedAnnotation2D,
} from "./fastImage";
import {
  COMPRESSED_IMAGE_DATATYPES,
  COMPRESSED_VIDEO_DATATYPES,
  GRID_DATATYPES,
  IMAGE_ANNOTATIONS_DATATYPES,
  LASERSCAN_DATATYPES as FOXGLOVE_LASERSCAN_DATATYPES,
  POINTCLOUD_DATATYPES as FOXGLOVE_POINTCLOUD_DATATYPES,
  POSE_IN_FRAME_DATATYPES,
  POSES_IN_FRAME_DATATYPES,
  RAW_IMAGE_DATATYPES,
  SCENE_UPDATE_DATATYPES,
} from "./foxglove";
import { MessageHandler, type MessageRenderState } from "./renderables/ImageMode/MessageHandler";
import {
  ALL_SUPPORTED_CALIBRATION_SCHEMAS,
  ALL_SUPPORTED_IMAGE_SCHEMAS,
  BOTH_TOPICS_DO_NOT_EXIST_HUD_ITEM_ID,
  CALIBRATION_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
  CALIBRATION_TOPIC_PATH,
  CALIBRATION_TOPIC_UNAVAILABLE,
  CAMERA_MODEL,
  DEFAULT_IMAGE_CONFIG,
  IMAGE_MODE_HUD_GROUP_ID,
  IMAGE_TOPIC_DIFFERENT_FRAME,
  IMAGE_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
  IMAGE_TOPIC_PATH,
  IMAGE_TOPIC_UNAVAILABLE,
  MAX_BRIGHTNESS,
  MAX_CONTRAST,
  MIN_BRIGHTNESS,
  MIN_CONTRAST,
  MISSING_CAMERA_INFO,
  NO_IMAGE_TOPICS_HUD_ITEM,
  REMOVE_IMAGE_TIMEOUT_MS,
  SUPPORTED_RAW_IMAGE_SCHEMAS,
  WAITING_FOR_IMAGES_EMPTY_HUD_ID,
  WAITING_FOR_IMAGES_NOTICE_ID,
} from "./renderables/ImageMode/constants";
import type { ConfigWithDefaults } from "./renderables/ImageMode/types";
import {
  CompressedVideoController,
  type CompressedVideoDisplayFrames,
  type SeekKeyframeSearchState,
} from "./renderables/Images/CompressedVideoController";
import type {
  CompressedVideoFrameEvent,
  ImageSetImageResult,
  SetCompressedVideoFramesOptions,
} from "./renderables/Images/ImageRenderable";
import {
  type AnyImage,
  type CompressedVideo,
  getFrameIdFromImage,
  getTimestampFromImage,
} from "./renderables/Images/ImageTypes";
import {
  WorkerImageDecoder,
  getSharedStillImageWorkerPool,
  type DecodeVideoFrameInput,
} from "./renderables/Images/WorkerImageDecoder";
import {
  DecodedImageBitmapCache,
  decodeCompressedImageToBitmap,
  decodeRawImage,
  getSharedDecodedImageBitmapCache,
  isCachedImageBitmap,
  parseJpegDimensions,
} from "./renderables/Images/decodeImage";
import { normalizeCompressedVideo } from "./renderables/Images/imageNormalizers";
import {
  getTopicMatchPrefix,
  sortPrefixMatchesToFront,
} from "./renderables/Images/topicPrefixMatching";
import { colorModeSettingsFields } from "./renderables/colorMode";
import {
  COMPRESSED_IMAGE_DATATYPES as ROS_COMPRESSED_IMAGE_DATATYPES,
  IMAGE_DATATYPES as ROS_IMAGE_DATATYPES,
  IMAGE_MARKER_ARRAY_DATATYPES,
  IMAGE_MARKER_DATATYPES,
  LASERSCAN_DATATYPES as ROS_LASERSCAN_DATATYPES,
  MARKER_ARRAY_DATATYPES,
  MARKER_DATATYPES,
  NAV_PATH_DATATYPES,
  OCCUPANCY_GRID_DATATYPES,
  POINTCLOUD_DATATYPES as ROS_POINTCLOUD_DATATYPES,
  POLYGON_STAMPED_DATATYPES,
  POSE_ARRAY_DATATYPES,
  POSE_STAMPED_DATATYPES,
  POSE_WITH_COVARIANCE_STAMPED_DATATYPES,
  VELODYNE_SCAN_DATATYPES,
  type CameraInfo,
  type Image as RosImage,
} from "./ros";
import { fieldSize } from "./settings";
import { t3D } from "./t3D";
import { topicIsConvertibleToSchema } from "./topicIsConvertibleToSchema";
import { makePose } from "./transforms";
import { useSegmentationOverlayCovers } from "./useSegmentationOverlayCovers";

const log = Logger.getLogger(__filename);

const HIGHEST_SUPPORTED_CONFIG_VERSION = 1;
const EM_DASH = "\u2014";
const LIVE_FPS_THROTTLE_MS = 1_000;
const MISSING_SYNCHRONIZED_ANNOTATION = "MISSING_SYNCHRONIZED_ANNOTATION";
const DECODE_IMAGE_ERR_KEY = "DecodeImage";
const SYNC_STALE_SOURCE_HUD_ID = "SYNC_STALE_SOURCE_NOTICE";
const SYNC_RECOVERING_HUD_ID = "SYNC_RECOVERING_NOTICE";
const SYNC_STALLED_HUD_ID = "SYNC_STALLED_NOTICE";
const SYNC_CATCHING_UP_HUD_ID = "SYNC_CATCHING_UP_NOTICE";
const SYNC_DECODE_ERROR_ID = "SyncVideoDecodeError";
const FALLBACK_DECODE_TIMEOUT_MS = 2_000;
const ROBOT_DESCRIPTION_TOPIC = "/robot_description";
const GRID_LAYER_ID = "foxglove.Grid";
const URDF_LAYER_ID = "foxglove.Urdf";
const DEFAULT_LABEL_SCALE_FACTOR = 1;
const DEFAULT_MESH_UP_AXIS = "z_up";
const DEFAULT_TF_EDITABLE = false;
const DEFAULT_TF_AXIS_SCALE = 1;
const DEFAULT_TF_LINE_WIDTH_PX = 2;
const DEFAULT_TF_LINE_COLOR_STR = "#ffff00";
const DEFAULT_TF_LABEL_SIZE = 0.2;
const DEFAULT_TF_LABEL_SIZE_PX = 14;
const DEFAULT_TF_SCALE_INVARIANT_LABELS = false;
const IMAGE_ONLY_TOPIC_ERROR_MSG =
  "Camera calibration information is required to display 3D topics";

const LEGACY_ANNOTATION_SCHEMAS = new Set([
  "foxglove_msgs/ImageMarkerArray",
  "foxglove_msgs/msg/ImageMarkerArray",
  "studio_msgs/ImageMarkerArray",
  "studio_msgs/msg/ImageMarkerArray",
  "webviz_msgs/ImageMarkerArray",
]);

export const ALL_SUPPORTED_ANNOTATION_SCHEMAS = new Set([
  ...IMAGE_ANNOTATIONS_DATATYPES,
  ...IMAGE_MARKER_DATATYPES,
  ...IMAGE_MARKER_ARRAY_DATATYPES,
  ...LEGACY_ANNOTATION_SCHEMAS,
]);

export const ALL_SUPPORTED_3D_TOPIC_SCHEMAS = new Set([
  ...MARKER_DATATYPES,
  ...MARKER_ARRAY_DATATYPES,
  ...SCENE_UPDATE_DATATYPES,
  ...GRID_DATATYPES,
  ...ROS_LASERSCAN_DATATYPES,
  ...FOXGLOVE_LASERSCAN_DATATYPES,
  ...OCCUPANCY_GRID_DATATYPES,
  ...ROS_POINTCLOUD_DATATYPES,
  ...FOXGLOVE_POINTCLOUD_DATATYPES,
  ...POLYGON_STAMPED_DATATYPES,
  ...POSE_STAMPED_DATATYPES,
  ...POSE_IN_FRAME_DATATYPES,
  ...POSE_WITH_COVARIANCE_STAMPED_DATATYPES,
  ...POSE_ARRAY_DATATYPES,
  ...POSES_IN_FRAME_DATATYPES,
  ...NAV_PATH_DATATYPES,
  ...VELODYNE_SCAN_DATATYPES,
]);

type PendingNonVideoDecode = {
  event: MessageEvent<AnyImage>;
  annotationsByTopic: MessageRenderState["annotationsByTopic"];
  epoch: number;
  seq: number;
  resolution?: "auto" | "full";
};

type StagedNonVideoFrame = {
  input: FastImageInputFrame;
  meta: FastImageFrameMeta;
  annotationsByTopic: MessageRenderState["annotationsByTopic"];
  receiveTimeNs: bigint;
  epoch: number;
  seq: number;
  rawEvent?: MessageEvent<RawImage | RosImage>;
  compressedEvent?: MessageEvent<CompressedImage>;
  compressedWasScaled?: boolean;
  cacheKeyToPin?: string;
};

/** Optional lag/catch-up metadata supplied by SyncPresentationCoordinator on slow-camera slots. */
type CatchUpMetadata = {
  isCatchingUp?: boolean;
  lagMs?: number;
};

/** Optional paused micro-ring preview metadata supplied by SyncPresentationCoordinator. */
type PreviewSlotMetadata = {
  previewBitmap?: ImageBitmap;
  logicalWidth?: number;
  logicalHeight?: number;
};

/** Tracks active FastImagePanel instances app-wide so FastImageViewport can cap DPR on multi-camera playback. */
const viewportCountListeners = new Set<() => void>();

type DeferredSyncCandidate = {
  frame: VideoFrame;
  event: MessageEvent<CompressedVideo>;
  receiveTimeNs: bigint;
  mediaTimeNs: bigint;
};

type UnmanagedControllerRenderer = Pick<
  IRenderer,
  | "diagnostics"
  | "currentTime"
  | "startTime"
  | "subscribeMessageRange"
  | "isPlaybackStopped"
  | "acquireKeyframeSearchLock"
>;

type MessageConverter = Omit<RegisterMessageConverterArgs<unknown>, "panelSettings">;

export type FastImagePanelProps = {
  config: Record<string, unknown>;
  saveConfig: SaveConfig<Record<string, unknown>>;
  onDownloadImage?: (blob: Blob, fileName: string) => void;
  additionalToolbarIcons?: ReactNode;
  segmentation?: SegmentationPanelBridge;
  /** Called when the user interacts with 3D-only settings (e.g. Transforms on a calibrated panel). */
  onRequestThreeDeeEscalation?: () => void;
  /** Optional viewport factory override for deterministic unit testing. */
  createViewport?: (
    callbacks: ConstructorParameters<typeof FastImageViewport>[0],
  ) => IFastImageViewport;
};

const useStyles = makeStyles()((theme) => ({
  root: {
    alignItems: "stretch",
    display: "flex",
    flexDirection: "column",
    height: "100%",
    overflow: "hidden",
    width: "100%",
    zIndex: 0,
  },
  viewportStage: {
    flex: 1,
    overflow: "hidden",
    position: "relative",
    width: "100%",
    height: "100%",
    display: "flex",
  },
  canvasMount: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    overflow: "hidden",
  },
  leftOverlay: {
    position: "absolute",
    top: 10,
    left: 10,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 10,
    pointerEvents: "none",
    zIndex: 2,
  },
  rightOverlay: {
    position: "absolute",
    top: 10,
    right: 10,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: 10,
    pointerEvents: "none",
    zIndex: 2,
  },
  imageTopicFrequency: {
    display: "flex",
    alignItems: "baseline",
    gap: theme.spacing(0.75),
    padding: theme.spacing(0.5, 0.75),
    backgroundColor: tc(theme.palette.background.paper).setAlpha(0.88).toRgbString(),
    color: theme.palette.text.primary,
    fontFamily: theme.typography.fontMonospace,
    fontFeatureSettings: `${theme.typography.fontFeatureSettings}, 'tnum'`,
    fontSize: theme.typography.caption.fontSize,
    lineHeight: 1.2,
    pointerEvents: "none",
  },
  imageTopicFrequencyLabel: {
    color: theme.palette.text.secondary,
    fontWeight: theme.typography.fontWeightBold,
    letterSpacing: 0.5,
  },
  resetViewButton: {
    position: "absolute",
    bottom: 0,
    right: 0,
    marginBottom: theme.spacing(1),
    marginRight: theme.spacing(1),
    zIndex: 2,
  },
  hudNotices: {
    position: "absolute",
    top: 0,
    left: "50%",
    transform: "translateX(-50%)",
    pointerEvents: "none",
    display: "flex",
    flexDirection: "column",
    margin: theme.spacing(1),
    overflow: "hidden",
    maxHeight: "100%",
    gap: theme.spacing(1),
    zIndex: 2,
  },
  hudChip: {
    backgroundColor: tc(theme.palette.background.paper).setAlpha(0.8).toString(),
  },
  hudEmpty: {
    backgroundColor: theme.palette.background.default,
    position: "absolute",
    inset: 0,
    zIndex: 2,
  },
}));

const selectSortedTopics = (ctx: MessagePipelineContext) => ctx.sortedTopics;
const selectPlayerId = (ctx: MessagePipelineContext) => ctx.playerState.playerId;
const selectPlayerIsInitializing = (ctx: MessagePipelineContext) =>
  ctx.playerState.presence === PlayerPresence.INITIALIZING;
const selectAcquireKeyframeSearchLock = (store: PlaybackInteractionStateStore) =>
  store.acquireKeyframeSearchLock;

function isConfigTooNew(config: Record<string, unknown>): boolean {
  const version = config[VERSION_CONFIG_KEY];
  return typeof version === "number" && version > HIGHEST_SUPPORTED_CONFIG_VERSION;
}

function getImageModeSettingsWithDefaults(
  rawConfig: Record<string, unknown>,
): Immutable<ConfigWithDefaults> {
  const imageMode = (rawConfig.imageMode ?? {}) as Partial<ImageModeConfig>;
  const colorMode =
    imageMode.colorMode === "rgba-fields"
      ? DEFAULT_IMAGE_CONFIG.colorMode
      : (imageMode.colorMode ?? DEFAULT_IMAGE_CONFIG.colorMode);
  return _.merge({}, DEFAULT_IMAGE_CONFIG, { colorMode }, imageMode);
}

function formatFrequency(frequency: number | undefined): string {
  return frequency != undefined && Number.isFinite(frequency)
    ? `${frequency.toFixed(2)} Hz`
    : EM_DASH;
}

function hudSignature(items: readonly HUDItem[]): string {
  if (items.length === 0) {
    return "";
  }
  return items.map((item) => `${item.id}\0${item.displayType}\0${item.getMessage()}`).join("\n");
}

function nativeViewsEqual(
  left: SegmentationImageMetadata["nativeView"],
  right: SegmentationImageMetadata["nativeView"],
): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function buildStudioTopics(
  sortedTopics: MessagePipelineContext["sortedTopics"],
  messageConverters: readonly MessageConverter[] | undefined,
): Topic[] {
  return sortedTopics.map((topic): Topic => {
    const entry: Topic = {
      name: topic.name,
      schemaName: topic.schemaName ?? "",
      messageCount: topic.messageCount ?? 0,
      messageFrequency: topic.messageFrequency ?? 0,
    };
    if (messageConverters != undefined && messageConverters.length > 0) {
      const convertibleTo: string[] = [];
      for (const converter of messageConverters) {
        if (
          converter.fromSchemaName === topic.schemaName &&
          !convertibleTo.includes(converter.toSchemaName)
        ) {
          convertibleTo.push(converter.toSchemaName);
        }
      }
      if (convertibleTo.length > 0) {
        entry.convertibleTo = convertibleTo;
      }
    }
    return entry;
  });
}

function getMatchingCalibrationTopic(
  topics: readonly Topic[],
  imageTopicName: string,
): Topic | undefined {
  const prefix = getTopicMatchPrefix(imageTopicName);
  if (prefix == undefined) {
    return undefined;
  }
  return topics.find(
    (topic) =>
      topicIsConvertibleToSchema(topic, ALL_SUPPORTED_CALIBRATION_SCHEMAS) &&
      topic.name.startsWith(prefix),
  );
}

function findConverterForSchemas(
  fromSchemaName: string,
  targetSchemas: ReadonlySet<string>,
  converters: readonly MessageConverter[] | undefined,
): MessageConverter | undefined {
  if (converters == undefined || targetSchemas.has(fromSchemaName)) {
    return undefined;
  }
  return converters.find(
    (conv) => conv.fromSchemaName === fromSchemaName && targetSchemas.has(conv.toSchemaName),
  );
}

function isSupportedThreeDeeTopic(topic: Topic): boolean {
  return (
    topic.name === ROBOT_DESCRIPTION_TOPIC ||
    topicIsConvertibleToSchema(topic, ALL_SUPPORTED_3D_TOPIC_SCHEMAS)
  );
}

function getRawColorModeKey(settings: Immutable<ConfigWithDefaults>): string {
  return [
    settings.colorMode,
    settings.colorMap,
    settings.flatColor,
    settings.explicitAlpha,
    settings.minValue ?? "",
    settings.maxValue ?? "",
    settings.gradient[0],
    settings.gradient[1],
  ].join("\0");
}

function convertMessageIfNeeded(
  event: MessageEvent,
  targetSchemas: ReadonlySet<string>,
  converters: readonly MessageConverter[] | undefined,
): MessageEvent | undefined {
  if (targetSchemas.has(event.schemaName)) {
    return event;
  }
  const converter = findConverterForSchemas(event.schemaName, targetSchemas, converters);
  if (!converter) {
    return undefined;
  }
  let converted: unknown;
  try {
    converted = converter.converter(event.message, event);
  } catch (error: unknown) {
    log.warn(`Message converter failed for topic ${event.topic}:`, error);
    return undefined;
  }
  if (converted == undefined) {
    return undefined;
  }
  return {
    topic: event.topic,
    schemaName: converter.toSchemaName,
    receiveTime: event.receiveTime,
    message: converted,
    originalMessageEvent: event,
    sizeInBytes: event.sizeInBytes,
  };
}

function getVideoFrameDimensions(frame: VideoFrame): { width: number; height: number } {
  return {
    width: frame.displayWidth > 0 ? frame.displayWidth : frame.codedWidth,
    height: frame.displayHeight > 0 ? frame.displayHeight : frame.codedHeight,
  };
}

function isRawImage(image: AnyImage, schemaName: string): image is RawImage | RosImage {
  return SUPPORTED_RAW_IMAGE_SCHEMAS.has(schemaName) && "encoding" in image;
}

function isImageDataResult(value: ImageBitmap | ImageData): value is ImageData {
  return typeof ImageData !== "undefined" && value instanceof ImageData;
}

// Receive times can repeat. Reuse a bitmap only for the same immutable payload,
// without keeping its compressed bytes alive after the source cache evicts it.
const imageDataIds = new WeakMap<object, number>();
let nextImageDataId = 1;
function imageDataId(message: object): number {
  let id = imageDataIds.get(message);
  if (id == undefined) {
    id = nextImageDataId++;
    imageDataIds.set(message, id);
  }
  return id;
}

function isCompressedImageEvent(schemaName: string): boolean {
  return (
    COMPRESSED_IMAGE_DATATYPES.has(schemaName) || ROS_COMPRESSED_IMAGE_DATATYPES.has(schemaName)
  );
}

const EMPTY_EXTENSION_CATALOG_STORE = createStore<{
  installedMessageConverters: readonly MessageConverter[] | undefined;
}>(() => ({ installedMessageConverters: undefined }));

function selectInstalledMessageConverters(state: {
  installedMessageConverters: readonly MessageConverter[] | undefined;
}): readonly MessageConverter[] | undefined {
  return state.installedMessageConverters;
}

function useOptionalMessageConverters(): readonly MessageConverter[] | undefined {
  const catalogStore = useContext(ExtensionCatalogContext);
  const storeToRead =
    catalogStore ?? (EMPTY_EXTENSION_CATALOG_STORE as unknown as NonNullable<typeof catalogStore>);
  return useStore(storeToRead, selectInstalledMessageConverters);
}

/**
 * Zero-React-Re-Render Imperative Image Panel Shell (Tier 1 & Tier 2).
 *
 * Mounts `FastImageViewport` directly inside the main React tree (no `PanelExtensionAdapter`,
 * no dual React root, no WebGL context per panel) and consumes synchronized `VideoFrame` slots
 * imperatively via `SyncPresentationCoordinator` (`mode: "imperative"`) with 0 React commits/s
 * during playback while preserving 100% UI, settings, drag-and-drop, diagnostics, Download PNG,
 * synchronized annotations, non-managed image format, and Segmentation parity.
 */
export function FastImagePanel(props: FastImagePanelProps): React.JSX.Element {
  const {
    config,
    saveConfig,
    onDownloadImage,
    additionalToolbarIcons,
    segmentation,
    onRequestThreeDeeEscalation,
    createViewport,
  } = props;

  const { classes } = useStyles();
  const { t: tThreeDee } = useTranslation("threeDee");
  const theme = useTheme();
  const colorScheme: "dark" | "light" = theme.palette.mode === "dark" ? "dark" : "light";

  const { id: panelId, openSiblingPanel, setMessagePathDropConfig } = usePanelContext();
  const currentLayoutContext = useContext(CurrentLayoutContext);
  const diagnosticsSession = useContext(PlaybackDiagnosticsContext);
  const syncCoordinator = useContext(SyncPresentationContext);
  const tabVisible = useTabVisible();
  const analytics = useAnalytics();
  const { enqueueSnackbar } = useSnackbar();
  const updatePanelSettingsTree = usePanelSettingsTreeUpdate();
  const [, setDefaultPanelTitle] = useDefaultPanelTitle();
  const acquireKeyframeSearchLock = usePlaybackInteractionState(selectAcquireKeyframeSearchLock);

  const [timezone] = useAppConfigurationValue<string>(AppSetting.TIMEZONE);
  // Low-frequency structural MessagePipeline selectors ONLY (never currentTime or messages).
  const sortedTopics = useMessagePipeline(selectSortedTopics);
  const playerId = useMessagePipeline(selectPlayerId);
  const playerIsInitializing = useMessagePipeline(selectPlayerIsInitializing);
  const getMessagePipeline = useMessagePipelineGetter();
  const subscribeMessagePipeline = useMessagePipelineSubscribe();
  const getPresentedTime = usePresentedTimeGetter();
  const subscribePresentedTime = usePresentedTimeSubscribe();
  const installedMessageConverters = useOptionalMessageConverters();

  const configTooNew = isConfigTooNew(config);
  const imageModeSettings = useMemo(() => getImageModeSettingsWithDefaults(config), [config]);
  const selectedImageTopic = imageModeSettings.imageTopic;
  const selectedCalibrationTopic = imageModeSettings.calibrationTopic;
  const backgroundColor = (config.scene as { backgroundColor?: string } | undefined)
    ?.backgroundColor;

  const studioTopics = useMemo(
    () => buildStudioTopics(sortedTopics, installedMessageConverters),
    [sortedTopics, installedMessageConverters],
  );
  const topicsByName = useMemo(() => {
    const map = new Map<string, Topic>();
    for (const topic of studioTopics) {
      map.set(topic.name, topic);
    }
    return map;
  }, [studioTopics]);

  // Rare React UI state only — NEVER updated on playback ticks.
  const [hudItems, setHudItems] = useState<HUDItem[]>([]);
  const [hasModifiedView, setHasModifiedView] = useState(false);
  // The annotation overlay draws its own reset button; ours would sit under it, unclickable.
  const segmentationCovers = useSegmentationOverlayCovers(segmentation);
  const [interactionsTabType, setInteractionsTabType] = useState<TabType | undefined>(undefined);
  const [pickedAnnotations, setPickedAnnotations] = useState<readonly PickedAnnotation2D[]>([]);
  const [selectedAnnotation, setSelectedAnnotation] = useState<PickedAnnotation2D | undefined>(
    undefined,
  );
  const [clickedPosition, setClickedPosition] = useState<{ clientX: number; clientY: number }>({
    clientX: 0,
    clientY: 0,
  });
  const [focusedSettingsPath, setFocusedSettingsPath] = useState<readonly string[] | undefined>(
    undefined,
  );

  // Imperative refs — hot-path state lives here with 0 React re-renders.
  const canvasMountRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const fpsValueRef = useRef<HTMLSpanElement | ReactNull>(ReactNull);
  const mousePresenceRef = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const mousePresent = usePanelMousePresence(mousePresenceRef);

  const viewportRef = useRef<IFastImageViewport | undefined>(undefined);
  const diagnosticsOwnerRef = useRef<object>({});
  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;
  const latestSettingsRef = useRef(imageModeSettings);
  latestSettingsRef.current = imageModeSettings;
  const latestTopicsRef = useRef(studioTopics);
  latestTopicsRef.current = studioTopics;
  const latestTopicsByNameRef = useRef(topicsByName);
  latestTopicsByNameRef.current = topicsByName;
  const latestConvertersRef = useRef(installedMessageConverters);
  latestConvertersRef.current = installedMessageConverters;
  const latestSyncCoordinatorRef = useRef(syncCoordinator);
  latestSyncCoordinatorRef.current = syncCoordinator;
  const latestPlayerIdRef = useRef(playerId);
  latestPlayerIdRef.current = playerId;
  const canRegisterWithSyncRef = useRef(false);
  const latestDiagnosticsRef = useRef(diagnosticsSession);
  latestDiagnosticsRef.current = diagnosticsSession;
  const latestSegmentationRef = useRef(segmentation);
  latestSegmentationRef.current = segmentation;
  const latestOnDownloadImageRef = useRef(onDownloadImage);
  latestOnDownloadImageRef.current = onDownloadImage;
  const latestOnRequestThreeDeeEscalationRef = useRef(onRequestThreeDeeEscalation);
  latestOnRequestThreeDeeEscalationRef.current = onRequestThreeDeeEscalation;
  const latestSaveConfigRef = useRef(saveConfig);
  latestSaveConfigRef.current = saveConfig;
  const latestFocusedSettingsPathRef = useRef(focusedSettingsPath);
  latestFocusedSettingsPathRef.current = focusedSettingsPath;
  const latestColorSchemeRef = useRef(colorScheme);
  latestColorSchemeRef.current = colorScheme;
  const latestBackgroundColorRef = useRef(backgroundColor);
  latestBackgroundColorRef.current = backgroundColor;
  const latestEnqueueNonVideoRef = useRef<
    | ((
        event: MessageEvent<AnyImage>,
        annotationsByTopic: MessageRenderState["annotationsByTopic"],
        resolution?: "auto" | "full",
      ) => void)
    | undefined
  >(undefined);
  const latestViewportStateRef = useRef<ParticipantViewportState>({
    visible: tabVisible,
    cssWidth: 0,
    cssHeight: 0,
    dpr: typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
  });
  const isPlayingRef = useRef(false);
  const playbackSpeedRef = useRef(1);
  const lastDisplayedMetaRef = useRef<FastImageFrameMeta | undefined>(undefined);
  const lastCommittedEpochRef = useRef<number | undefined>(undefined);
  const reorderedFrameRef = useRef<
    | {
        epoch: number;
        topic: string;
        receiveTimeNs: bigint;
        targetTimeNs: bigint;
      }
    | undefined
  >(undefined);
  const lastRawImageEventRef = useRef<MessageEvent<RawImage | RosImage> | undefined>(undefined);
  const lastCompressedImageEventRef = useRef<MessageEvent<CompressedImage> | undefined>(undefined);
  const lastCompressedImageScaledRef = useRef(false);
  const pinnedBitmapKeyRef = useRef<string | undefined>(undefined);
  const lastManagedFrameIsPreviewRef = useRef(false);
  const stagedNonVideoRef = useRef<StagedNonVideoFrame | undefined>(undefined);
  const deferredSyncCandidateRef = useRef<DeferredSyncCandidate | undefined>(undefined);
  const removeImageTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nonManagedDecodeGenRef = useRef(0);
  const nonVideoEpochRef = useRef(0);
  const nonVideoSeqRef = useRef(0);
  const lastPresentedNonVideoRef = useRef<{ epoch: number; seq: number }>({ epoch: -1, seq: -1 });
  const pendingNonVideoRef = useRef<PendingNonVideoDecode | undefined>(undefined);
  const activeNonVideoGenRef = useRef<number | undefined>(undefined);
  const nonVideoMicrotaskRef = useRef(false);
  const stagingManagedAnnotationsRef = useRef(false);
  const unmanagedControllerRef = useRef<CompressedVideoController | undefined>(undefined);
  const unmanagedControllerTopicRef = useRef<string | undefined>(undefined);
  const unmanagedRendererFacadeRef = useRef<UnmanagedControllerRenderer | undefined>(undefined);
  const unmanagedDecoderRef = useRef<WorkerImageDecoder | undefined>(undefined);
  const unmanagedDecodeReqIdRef = useRef(0);
  const lastHudSignatureRef = useRef("");
  const lastFpsTextRef = useRef(EM_DASH);
  const liveFpsStateRef = useRef<{
    playerId: string;
    topic: string | undefined;
    lastSampleMs: number | undefined;
    sample: TopicFrequencyStatSample | undefined;
    text: string;
  }>({
    playerId,
    topic: selectedImageTopic,
    lastSampleMs: undefined,
    sample: undefined,
    text: EM_DASH,
  });
  const segmentationCaptureRef = useRef<
    { image: SegmentationImage; encode: () => string } | undefined
  >(undefined);
  const lastCameraInfoRef = useRef<CameraInfo | undefined>(undefined);
  const lastCameraInfoValidRef = useRef(false);

  const hudManagerRef = useRef<HUDItemManager | undefined>(undefined);
  hudManagerRef.current ??= new HUDItemManager(() => {
    const items = hudManagerRef.current?.getHUDItems() ?? [];
    const sig = hudSignature(items);
    if (sig !== lastHudSignatureRef.current) {
      lastHudSignatureRef.current = sig;
      setHudItems(items);
    }
  });
  const layerErrorsRef = useRef<LayerErrors | undefined>(undefined);
  layerErrorsRef.current ??= new LayerErrors();
  const messageHandlerRef = useRef<MessageHandler | undefined>(undefined);
  messageHandlerRef.current ??= new MessageHandler(
    imageModeSettings,
    hudManagerRef.current,
    () => lastDisplayedMetaRef.current != undefined,
  );

  // Dynamic managed-sync predicate: NEVER relies on stale render-time isTopicManaged()
  // (which races with parent MessagePipelineProvider's setAttachedToPlayer("attached") effect).
  const isTopicManagedNow = useCallback(
    (topic: string | undefined, ctx?: MessagePipelineContext): boolean => {
      if (configTooNew || topic == undefined) {
        return false;
      }
      const coord = latestSyncCoordinatorRef.current;
      if (coord?.isTopicManaged(topic) !== true) {
        return false;
      }
      const knownTopic =
        latestTopicsByNameRef.current.get(topic) ??
        (ctx ?? getMessagePipeline()).sortedTopics.find((candidate) => candidate.name === topic);
      return (
        knownTopic?.schemaName != undefined && COMPRESSED_VIDEO_DATATYPES.has(knownTopic.schemaName)
      );
    },
    [configTooNew, getMessagePipeline],
  );

  const clearRemoveImageTimeout = useCallback(() => {
    if (removeImageTimeoutRef.current != undefined) {
      clearTimeout(removeImageTimeoutRef.current);
      removeImageTimeoutRef.current = undefined;
    }
  }, []);

  const clearDeferredSyncCandidate = useCallback(() => {
    const deferred = deferredSyncCandidateRef.current;
    if (deferred != undefined) {
      deferredSyncCandidateRef.current = undefined;
      closeVideoFrameSafe(deferred.frame);
    }
  }, []);

  const clearSyncHudItems = useCallback(() => {
    const hud = hudManagerRef.current;
    hud?.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
    hud?.removeHUDItem(SYNC_RECOVERING_HUD_ID);
    hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
    hud?.removeHUDItem(SYNC_CATCHING_UP_HUD_ID);
  }, []);

  const updatePanelConfig = useCallback((updater: (draft: Record<string, unknown>) => void) => {
    const nextConfig: Record<string, unknown> = { ...latestConfigRef.current };
    updater(nextConfig);
    latestConfigRef.current = nextConfig;
    latestSaveConfigRef.current(nextConfig);
  }, []);

  const updateImageModeConfig = useCallback(
    (updater: (draft: Partial<ImageModeConfig>) => void) => {
      updatePanelConfig((nextConfig) => {
        const currentImageMode = (nextConfig.imageMode ?? {}) as Partial<ImageModeConfig>;
        const nextImageMode: Partial<ImageModeConfig> = {
          ...currentImageMode,
          annotations: currentImageMode.annotations
            ? { ...currentImageMode.annotations }
            : undefined,
        };
        updater(nextImageMode);
        nextConfig.imageMode = nextImageMode;
      });
    },
    [updatePanelConfig],
  );

  const checkCameraFrameIdMatch = useCallback((image: AnyImage | undefined) => {
    const errors = layerErrorsRef.current;
    if (!errors) {
      return;
    }
    const cameraInfoFrameId = lastCameraInfoRef.current?.header.frame_id;
    const imageFrameId = image != undefined ? getFrameIdFromImage(image) : undefined;
    if (
      latestSettingsRef.current.calibrationTopic != undefined &&
      imageFrameId != undefined &&
      cameraInfoFrameId != undefined &&
      imageFrameId !== cameraInfoFrameId
    ) {
      errors.add(
        IMAGE_TOPIC_PATH,
        IMAGE_TOPIC_DIFFERENT_FRAME,
        `Image topic's frame id (${imageFrameId}) does not match camera info's frame id (${cameraInfoFrameId})`,
      );
    } else {
      errors.remove(IMAGE_TOPIC_PATH, IMAGE_TOPIC_DIFFERENT_FRAME);
    }
  }, []);

  const buildViewSettings = useCallback((): FastImageViewSettings => {
    const s = latestSettingsRef.current;
    return {
      rotation: s.rotation,
      flipHorizontal: s.flipHorizontal,
      flipVertical: s.flipVertical,
      brightness: s.brightness,
      contrast: s.contrast,
      backgroundColor: latestBackgroundColorRef.current,
      colorScheme: latestColorSchemeRef.current,
      synchronize: s.synchronize,
    };
  }, []);

  const closeStagedNonVideo = useCallback((staged: StagedNonVideoFrame | undefined) => {
    if (!staged) {
      return;
    }
    if (staged.input.kind === "video-frame" && !staged.input.borrowed) {
      closeVideoFrameSafe(staged.input.frame);
    } else if (staged.input.kind === "bitmap" && !isCachedImageBitmap(staged.input.bitmap)) {
      try {
        staged.input.bitmap.close();
      } catch {
        // Already closed
      }
    }
  }, []);

  const stagedPinKey = `${panelId}\0staged`;

  const clearStagedNonVideo = useCallback(() => {
    const prev = stagedNonVideoRef.current;
    stagedNonVideoRef.current = undefined;
    getSharedDecodedImageBitmapCache().unpin(stagedPinKey);
    if (prev != undefined) {
      closeStagedNonVideo(prev);
    }
  }, [closeStagedNonVideo, stagedPinKey]);

  const presentCommittedNonVideo = useCallback(
    (staged: StagedNonVideoFrame) => {
      const viewport = viewportRef.current;
      const cache = getSharedDecodedImageBitmapCache();
      if (!viewport) {
        cache.unpin(stagedPinKey);
        closeStagedNonVideo(staged);
        return;
      }
      if (
        staged.input.kind === "bitmap" &&
        (staged.input.bitmap.width <= 0 || staged.input.bitmap.height <= 0)
      ) {
        cache.unpin(stagedPinKey);
        if (viewport instanceof FastImageViewport) {
          viewport.flushStagedAnnotations();
        }
        return;
      }
      // Pin under display key BEFORE unpinning staged key so there is zero unpinned eviction gap.
      const hadPinnedKey = pinnedBitmapKeyRef.current != undefined;
      if (staged.cacheKeyToPin != undefined) {
        cache.pin(panelId, staged.cacheKeyToPin);
        pinnedBitmapKeyRef.current = staged.cacheKeyToPin;
      }
      cache.unpin(stagedPinKey);
      layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, DECODE_IMAGE_ERR_KEY);
      clearRemoveImageTimeout();
      lastRawImageEventRef.current = staged.rawEvent;
      lastCompressedImageEventRef.current = staged.compressedEvent;
      lastCompressedImageScaledRef.current = staged.compressedWasScaled === true;
      lastManagedFrameIsPreviewRef.current = false;
      lastDisplayedMetaRef.current = staged.meta;
      lastPresentedNonVideoRef.current = { epoch: staged.epoch, seq: staged.seq };
      checkCameraFrameIdMatch(staged.meta.event.message);
      viewport.presentFrame(staged.input, staged.meta);
      if (staged.cacheKeyToPin == undefined && hadPinnedKey) {
        pinnedBitmapKeyRef.current = undefined;
        cache.unpin(panelId);
        if (isPlayingRef.current) {
          cache.evictUnpinned();
        }
      }
      if (staged.annotationsByTopic != undefined) {
        viewport.setAnnotations(staged.annotationsByTopic);
      } else if (viewport instanceof FastImageViewport) {
        viewport.flushStagedAnnotations();
      }
      latestDiagnosticsRef.current?.displayed(
        panelId,
        staged.meta.topic,
        staged.receiveTimeNs,
        toNanoSec(staged.meta.timestamp),
        diagnosticsOwnerRef.current,
      );
    },
    [checkCameraFrameIdMatch, clearRemoveImageTimeout, closeStagedNonVideo, panelId, stagedPinKey],
  );

  const commitOrStageNonVideo = useCallback(
    (candidate: StagedNonVideoFrame) => {
      // During active mixed-codec playback (CompressedVideo + CompressedImage), align
      // non-video paint strictly to SyncPresentationCoordinator's vsync clock (`presentedTimeStore`)
      // so CompressedImage cameras paint in the exact same rAF as CompressedVideo peers (0ms skew,
      // 0 causal violations).
      if (isPlayingRef.current && latestSyncCoordinatorRef.current?.isActive() === true) {
        const presented = getPresentedTime();
        if (presented != undefined && candidate.receiveTimeNs > toNanoSec(presented)) {
          clearStagedNonVideo();
          if (candidate.cacheKeyToPin != undefined) {
            getSharedDecodedImageBitmapCache().pin(stagedPinKey, candidate.cacheKeyToPin);
          }
          stagedNonVideoRef.current = candidate;
          return;
        }
      }
      clearStagedNonVideo();
      presentCommittedNonVideo(candidate);
    },
    [clearStagedNonVideo, getPresentedTime, presentCommittedNonVideo, stagedPinKey],
  );

  const flushStagedNonVideo = useCallback(
    (presentedTimeNs?: bigint) => {
      const staged = stagedNonVideoRef.current;
      if (!staged) {
        return;
      }
      if (
        staged.epoch !== nonVideoEpochRef.current ||
        staged.meta.topic !== latestSettingsRef.current.imageTopic
      ) {
        clearStagedNonVideo();
        return;
      }
      if (presentedTimeNs != undefined && staged.receiveTimeNs > presentedTimeNs) {
        return;
      }
      stagedNonVideoRef.current = undefined;
      presentCommittedNonVideo(staged);
    },
    [clearStagedNonVideo, presentCommittedNonVideo],
  );

  // Invalidate any queued or in-flight RawImage / CompressedImage / RemoteVideoFrameReference decodes.
  // Only invoked on true discontinuities (topic switch, seek, playerId change, missing sync clear, unmount)
  // — NEVER on normal incoming playback frames, preventing live-lock freezes under decode pressure.
  const invalidateNonVideoDecodes = useCallback(() => {
    nonManagedDecodeGenRef.current++;
    nonVideoEpochRef.current++;
    pendingNonVideoRef.current = undefined;
    activeNonVideoGenRef.current = undefined;
    clearStagedNonVideo();
  }, [clearStagedNonVideo]);

  const computePlaybackCompressedPlan = useCallback(
    (
      compressed: CompressedImage,
      resolution: "auto" | "full",
    ): { resizeWidth?: number; logicalWidth?: number; logicalHeight?: number } => {
      const format = compressed.format.toLowerCase();
      if (!format.includes("jpeg") && !format.includes("jpg")) {
        return {};
      }
      const rawBytes =
        compressed.data instanceof Uint8Array ? compressed.data : Uint8Array.from(compressed.data);
      const dims = parseJpegDimensions(rawBytes);
      if (!dims) {
        return {};
      }
      if (
        resolution === "full" ||
        !isPlayingRef.current ||
        (playbackSpeedRef.current <= 1.05 && viewportCountListeners.size <= 4) ||
        viewportRef.current?.hasModifiedView() === true
      ) {
        return { logicalWidth: dims.width, logicalHeight: dims.height };
      }
      const cssW = latestViewportStateRef.current.cssWidth;
      // Floor at 640px so visual overlays/barcodes stay crisp while libjpeg-turbo IDCT downscales 3x-4x faster.
      const targetW = cssW > 0 ? Math.max(640, Math.ceil(cssW / 64) * 64) : 640;
      if (dims.width > targetW * 1.25) {
        return { resizeWidth: targetW, logicalWidth: dims.width, logicalHeight: dims.height };
      }
      return { logicalWidth: dims.width, logicalHeight: dims.height };
    },
    [],
  );

  // Unified single-flight + latest-pending non-video decode & present helper with strict
  // epoch/sequence monotonicity, direct off-thread C++ JPEG decoding, worker RawImage decoding,
  // bounded ImageBitmap LRU caching, and vsync clock alignment for mixed-codec playback.
  const decodeAndPresentNonVideo = useCallback(
    async (
      event: MessageEvent<AnyImage>,
      annotationsByTopic: MessageRenderState["annotationsByTopic"],
      gen: number,
      epoch: number,
      seq: number,
      resolution: "auto" | "full" = "auto",
    ): Promise<void> => {
      const isStillCurrent = (): boolean => {
        if (
          gen !== nonManagedDecodeGenRef.current ||
          epoch !== nonVideoEpochRef.current ||
          viewportRef.current == undefined ||
          event.topic !== latestSettingsRef.current.imageTopic
        ) {
          return false;
        }
        const last = lastPresentedNonVideoRef.current;
        return epoch > last.epoch || (epoch === last.epoch && seq > last.seq);
      };

      if (!isStillCurrent()) {
        return;
      }

      const cache = getSharedDecodedImageBitmapCache();
      const pool = getSharedStillImageWorkerPool();

      if (isRawImage(event.message, event.schemaName)) {
        const raw = event.message;
        if (raw.width <= 0 || raw.height <= 0) {
          return;
        }
        try {
          const s = latestSettingsRef.current;
          const colorKey = getRawColorModeKey(s);

          // In real browsers with Web Workers, decode RawImage pixel conversion OFF the main
          // thread into a cached ImageBitmap for instant O(1) stepping/rewinds.
          if (pool.isWorkerAvailable()) {
            const cacheKey = DecodedImageBitmapCache.makeKey(
              event.topic,
              toNanoSec(event.receiveTime),
              `${latestPlayerIdRef.current}\0raw\0${colorKey}\0${imageDataId(raw.data)}:${raw.width}:${raw.height}:${raw.step}:${raw.encoding}`,
            );
            let cachedBitmap = cache.get(cacheKey);
            let decodedResult: ImageBitmap | ImageData | undefined = cachedBitmap;
            let fromCache = cachedBitmap != undefined;
            if (!decodedResult) {
              decodedResult = await pool.decodeRawToBitmap(raw, {
                ...s,
                gradient: [s.gradient[0], s.gradient[1]],
              });
              fromCache = false;
            }
            const viewport = viewportRef.current;
            if (!isStillCurrent() || !viewport) {
              if (
                !isImageDataResult(decodedResult) &&
                !fromCache &&
                !isCachedImageBitmap(decodedResult)
              ) {
                decodedResult.close();
              }
              return;
            }
            const shouldCache = !isPlayingRef.current;
            if (!isImageDataResult(decodedResult)) {
              cachedBitmap = fromCache
                ? decodedResult
                : shouldCache
                  ? cache.set(cacheKey, event.topic, decodedResult)
                  : decodedResult;
            }
            const meta: FastImageFrameMeta = {
              topic: event.topic,
              receiveTime: event.receiveTime,
              timestamp: getTimestampFromImage(raw),
              event,
            };
            const input: FastImageInputFrame = isImageDataResult(decodedResult)
              ? {
                  kind: "image-data",
                  imageData: decodedResult,
                  width: raw.width,
                  height: raw.height,
                }
              : {
                  kind: "bitmap",
                  bitmap: cachedBitmap!,
                  width: cachedBitmap!.width,
                  height: cachedBitmap!.height,
                };
            commitOrStageNonVideo({
              input,
              meta,
              annotationsByTopic,
              receiveTimeNs: toNanoSec(event.receiveTime),
              epoch,
              seq,
              rawEvent: event as MessageEvent<RawImage | RosImage>,
              cacheKeyToPin:
                isImageDataResult(decodedResult) || (!fromCache && !shouldCache)
                  ? undefined
                  : cacheKey,
            });
            return;
          }

          // Main-thread fallback when Web Workers are unavailable (e.g. jsdom unit tests).
          const imageData = new ImageData(raw.width, raw.height);
          decodeRawImage(raw, { ...s, gradient: [s.gradient[0], s.gradient[1]] }, imageData.data);
          if (!isStillCurrent()) {
            return;
          }
          const meta: FastImageFrameMeta = {
            topic: event.topic,
            receiveTime: event.receiveTime,
            timestamp: getTimestampFromImage(raw),
            event,
          };
          commitOrStageNonVideo({
            input: { kind: "image-data", imageData, width: raw.width, height: raw.height },
            meta,
            annotationsByTopic,
            receiveTimeNs: toNanoSec(event.receiveTime),
            epoch,
            seq,
            rawEvent: event as MessageEvent<RawImage | RosImage>,
          });
        } catch (error: unknown) {
          log.warn("Failed to decode raw image:", error);
          if (isStillCurrent()) {
            layerErrorsRef.current?.add(
              IMAGE_TOPIC_PATH,
              DECODE_IMAGE_ERR_KEY,
              `Error decoding image: ${String(error)}`,
            );
            if (viewportRef.current instanceof FastImageViewport) {
              viewportRef.current.flushStagedAnnotations();
            }
          }
        }
        return;
      }

      if (isCompressedImageEvent(event.schemaName)) {
        const compressed = event.message as CompressedImage;
        try {
          const plan = computePlaybackCompressedPlan(compressed, resolution);
          const receiveTimeNs = toNanoSec(event.receiveTime);
          const variant = `${latestPlayerIdRef.current}\0compressed\0${imageDataId(compressed.data)}:${compressed.format}`;
          const fullCacheKey = DecodedImageBitmapCache.makeKey(event.topic, receiveTimeNs, variant);
          const scaledCacheKey =
            plan.resizeWidth != undefined
              ? DecodedImageBitmapCache.makeKey(
                  event.topic,
                  receiveTimeNs,
                  `${variant}\0w${plan.resizeWidth}`,
                )
              : undefined;

          // Always prefer an already-cached full-resolution bitmap if present (0ms hit!).
          let cacheKey = fullCacheKey;
          let bitmap = cache.get(fullCacheKey);
          let fromCache = bitmap != undefined;
          let wasScaled = false;
          if (!bitmap && scaledCacheKey != undefined) {
            cacheKey = scaledCacheKey;
            bitmap = cache.get(scaledCacheKey);
            fromCache = bitmap != undefined;
            wasScaled = true;
          }
          if (!bitmap) {
            // Decode directly via createImageBitmap (runs off-main-thread on Blink's C++ image
            // decoder pool without copying 200KB JPEGs through a JS Worker Comlink round-trip!).
            bitmap = await decodeCompressedImageToBitmap(compressed, plan.resizeWidth);
            fromCache = false;
            wasScaled = plan.resizeWidth != undefined;
          }
          const viewport = viewportRef.current;
          if (!isStillCurrent() || !viewport) {
            if (!fromCache && !isCachedImageBitmap(bitmap)) {
              bitmap.close();
            }
            return;
          }
          const shouldCache = !isPlayingRef.current;
          const canonicalBitmap = fromCache
            ? bitmap
            : shouldCache
              ? cache.set(cacheKey, event.topic, bitmap)
              : bitmap;
          const meta: FastImageFrameMeta = {
            topic: event.topic,
            receiveTime: event.receiveTime,
            timestamp: getTimestampFromImage(event.message),
            event,
          };
          let logicalWidth = wasScaled
            ? (plan.logicalWidth ?? canonicalBitmap.width)
            : canonicalBitmap.width;
          let logicalHeight = wasScaled
            ? (plan.logicalHeight ?? canonicalBitmap.height)
            : canonicalBitmap.height;
          if (
            wasScaled &&
            plan.logicalWidth != undefined &&
            plan.logicalHeight != undefined &&
            plan.logicalWidth !== plan.logicalHeight &&
            canonicalBitmap.width !== canonicalBitmap.height &&
            plan.logicalWidth > plan.logicalHeight !==
              canonicalBitmap.width > canonicalBitmap.height
          ) {
            // createImageBitmap applies EXIF orientations 5-8 (swapping W/H); match logical axes.
            logicalWidth = plan.logicalHeight;
            logicalHeight = plan.logicalWidth;
          }
          commitOrStageNonVideo({
            input: {
              kind: "bitmap",
              bitmap: canonicalBitmap,
              width: logicalWidth,
              height: logicalHeight,
            },
            meta,
            annotationsByTopic,
            receiveTimeNs,
            epoch,
            seq,
            compressedEvent: event as MessageEvent<CompressedImage>,
            compressedWasScaled: wasScaled,
            cacheKeyToPin: fromCache || shouldCache ? cacheKey : undefined,
          });
          // If playback paused or the user zoomed while this scaled decode was in flight,
          // immediately upgrade THIS frame (never an older frame!) to full native resolution.
          if (
            wasScaled &&
            (!isPlayingRef.current || viewportRef.current?.hasModifiedView() === true) &&
            pendingNonVideoRef.current == undefined
          ) {
            latestEnqueueNonVideoRef.current?.(event, undefined, "full");
          }
        } catch (error: unknown) {
          log.warn("Failed to decode compressed image:", error);
          if (isStillCurrent()) {
            layerErrorsRef.current?.add(
              IMAGE_TOPIC_PATH,
              DECODE_IMAGE_ERR_KEY,
              `Error decoding image: ${String(error)}`,
            );
            if (viewportRef.current instanceof FastImageViewport) {
              viewportRef.current.flushStagedAnnotations();
            }
          }
        }
        return;
      }

      if (REMOTE_VIDEO_FRAME_REFERENCE_DATATYPES.has(event.schemaName)) {
        const ref = event.message as RemoteVideoFrameReference;
        try {
          const frame = await getRemoteVideoFrame(ref);
          const viewport = viewportRef.current;
          if (!isStillCurrent() || !viewport) {
            closeVideoFrameSafe(frame);
            return;
          }
          const { width, height } = getVideoFrameDimensions(frame);
          const meta: FastImageFrameMeta = {
            topic: event.topic,
            receiveTime: event.receiveTime,
            timestamp: getTimestampFromImage(event.message),
            event,
          };
          commitOrStageNonVideo({
            input: { kind: "video-frame", frame, borrowed: false, width, height },
            meta,
            annotationsByTopic,
            receiveTimeNs: toNanoSec(event.receiveTime),
            epoch,
            seq,
          });
        } catch (error: unknown) {
          log.warn("Failed to fetch remote video frame:", error);
          if (isStillCurrent()) {
            layerErrorsRef.current?.add(
              IMAGE_TOPIC_PATH,
              DECODE_IMAGE_ERR_KEY,
              `Error decoding image: ${String(error)}`,
            );
            if (viewportRef.current instanceof FastImageViewport) {
              viewportRef.current.flushStagedAnnotations();
            }
          }
        }
      }
    },
    [commitOrStageNonVideo, computePlaybackCompressedPlan],
  );

  const scheduleNonVideoDrain = useCallback(
    (mode: "immediate" | "microtask" = "microtask") => {
      if (activeNonVideoGenRef.current != undefined || !viewportRef.current) {
        return;
      }
      const startNext = () => {
        if (activeNonVideoGenRef.current != undefined) {
          return;
        }
        const pending = pendingNonVideoRef.current;
        pendingNonVideoRef.current = undefined;
        if (pending == undefined || !viewportRef.current) {
          return;
        }
        const gen = nonManagedDecodeGenRef.current;
        if (
          pending.epoch !== nonVideoEpochRef.current ||
          pending.event.topic !== latestSettingsRef.current.imageTopic
        ) {
          return;
        }
        activeNonVideoGenRef.current = gen;
        void decodeAndPresentNonVideo(
          pending.event,
          pending.annotationsByTopic,
          gen,
          pending.epoch,
          pending.seq,
          pending.resolution ?? "auto",
        ).finally(() => {
          if (activeNonVideoGenRef.current === gen) {
            activeNonVideoGenRef.current = undefined;
          }
          if (pendingNonVideoRef.current != undefined) {
            scheduleNonVideoDrain("immediate");
          }
        });
      };

      if (mode === "immediate" && !nonVideoMicrotaskRef.current) {
        startNext();
        return;
      }
      if (nonVideoMicrotaskRef.current) {
        return;
      }
      nonVideoMicrotaskRef.current = true;
      queueMicrotask(() => {
        nonVideoMicrotaskRef.current = false;
        startNext();
      });
    },
    [decodeAndPresentNonVideo],
  );

  const enqueueNonVideoImage = useCallback(
    (
      event: MessageEvent<AnyImage>,
      annotationsByTopic: MessageRenderState["annotationsByTopic"],
      resolution: "auto" | "full" = "auto",
    ) => {
      const seq = ++nonVideoSeqRef.current;
      const epoch = nonVideoEpochRef.current;
      pendingNonVideoRef.current = { event, annotationsByTopic, epoch, seq, resolution };
      // Start CompressedImage C++ off-thread decode immediately on idle ticks so it completes
      // before SyncPresentationCoordinator's vsync rAF fires; keep RawImage on microtask so
      // synchronous main-thread fallback errors never fire inside MessagePipeline dispatch().
      scheduleNonVideoDrain(isCompressedImageEvent(event.schemaName) ? "immediate" : "microtask");
    },
    [scheduleNonVideoDrain],
  );
  latestEnqueueNonVideoRef.current = enqueueNonVideoImage;

  // Sync MessageHandler outputs (annotations, cameraInfo, non-video images, missing-sync errors)
  // straight into FastImageViewport without touching React state.
  useEffect(() => {
    const handler = messageHandlerRef.current;
    const errors = layerErrorsRef.current;
    if (!handler || !errors) {
      return;
    }

    const onMessageState = (
      newState: MessageRenderState,
      oldState: MessageRenderState | undefined,
    ) => {
      const viewport = viewportRef.current;
      const selectedTopic =
        latestSettingsRef.current.imageTopic != undefined
          ? latestTopicsByNameRef.current.get(latestSettingsRef.current.imageTopic)
          : undefined;
      const isCompressedVideoTopic =
        selectedTopic != undefined &&
        topicIsConvertibleToSchema(selectedTopic, COMPRESSED_VIDEO_DATATYPES);

      // Update cameraInfo and validate PinholeCameraModel errors
      if (newState.cameraInfo !== oldState?.cameraInfo) {
        lastCameraInfoRef.current = newState.cameraInfo;
        if (newState.cameraInfo != undefined) {
          errors.remove(CALIBRATION_TOPIC_PATH, MISSING_CAMERA_INFO);
          try {
            // Validate camera info with PinholeCameraModel so invalid calibration surfaces exact error.
            new PinholeCameraModel(newState.cameraInfo);
            errors.remove(CALIBRATION_TOPIC_PATH, CAMERA_MODEL);
            lastCameraInfoValidRef.current = true;
            viewport?.setCameraInfo(newState.cameraInfo);
          } catch (errUnknown) {
            lastCameraInfoValidRef.current = false;
            errors.add(CALIBRATION_TOPIC_PATH, CAMERA_MODEL, (errUnknown as Error).message);
            viewport?.setCameraInfo(undefined);
          }
          checkCameraFrameIdMatch(lastDisplayedMetaRef.current?.event.message);
        } else {
          lastCameraInfoValidRef.current = false;
          viewport?.setCameraInfo(undefined);
        }
      }

      // Sync annotation settings errors & Layer 1 overlay
      if (newState.annotationsByTopic != undefined) {
        for (const topic of newState.annotationsByTopic.keys()) {
          errors.remove(["imageAnnotations", topic], MISSING_SYNCHRONIZED_ANNOTATION);
        }
        if (stagingManagedAnnotationsRef.current && viewport instanceof FastImageViewport) {
          // Stage annotations so Layer 1 paints atomically with Layer 0 on handleImperativeCommit.
          viewport.stageAnnotations(newState.annotationsByTopic);
        } else {
          viewport?.setAnnotations(newState.annotationsByTopic);
        }
      }
      for (const topic of newState.presentAnnotationTopics ?? []) {
        errors.remove(["imageAnnotations", topic], MISSING_SYNCHRONIZED_ANNOTATION);
      }
      for (const topic of newState.missingAnnotationTopics ?? []) {
        errors.add(
          ["imageAnnotations", topic],
          MISSING_SYNCHRONIZED_ANNOTATION,
          "Waiting for annotation message with timestamp matching image. Turn off “Sync annotations” to display annotations regardless of timestamp.",
        );
      }
      if (
        newState.missingAnnotationTopics != undefined &&
        newState.missingAnnotationTopics.length > 0
      ) {
        viewport?.setAnnotations(new Map());
        if (!isCompressedVideoTopic) {
          invalidateNonVideoDecodes();
          lastDisplayedMetaRef.current = undefined;
          lastRawImageEventRef.current = undefined;
          viewport?.clearDisplay();
        }
      }

      // Non-CompressedVideo images arrive via MessageHandler state
      if (
        newState.image != undefined &&
        newState.image.message !== oldState?.image?.message &&
        !COMPRESSED_VIDEO_DATATYPES.has(newState.image.schemaName)
      ) {
        enqueueNonVideoImage(newState.image, newState.annotationsByTopic);
      }
    };

    handler.addListener(onMessageState);
    return () => {
      handler.removeListener(onMessageState);
    };
  }, [checkCameraFrameIdMatch, enqueueNonVideoImage, invalidateNonVideoDecodes]);

  // Present a synchronized VideoFrame (borrowed during live commit, or owned if deferred).
  const presentManagedVideoFrame = useCallback(
    (
      topic: string,
      frame: VideoFrame,
      ownership: "borrowed" | "owned",
      event: MessageEvent<CompressedVideo>,
      receiveTimeNs: bigint,
      mediaTimeNs: bigint,
      logicalWidth?: number,
      logicalHeight?: number,
    ) => {
      const borrowed = ownership === "borrowed";
      const viewport = viewportRef.current;
      if (!viewport) {
        if (!borrowed) {
          closeVideoFrameSafe(frame);
        }
        return;
      }
      const frameDims = getVideoFrameDimensions(frame);
      const width = logicalWidth != undefined && logicalWidth > 0 ? logicalWidth : frameDims.width;
      const height =
        logicalHeight != undefined && logicalHeight > 0 ? logicalHeight : frameDims.height;
      const timestamp = getTimestampFromImage(event.message);
      const meta: FastImageFrameMeta = {
        topic,
        receiveTime: event.receiveTime,
        timestamp,
        event,
      };
      clearRemoveImageTimeout();
      lastRawImageEventRef.current = undefined;
      lastManagedFrameIsPreviewRef.current = false;
      lastDisplayedMetaRef.current = meta;
      checkCameraFrameIdMatch(event.message);

      viewport.presentFrame({ kind: "video-frame", frame, borrowed, width, height }, meta);
      messageHandlerRef.current?.updateImageState(event, event.message);
      latestDiagnosticsRef.current?.displayed(
        panelId,
        topic,
        receiveTimeNs,
        mediaTimeNs,
        diagnosticsOwnerRef.current,
      );
    },
    [checkCameraFrameIdMatch, clearRemoveImageTimeout, panelId],
  );

  // Present a borrowed paused micro-ring ImageBitmap preview with logical source dimensions.
  const presentManagedPreviewBitmap = useCallback(
    (
      topic: string,
      bitmap: ImageBitmap,
      logicalWidth: number | undefined,
      logicalHeight: number | undefined,
      event: MessageEvent<CompressedVideo>,
      receiveTimeNs: bigint,
      mediaTimeNs: bigint,
    ) => {
      const viewport = viewportRef.current;
      if (!viewport) {
        return;
      }
      const width = logicalWidth != undefined && logicalWidth > 0 ? logicalWidth : bitmap.width;
      const height =
        logicalHeight != undefined && logicalHeight > 0 ? logicalHeight : bitmap.height;
      const timestamp = getTimestampFromImage(event.message);
      const meta: FastImageFrameMeta = {
        topic,
        receiveTime: event.receiveTime,
        timestamp,
        event,
      };
      clearRemoveImageTimeout();
      lastRawImageEventRef.current = undefined;
      lastManagedFrameIsPreviewRef.current = true;
      lastDisplayedMetaRef.current = meta;
      checkCameraFrameIdMatch(event.message);

      viewport.presentFrame({ kind: "bitmap", bitmap, borrowed: true, width, height }, meta);
      messageHandlerRef.current?.updateImageState(event, event.message);
      latestDiagnosticsRef.current?.displayed(
        panelId,
        topic,
        receiveTimeNs,
        mediaTimeNs,
        diagnosticsOwnerRef.current,
      );
    },
    [checkCameraFrameIdMatch, clearRemoveImageTimeout, panelId],
  );

  const flushDeferredSyncCandidateIfReady = useCallback(() => {
    const deferred = deferredSyncCandidateRef.current;
    const handler = messageHandlerRef.current;
    if (deferred == undefined || handler == undefined) {
      return;
    }
    if (!handler.canDisplayImage(deferred.event)) {
      return;
    }
    deferredSyncCandidateRef.current = undefined;
    presentManagedVideoFrame(
      deferred.event.topic,
      deferred.frame,
      "owned",
      deferred.event,
      deferred.receiveTimeNs,
      deferred.mediaTimeNs,
    );
  }, [presentManagedVideoFrame]);

  // Master rAF imperative callback from SyncPresentationCoordinator — 0 React re-renders!
  const handleImperativeCommit = useCallback(
    (payload: ImperativeCommitPayload) => {
      const topic = latestSettingsRef.current.imageTopic;
      if (topic == undefined) {
        return;
      }
      const slot: TopicPresentationSlot | undefined = payload.slots.get(topic);
      if (slot == undefined) {
        return;
      }

      clearRemoveImageTimeout();
      const hud = hudManagerRef.current;
      const errors = layerErrorsRef.current;
      const handler = messageHandlerRef.current;
      const viewport = viewportRef.current;

      const slotCatchUp = slot as CatchUpMetadata;
      const payloadCatchUp = payload as CatchUpMetadata;
      const isCatchingUp =
        slotCatchUp.isCatchingUp === true || payloadCatchUp.isCatchingUp === true;
      const catchUpLagMs = slotCatchUp.lagMs ?? payloadCatchUp.lagMs;

      const syncCatchUpIndicator = () => {
        if (isCatchingUp) {
          const roundedLagMs =
            typeof catchUpLagMs === "number" && Number.isFinite(catchUpLagMs) && catchUpLagMs > 0
              ? Math.round(catchUpLagMs)
              : undefined;
          hud?.displayIfTrue(true, {
            id: SYNC_CATCHING_UP_HUD_ID,
            displayType: "notice",
            group: IMAGE_MODE_HUD_GROUP_ID,
            getMessage: () =>
              roundedLagMs != undefined
                ? `Catching up (${roundedLagMs} ms behind)`
                : "Catching up\u2026",
          });
        } else {
          hud?.removeHUDItem(SYNC_CATCHING_UP_HUD_ID);
        }
      };

      const flushStagedAnnotationsIfNeeded = () => {
        if (viewport instanceof FastImageViewport) {
          viewport.flushStagedAnnotations();
        }
      };

      const handleFrameSlot = (
        readySlot: Extract<TopicPresentationSlot, { status: "ready" | "stale_source" }>,
      ) => {
        reorderedFrameRef.current =
          readySlot.status === "ready" &&
          readySlot.reorderedTargetNs != undefined &&
          (readySlot.frame != undefined || readySlot.unchanged === true)
            ? {
                epoch: payload.epoch,
                topic,
                receiveTimeNs: readySlot.receiveTimeNs,
                targetTimeNs: readySlot.reorderedTargetNs,
              }
            : undefined;
        const previewMeta = readySlot as PreviewSlotMetadata;
        if (readySlot.frame == undefined) {
          const previewBitmap = previewMeta.previewBitmap;
          if (previewBitmap == undefined) {
            flushStagedAnnotationsIfNeeded();
            return;
          }
          if (handler != undefined && !handler.canDisplayImage(readySlot.event)) {
            handler.recordCompressedVideo(readySlot.event);
            handler.refreshHUD();
            return;
          }
          clearDeferredSyncCandidate();
          lastCommittedEpochRef.current = payload.epoch;
          presentManagedPreviewBitmap(
            topic,
            previewBitmap,
            previewMeta.logicalWidth,
            previewMeta.logicalHeight,
            readySlot.event,
            readySlot.receiveTimeNs,
            readySlot.mediaTimeNs,
          );
          return;
        }
        if (handler != undefined && !handler.canDisplayImage(readySlot.event)) {
          // synchronize: true and matching annotations have not arrived yet.
          // Clone and hold at most 1 deferred candidate VideoFrame (closing any prior candidate).
          clearDeferredSyncCandidate();
          try {
            const cloned = readySlot.frame.clone();
            deferredSyncCandidateRef.current = {
              frame: cloned,
              event: readySlot.event,
              receiveTimeNs: readySlot.receiveTimeNs,
              mediaTimeNs: readySlot.mediaTimeNs,
            };
          } catch (error: unknown) {
            log.warn("Failed to clone deferred synchronized VideoFrame:", error);
          }
          handler.recordCompressedVideo(readySlot.event);
          handler.refreshHUD();
          return;
        }
        clearDeferredSyncCandidate();
        lastCommittedEpochRef.current = payload.epoch;
        presentManagedVideoFrame(
          topic,
          readySlot.frame,
          "borrowed",
          readySlot.event,
          readySlot.receiveTimeNs,
          readySlot.mediaTimeNs,
          previewMeta.logicalWidth,
          previewMeta.logicalHeight,
        );
      };

      switch (slot.status) {
        case "ready": {
          hud?.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
          hud?.removeHUDItem(SYNC_RECOVERING_HUD_ID);
          hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
          syncCatchUpIndicator();
          errors?.remove(IMAGE_TOPIC_PATH, SYNC_DECODE_ERROR_ID);
          hud?.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
          hud?.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
          handleFrameSlot(slot);
          break;
        }
        case "stale_source": {
          hud?.removeHUDItem(SYNC_RECOVERING_HUD_ID);
          hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
          hud?.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
          hud?.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
          syncCatchUpIndicator();
          const lagMs = Math.round(slot.skewMs);
          hud?.displayIfTrue(true, {
            id: SYNC_STALE_SOURCE_HUD_ID,
            displayType: "notice",
            group: IMAGE_MODE_HUD_GROUP_ID,
            getMessage: () =>
              slot.streamEnded
                ? t("threeDee:streamEndedFrame", { lagMs })
                : t("threeDee:staleSourceFrame", { lagMs }),
          });
          if (slot.clearDisplay) {
            clearDeferredSyncCandidate();
            lastCommittedEpochRef.current = undefined;
            lastDisplayedMetaRef.current = undefined;
            viewport?.clearDisplay();
          } else {
            handleFrameSlot(slot);
          }
          break;
        }
        case "no_frame_before_t": {
          clearSyncHudItems();
          clearDeferredSyncCandidate();
          lastCommittedEpochRef.current = undefined;
          lastDisplayedMetaRef.current = undefined;
          viewport?.clearDisplay();
          break;
        }
        case "waiting_keyframe": {
          hud?.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
          hud?.removeHUDItem(SYNC_RECOVERING_HUD_ID);
          hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
          syncCatchUpIndicator();
          flushStagedAnnotationsIfNeeded();
          const diag = latestDiagnosticsRef.current;
          if (diag != undefined) {
            diag.panel(panelId, topic).status = "waiting";
          }
          break;
        }
        case "decoder_recovering": {
          hud?.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
          hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
          syncCatchUpIndicator();
          flushStagedAnnotationsIfNeeded();
          hud?.displayIfTrue(true, {
            id: SYNC_RECOVERING_HUD_ID,
            displayType: "notice",
            group: IMAGE_MODE_HUD_GROUP_ID,
            getMessage: () => t("threeDee:decoderRecovering"),
          });
          break;
        }
        case "decoder_stalled": {
          hud?.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
          hud?.removeHUDItem(SYNC_RECOVERING_HUD_ID);
          syncCatchUpIndicator();
          flushStagedAnnotationsIfNeeded();
          if (isCatchingUp) {
            hud?.removeHUDItem(SYNC_STALLED_HUD_ID);
          } else {
            const lagMs = Math.round(slot.stallDurationMs);
            hud?.displayIfTrue(true, {
              id: SYNC_STALLED_HUD_ID,
              displayType: "notice",
              group: IMAGE_MODE_HUD_GROUP_ID,
              getMessage: () => t("threeDee:decoderStalled", { lagMs }),
            });
          }
          break;
        }
        case "error": {
          clearSyncHudItems();
          flushStagedAnnotationsIfNeeded();
          errors?.add(IMAGE_TOPIC_PATH, SYNC_DECODE_ERROR_ID, slot.error);
          break;
        }
      }
    },
    [
      clearDeferredSyncCandidate,
      clearRemoveImageTimeout,
      clearSyncHudItems,
      panelId,
      presentManagedPreviewBitmap,
      presentManagedVideoFrame,
    ],
  );

  // Dispose unmanaged fallback CompressedVideoController + WorkerImageDecoder.
  const disposeUnmanagedVideoFallback = useCallback(() => {
    unmanagedDecodeReqIdRef.current++;
    unmanagedControllerRef.current?.dispose();
    unmanagedControllerRef.current = undefined;
    unmanagedControllerTopicRef.current = undefined;
    unmanagedDecoderRef.current?.terminate();
    unmanagedDecoderRef.current = undefined;
  }, []);

  const ensureUnmanagedController = useCallback(
    (topic: string): CompressedVideoController => {
      if (
        unmanagedControllerRef.current != undefined &&
        unmanagedControllerTopicRef.current === topic
      ) {
        return unmanagedControllerRef.current;
      }
      disposeUnmanagedVideoFallback();
      const getDecoder = (): WorkerImageDecoder => {
        unmanagedDecoderRef.current ??= new WorkerImageDecoder();
        return unmanagedDecoderRef.current;
      };
      const displayFrames: CompressedVideoDisplayFrames = async (
        frames: readonly CompressedVideoFrameEvent[],
        _mode,
        options?: SetCompressedVideoFramesOptions,
      ): Promise<ImageSetImageResult> => {
        const target = frames[frames.length - 1];
        if (!target) {
          return { ok: false, reason: "failed" };
        }
        const requestId = ++unmanagedDecodeReqIdRef.current;
        const inputs: DecodeVideoFrameInput[] = frames.map((event) => ({
          frame: normalizeCompressedVideo(event.message),
          receiveTime: toNanoSec(event.receiveTime),
        }));
        try {
          const result = await getDecoder().decodeVideoFrames({
            frames: inputs,
            requestId,
            targetFrameTimeoutMs: FALLBACK_DECODE_TIMEOUT_MS,
          });
          if (result.type === "TargetFrame" || result.type === "IntermediateFrame") {
            const eventToPresent =
              result.batchIndex != undefined ? (frames[result.batchIndex] ?? target) : target;
            if (
              unmanagedDecodeReqIdRef.current !== requestId ||
              eventToPresent.topic !== latestSettingsRef.current.imageTopic ||
              !viewportRef.current
            ) {
              closeVideoFrameSafe(result.frame);
              return { ok: false, reason: "stale" };
            }
            const handler = messageHandlerRef.current;
            if (handler != undefined && !handler.canDisplayImage(eventToPresent)) {
              clearDeferredSyncCandidate();
              deferredSyncCandidateRef.current = {
                frame: result.frame,
                event: eventToPresent,
                receiveTimeNs: toNanoSec(eventToPresent.receiveTime),
                mediaTimeNs: toNanoSec(getTimestampFromImage(eventToPresent.message)),
              };
              handler.recordCompressedVideo(eventToPresent);
              handler.refreshHUD();
              return { ok: true, decodedFrame: eventToPresent };
            }
            clearDeferredSyncCandidate();
            const { width, height } = getVideoFrameDimensions(result.frame);
            const meta: FastImageFrameMeta = {
              topic: eventToPresent.topic,
              receiveTime: eventToPresent.receiveTime,
              timestamp: getTimestampFromImage(eventToPresent.message),
              event: eventToPresent,
            };
            clearRemoveImageTimeout();
            lastRawImageEventRef.current = undefined;
            lastDisplayedMetaRef.current = meta;
            checkCameraFrameIdMatch(eventToPresent.message);
            viewportRef.current.presentFrame(
              { kind: "video-frame", frame: result.frame, borrowed: false, width, height },
              meta,
            );
            options?.onDecoded?.();
            options?.updateImageState?.(eventToPresent);
            handler?.updateImageState(eventToPresent, eventToPresent.message);
            latestDiagnosticsRef.current?.displayed(
              panelId,
              eventToPresent.topic,
              toNanoSec(eventToPresent.receiveTime),
              toNanoSec(meta.timestamp),
              diagnosticsOwnerRef.current,
            );
            return { ok: true, decodedFrame: eventToPresent };
          }
          if (result.type === "Timeout") {
            return { ok: false, reason: "timeout" };
          }
          if (result.type === "FrameOutOfOrder") {
            return { ok: false, reason: "frame-out-of-order" };
          }
          return { ok: false, reason: "stale" };
        } catch (error: unknown) {
          log.warn("Unmanaged compressed video decode failed:", error);
          return { ok: false, reason: "failed" };
        }
      };

      const onSeekKeyframeSearchChange = ({ active }: SeekKeyframeSearchState) => {
        if (!active) {
          return;
        }
        clearRemoveImageTimeout();
        hudManagerRef.current?.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
        hudManagerRef.current?.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
      };

      const syncRendererFacade = (): UnmanagedControllerRenderer => {
        const ctx = getMessagePipeline();
        const cur = ctx.playerState.activeData?.currentTime;
        const start = ctx.playerState.activeData?.startTime;
        const session = latestDiagnosticsRef.current;
        const facade = (unmanagedRendererFacadeRef.current ??= {
          diagnostics: session ? { session, panelId } : undefined,
          currentTime: cur != undefined ? toNanoSec(cur) : 0n,
          startTime: start != undefined ? toNanoSec(start) : undefined,
          subscribeMessageRange: ctx.subscribeMessageRange,
          isPlaybackStopped: () => getMessagePipeline().playerState.activeData?.isPlaying !== true,
          acquireKeyframeSearchLock: () => acquireKeyframeSearchLock(),
        });
        facade.diagnostics = session ? { session, panelId } : undefined;
        facade.currentTime = cur != undefined ? toNanoSec(cur) : 0n;
        facade.startTime = start != undefined ? toNanoSec(start) : undefined;
        facade.subscribeMessageRange = ctx.subscribeMessageRange;
        return facade;
      };

      const controller = new CompressedVideoController({
        topic,
        renderer: syncRendererFacade(),
        displayFrames,
        resetDecoder: () => {
          void unmanagedDecoderRef.current?.resetVideoDecoder();
        },
        cancelLateTarget: () => {
          void unmanagedDecoderRef.current?.cancelTargetFrame(unmanagedDecodeReqIdRef.current);
        },
        onSeekKeyframeSearchChange,
      });

      if (getMessagePipeline().playerState.activeData?.isPlaying !== true) {
        controller.handleSeek();
      }
      unmanagedControllerRef.current = controller;
      unmanagedControllerTopicRef.current = topic;
      return controller;
    },
    [
      acquireKeyframeSearchLock,
      checkCameraFrameIdMatch,
      clearDeferredSyncCandidate,
      clearRemoveImageTimeout,
      disposeUnmanagedVideoFallback,
      getMessagePipeline,
      panelId,
    ],
  );

  // Helper to update FPS pill directly on DOM node (0 React re-renders).
  const updateFpsDom = useCallback(
    (ctx: MessagePipelineContext, mode: "normal" | "force" = "normal") => {
      const span = fpsValueRef.current;
      const topic = latestSettingsRef.current.imageTopic;
      if (!span || topic == undefined) {
        return;
      }

      const activeData = ctx.playerState.activeData;
      const isStatic = ctx.playerState.capabilities.includes(PlayerCapabilities.playbackControl);
      let nextFrequency: number | undefined;

      if (activeData != undefined) {
        const stat = activeData.topicStats.get(topic);
        if (isStatic) {
          if (stat != undefined) {
            const duration = subtractTimes(activeData.endTime, activeData.startTime);
            nextFrequency = calculateStaticTopicFrequency(
              stat.numMessages,
              stat.firstMessageTime,
              stat.lastMessageTime,
              duration,
            );
          }
          if (nextFrequency == undefined) {
            const topicMeta = latestTopicsByNameRef.current.get(topic);
            if (topicMeta?.messageFrequency != undefined && topicMeta.messageFrequency > 0) {
              nextFrequency = topicMeta.messageFrequency;
            }
          }
        } else {
          const live = liveFpsStateRef.current;
          if (live.playerId !== ctx.playerState.playerId || live.topic !== topic) {
            live.playerId = ctx.playerState.playerId;
            live.topic = topic;
            live.lastSampleMs = undefined;
            live.sample = undefined;
            live.text = EM_DASH;
          }
          const nowMs = Date.now();
          if (
            mode !== "force" &&
            live.lastSampleMs != undefined &&
            nowMs - live.lastSampleMs < LIVE_FPS_THROTTLE_MS
          ) {
            return;
          }
          live.lastSampleMs = nowMs;
          if (stat != undefined) {
            const nowTime = fromMillis(nowMs);
            if (live.sample == undefined) {
              live.sample = { time: nowTime, count: stat.numMessages, frequency: undefined };
            } else {
              const delta = stat.numMessages - live.sample.count;
              if (delta > 0) {
                const timeDelta = subtractTimes(nowTime, live.sample.time);
                const rawFreq = calculateLiveTopicFrequency(delta, timeDelta);
                if (rawFreq != undefined) {
                  live.sample.frequency = smoothTopicFrequency(live.sample.frequency, rawFreq);
                  live.sample.count = stat.numMessages;
                  live.sample.time = nowTime;
                }
              }
            }
            nextFrequency = live.sample.frequency;
          }
        }
      }

      const nextText = formatFrequency(nextFrequency);
      if (nextText !== lastFpsTextRef.current) {
        lastFpsTextRef.current = nextText;
        span.textContent = nextText;
      }
    },
    [],
  );

  // Mount FastImageViewport once per panel lifetime.
  useEffect(() => {
    const mountEl = canvasMountRef.current;
    if (!mountEl || configTooNew) {
      return;
    }

    const factory = createViewport ?? ((cbs) => new FastImageViewport(cbs));
    const viewport = factory({
      onViewModifiedChange: (modified) => {
        setHasModifiedView(modified);
        if (modified) {
          const lastCompressed = lastCompressedImageEventRef.current;
          if (pendingNonVideoRef.current != undefined) {
            pendingNonVideoRef.current.resolution = "full";
          } else if (
            activeNonVideoGenRef.current == undefined &&
            lastCompressedImageScaledRef.current &&
            lastCompressed != undefined &&
            lastCompressed.topic === latestSettingsRef.current.imageTopic
          ) {
            // Immediately upgrade playback-downscaled CompressedImage to full native resolution on zoom.
            latestEnqueueNonVideoRef.current?.(lastCompressed, undefined, "full");
          }
        }
        latestSegmentationRef.current?.notifyFrame();
      },
      onViewportStateChange: (state) => {
        latestViewportStateRef.current = state;
        if (canRegisterWithSyncRef.current) {
          latestSyncCoordinatorRef.current?.setParticipantViewport(panelId, state);
        }
        latestSegmentationRef.current?.notifyFrame();
      },
      onFramePresented: () => {
        latestSegmentationRef.current?.notifyFrame();
      },
      onPickAnnotation: (hits, clientPos) => {
        setClickedPosition(clientPos);
        setPickedAnnotations(hits);
        const single = hits.length === 1 ? hits[0] : undefined;
        setSelectedAnnotation(single);
      },
    });
    viewportRef.current = viewport;
    if (viewport instanceof FastImageViewport) {
      viewport.setPausedFrameProvider(() => {
        const topic = latestSettingsRef.current.imageTopic;
        if (topic == undefined || !isTopicManagedNow(topic)) {
          return undefined;
        }
        const cloned = latestSyncCoordinatorRef.current?.clonePausedFrame(topic);
        if (!cloned) {
          return undefined;
        }
        const meta = viewport.getDisplayedMetadata();
        if (
          meta?.topic !== topic ||
          toNanoSec(meta.receiveTime) !== toNanoSec(cloned.event.receiveTime)
        ) {
          cloned.frame.close();
          cloned.onFrameClosed();
          return undefined;
        }
        return { frame: cloned.frame, onFrameClosed: cloned.onFrameClosed };
      });
      viewport.setSegmentationMaskBridge(latestSegmentationRef.current);
    }
    viewport.setSettings(buildViewSettings());
    viewport.setTabVisible(tabVisible);
    viewport.mount(mountEl);

    const updatePanelCount = () => {
      viewport.setPlaybackActive(
        isPlayingRef.current,
        viewportCountListeners.size,
        playbackSpeedRef.current,
      );
    };
    viewportCountListeners.add(updatePanelCount);
    for (const update of viewportCountListeners) {
      update();
    }

    return () => {
      viewportCountListeners.delete(updatePanelCount);
      for (const update of viewportCountListeners) {
        update();
      }
      clearRemoveImageTimeout();
      clearDeferredSyncCandidate();
      invalidateNonVideoDecodes();
      disposeUnmanagedVideoFallback();
      const bitmapCache = getSharedDecodedImageBitmapCache();
      pinnedBitmapKeyRef.current = undefined;
      bitmapCache.unpin(panelId);
      bitmapCache.unpin(stagedPinKey);
      viewport.dispose();
      if (viewportRef.current === viewport) {
        viewportRef.current = undefined;
      }
      lastDisplayedMetaRef.current = undefined;
      lastCommittedEpochRef.current = undefined;
      lastRawImageEventRef.current = undefined;
      lastCompressedImageEventRef.current = undefined;
      lastCompressedImageScaledRef.current = false;
      lastManagedFrameIsPreviewRef.current = false;
      segmentationCaptureRef.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Viewport mounts once for panel lifetime (or configTooNew change).
  }, [configTooNew, createViewport, panelId]);

  // Synchronously flush staged CompressedImage/RawImage frames on the exact vsync commit where
  // SyncPresentationCoordinator updates presentedTimeStore (eliminates mixed-codec sync skew!).
  useEffect(() => {
    if (configTooNew) {
      return;
    }
    return subscribePresentedTime((nextTime) => {
      if (nextTime != undefined && stagedNonVideoRef.current != undefined) {
        flushStagedNonVideo(toNanoSec(nextTime));
      }
    });
  }, [configTooNew, flushStagedNonVideo, subscribePresentedTime]);

  // Keep native 2D segmentation mask bridge synchronized when segmentation host attaches/detaches.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport instanceof FastImageViewport) {
      viewport.setSegmentationMaskBridge(configTooNew ? undefined : segmentation);
    }
  }, [configTooNew, segmentation]);

  // Propagate TabVisibilityContext changes to FastImageViewport -> SyncPresentationCoordinator.
  useEffect(() => {
    viewportRef.current?.setTabVisible(tabVisible);
  }, [tabVisible]);

  // Propagate view settings & re-decode RawImage ONLY when raw colorMode fields actually change.
  const rawColorModeKey = getRawColorModeKey(imageModeSettings);
  const prevRawColorModeKeyRef = useRef<string>(rawColorModeKey);
  useEffect(() => {
    viewportRef.current?.setSettings(buildViewSettings());
    if (prevRawColorModeKeyRef.current !== rawColorModeKey) {
      prevRawColorModeKeyRef.current = rawColorModeKey;
      const lastRaw = lastRawImageEventRef.current;
      if (lastRaw != undefined && lastRaw.topic === imageModeSettings.imageTopic) {
        enqueueNonVideoImage(lastRaw, undefined);
      }
    }
  }, [
    buildViewSettings,
    enqueueNonVideoImage,
    imageModeSettings,
    rawColorModeKey,
    backgroundColor,
    colorScheme,
  ]);

  // Propagate picking enabled state when Inspections toolbar opens/closes.
  useEffect(() => {
    viewportRef.current?.setPickingEnabled(interactionsTabType != undefined);
    if (interactionsTabType == undefined) {
      setSelectedAnnotation(undefined);
      setPickedAnnotations([]);
    }
  }, [interactionsTabType]);

  // Write/clear SELECTED_ID_VARIABLE when selected annotation changes (never clobbers on mount).
  const hadSelectedAnnotationRef = useRef(false);
  useEffect(() => {
    const setGlobalVariables = currentLayoutContext?.actions.setGlobalVariables;
    if (!setGlobalVariables) {
      return;
    }
    if (selectedAnnotation != undefined) {
      hadSelectedAnnotationRef.current = true;
      const msg = selectedAnnotation.originalMessage.message as { id?: string | number };
      setGlobalVariables({ [SELECTED_ID_VARIABLE]: msg.id });
    } else if (hadSelectedAnnotationRef.current) {
      hadSelectedAnnotationRef.current = false;
      setGlobalVariables({ [SELECTED_ID_VARIABLE]: undefined });
    }
  }, [currentLayoutContext, selectedAnnotation]);

  // Keep panel default title synced to selected image topic.
  useEffect(() => {
    setDefaultPanelTitle(selectedImageTopic);
  }, [selectedImageTopic, setDefaultPanelTitle]);

  // Bind PlaybackDiagnostics / PerformanceSidebar to this panel's image topic.
  useEffect(() => {
    if (selectedImageTopic != undefined) {
      return diagnosticsSession?.bind(panelId, selectedImageTopic);
    }
    return undefined;
  }, [diagnosticsSession, panelId, selectedImageTopic]);

  // Sync MessageHandler config & available annotation topics whenever config/topics change.
  const prevTopicForClearRef = useRef<string | undefined>(selectedImageTopic);
  const prevSynchronizeRef = useRef<boolean>(imageModeSettings.synchronize);
  useEffect(() => {
    const handler = messageHandlerRef.current;
    if (!handler) {
      return;
    }
    const availableAnnotations = filterMap(studioTopics, (topic) =>
      topicIsConvertibleToSchema(topic, ALL_SUPPORTED_ANNOTATION_SCHEMAS) ? topic.name : undefined,
    );
    handler.setAvailableAnnotationTopics(availableAnnotations);

    if (prevTopicForClearRef.current !== selectedImageTopic) {
      prevTopicForClearRef.current = selectedImageTopic;
      clearRemoveImageTimeout();
      clearDeferredSyncCandidate();
      invalidateNonVideoDecodes();
      disposeUnmanagedVideoFallback();
      clearSyncHudItems();
      layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, DECODE_IMAGE_ERR_KEY);
      layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, SYNC_DECODE_ERROR_ID);
      layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, IMAGE_TOPIC_DIFFERENT_FRAME);
      lastDisplayedMetaRef.current = undefined;
      lastCommittedEpochRef.current = undefined;
      lastRawImageEventRef.current = undefined;
      lastCompressedImageEventRef.current = undefined;
      lastCompressedImageScaledRef.current = false;
      lastManagedFrameIsPreviewRef.current = false;
      segmentationCaptureRef.current = undefined;
      pinnedBitmapKeyRef.current = undefined;
      getSharedDecodedImageBitmapCache().unpin(panelId);
      viewportRef.current?.clearDisplay();
      viewportRef.current?.setAnnotations(new Map());
      lastFpsTextRef.current = "";
      updateFpsDom(getMessagePipeline(), "force");
    }

    if (prevSynchronizeRef.current !== imageModeSettings.synchronize) {
      prevSynchronizeRef.current = imageModeSettings.synchronize;
      clearDeferredSyncCandidate();
      unmanagedControllerRef.current?.resetPlaybackState();
      hudManagerRef.current?.removeGroup(IMAGE_MODE_HUD_GROUP_ID);
      if (imageModeSettings.synchronize) {
        viewportRef.current?.setAnnotations(new Map());
      }
    }

    handler.setConfig(imageModeSettings);
    if (imageModeSettings.calibrationTopic == undefined) {
      lastCameraInfoRef.current = undefined;
      lastCameraInfoValidRef.current = false;
      layerErrorsRef.current?.remove(CALIBRATION_TOPIC_PATH, MISSING_CAMERA_INFO);
      layerErrorsRef.current?.remove(CALIBRATION_TOPIC_PATH, CAMERA_MODEL);
      layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, IMAGE_TOPIC_DIFFERENT_FRAME);
      viewportRef.current?.setCameraInfo(undefined);
    } else if (!lastCameraInfoValidRef.current && lastCameraInfoRef.current == undefined) {
      layerErrorsRef.current?.add(
        CALIBRATION_TOPIC_PATH,
        MISSING_CAMERA_INFO,
        "Missing camera info for topic",
      );
    }
  }, [
    clearDeferredSyncCandidate,
    clearRemoveImageTimeout,
    clearSyncHudItems,
    disposeUnmanagedVideoFallback,
    getMessagePipeline,
    imageModeSettings,
    invalidateNonVideoDecodes,
    panelId,
    selectedImageTopic,
    studioTopics,
    updateFpsDom,
  ]);

  // Auto-select first supported image topic + best prefix-matched calibration topic when unset.
  useEffect(() => {
    if (playerIsInitializing || configTooNew) {
      return;
    }
    if (selectedImageTopic != undefined) {
      hudManagerRef.current?.removeHUDItem(NO_IMAGE_TOPICS_HUD_ITEM.id);
      return;
    }
    if (studioTopics.length === 0) {
      return;
    }
    const firstImageTopic = studioTopics.find((topic) =>
      topicIsConvertibleToSchema(topic, ALL_SUPPORTED_IMAGE_SCHEMAS),
    );
    hudManagerRef.current?.displayIfTrue(firstImageTopic == undefined, NO_IMAGE_TOPICS_HUD_ITEM);
    if (firstImageTopic != undefined) {
      const matchingCalibration = getMatchingCalibrationTopic(studioTopics, firstImageTopic.name);
      updateImageModeConfig((draft) => {
        draft.imageTopic = firstImageTopic.name;
        if (matchingCalibration != undefined) {
          draft.calibrationTopic = matchingCalibration.name;
        }
      });
    }
  }, [configTooNew, playerIsInitializing, selectedImageTopic, studioTopics, updateImageModeConfig]);

  // Register topic subscriptions with MessagePipeline (structural changes only).
  const prevSubsKeyRef = useRef<string>("");
  useEffect(() => {
    if (configTooNew) {
      return;
    }
    const subs: SubscribePayload[] = [];
    const seen = new Set<string>();
    const pushTopic = (topicName: string) => {
      if (seen.has(topicName)) {
        return;
      }
      seen.add(topicName);
      subs.push({ topic: topicName, preloadType: "partial" });
    };

    if (selectedImageTopic != undefined && topicsByName.has(selectedImageTopic)) {
      pushTopic(selectedImageTopic);
    }
    if (selectedCalibrationTopic != undefined && topicsByName.has(selectedCalibrationTopic)) {
      pushTopic(selectedCalibrationTopic);
    }
    for (const [annTopic, annCfg] of Object.entries(imageModeSettings.annotations ?? {})) {
      if (annCfg?.visible === true) {
        const tObj = topicsByName.get(annTopic);
        if (
          tObj != undefined &&
          topicIsConvertibleToSchema(tObj, ALL_SUPPORTED_ANNOTATION_SCHEMAS)
        ) {
          pushTopic(annTopic);
        }
      }
    }

    subs.sort((a, b) => a.topic.localeCompare(b.topic));
    const key = subs.map((s) => s.topic).join("\0");
    if (key !== prevSubsKeyRef.current) {
      prevSubsKeyRef.current = key;
      getMessagePipeline().setSubscriptions(panelId, subs);
    }
  }, [
    configTooNew,
    getMessagePipeline,
    imageModeSettings.annotations,
    panelId,
    selectedCalibrationTopic,
    selectedImageTopic,
    topicsByName,
  ]);

  // Clear subscriptions on unmount.
  useEffect(() => {
    return () => {
      prevSubsKeyRef.current = "";
      getMessagePipeline().setSubscriptions(panelId, []);
    };
  }, [getMessagePipeline, panelId]);

  // Register imperative participant with SyncPresentationCoordinator whenever a native
  // CompressedVideo topic is selected and sync pipeline is enabled — do NOT gate on render-time
  // isTopicManaged() so parent MessagePipelineProvider's setAttachedToPlayer("attached") effect
  // activates tracks for all mounted panels automatically via #ensureTracksForSubscribers().
  const selectedTopicObj =
    selectedImageTopic != undefined ? topicsByName.get(selectedImageTopic) : undefined;
  const isNativeCompressedVideo =
    selectedTopicObj != undefined && COMPRESSED_VIDEO_DATATYPES.has(selectedTopicObj.schemaName);
  const canRegisterWithSync =
    !configTooNew &&
    selectedImageTopic != undefined &&
    isNativeCompressedVideo &&
    syncCoordinator != undefined;

  const independentImageVisible =
    tabVisible && !configTooNew && selectedTopicObj != undefined && !isNativeCompressedVideo;
  useEffect(() => {
    if (independentImageVisible) {
      return syncCoordinator?.registerIndependentImagePanel(panelId);
    }
    return undefined;
  }, [independentImageVisible, panelId, syncCoordinator]);

  useEffect(() => {
    canRegisterWithSyncRef.current = canRegisterWithSync;
    if (syncCoordinator == undefined || selectedImageTopic == undefined || !canRegisterWithSync) {
      return;
    }

    // Single ownership: dispose legacy fallback when coordinator can own this topic.
    if (syncCoordinator.isTopicManaged(selectedImageTopic)) {
      disposeUnmanagedVideoFallback();
    }

    syncCoordinator.registerParticipant(panelId, selectedImageTopic, {
      mode: "imperative",
      onImperativeCommit: handleImperativeCommit,
      preferReceiveTime: () => latestSegmentationRef.current?.overlayCovers() === true,
      onPausedFrameReady: () => {
        const viewport = viewportRef.current;
        if (viewport instanceof FastImageViewport) {
          viewport.refreshPausedFrame();
        }
      },
      initialViewport: latestViewportStateRef.current,
    });
    syncCoordinator.setParticipantViewport(panelId, latestViewportStateRef.current);

    return () => {
      canRegisterWithSyncRef.current = false;
      clearDeferredSyncCandidate();
      clearSyncHudItems();
      syncCoordinator.unregisterParticipant(panelId, selectedImageTopic);
    };
  }, [
    canRegisterWithSync,
    clearDeferredSyncCandidate,
    clearSyncHudItems,
    disposeUnmanagedVideoFallback,
    handleImperativeCommit,
    panelId,
    selectedImageTopic,
    syncCoordinator,
  ]);

  // Imperative MessagePipeline subscription (0 React re-renders during playback!).
  useEffect(() => {
    if (configTooNew) {
      return;
    }

    let lastSeekTime: number | undefined;
    let lastSeekEpoch: number | undefined = latestSyncCoordinatorRef.current?.getEpoch();
    let lastMessagesIdentity: readonly MessageEvent[] | undefined;
    let lastTopicStatsIdentity: unknown;

    const processPipelineState = (ctx: MessagePipelineContext) => {
      const activeData = ctx.playerState.activeData;
      const nextIsPlaying = activeData?.isPlaying === true;
      const nextSpeed = activeData?.speed ?? 1;
      if (nextIsPlaying !== isPlayingRef.current || nextSpeed !== playbackSpeedRef.current) {
        const wasPlaying = isPlayingRef.current;
        isPlayingRef.current = nextIsPlaying;
        playbackSpeedRef.current = nextSpeed;
        viewportRef.current?.setPlaybackActive(
          nextIsPlaying,
          Math.max(1, viewportCountListeners.size),
          nextSpeed,
        );
        if (!wasPlaying && nextIsPlaying) {
          // Immediately purge unpinned paused ImageBitmap entries on playback start so
          // active playback stays at 0 cached bitmap overhead.
          getSharedDecodedImageBitmapCache().evictUnpinned();
        }
        if (wasPlaying && !nextIsPlaying) {
          // Immediately flush any staged mixed-codec non-video frame on pause and upgrade
          // playback-downscaled CompressedImage frames to full native resolution without
          // reverting an already-in-flight newer frame to an older displayed frame.
          flushStagedNonVideo();
          const lastCompressed = lastCompressedImageEventRef.current;
          if (pendingNonVideoRef.current != undefined) {
            pendingNonVideoRef.current.resolution = "full";
          } else if (
            activeNonVideoGenRef.current == undefined &&
            lastCompressedImageScaledRef.current &&
            lastCompressed != undefined &&
            lastCompressed.topic === latestSettingsRef.current.imageTopic
          ) {
            enqueueNonVideoImage(lastCompressed, undefined, "full");
          }
        }
      }

      // Update FPS pill DOM ref directly (static: only when topicStats changes; live: 1 Hz throttled).
      if (
        activeData?.topicStats !== lastTopicStatsIdentity ||
        !ctx.playerState.capabilities.includes(PlayerCapabilities.playbackControl)
      ) {
        lastTopicStatsIdentity = activeData?.topicStats;
        updateFpsDom(ctx);
      }

      if (activeData == undefined) {
        return;
      }

      const handler = messageHandlerRef.current;

      // Handle seek discontinuities
      if (lastSeekTime != undefined && activeData.lastSeekTime !== lastSeekTime) {
        const managedTopic = latestSettingsRef.current.imageTopic;
        const isManagedSeek = isTopicManagedNow(managedTopic, ctx);
        const currentEpoch = latestSyncCoordinatorRef.current?.getEpoch();
        // If SyncPresentationCoordinator advanced to a NEW post-seek epoch and already painted
        // a ready frame for it before the debounced PlayerState carrying `lastSeekTime` arrived,
        // do NOT wipe the already-painted seek frame or re-arm the seek capture block.
        const alreadyPaintedCurrentEpoch =
          isManagedSeek &&
          currentEpoch != undefined &&
          (lastSeekEpoch == undefined || currentEpoch > lastSeekEpoch) &&
          lastCommittedEpochRef.current === currentEpoch &&
          lastDisplayedMetaRef.current?.topic === managedTopic;
        lastSeekEpoch = currentEpoch;

        clearDeferredSyncCandidate();
        invalidateNonVideoDecodes();
        if (!alreadyPaintedCurrentEpoch) {
          segmentationCaptureRef.current = undefined;
          viewportRef.current?.invalidateForSeek();
          // Managed sync seeks rely on SyncPresentationCoordinator's authoritative slots
          // (`no_frame_before_t` / `stale_source`) and NEVER blank valid frames after 500ms
          // while a camera is catching up or cold-seeking a long GOP.
          if (!isManagedSeek) {
            removeImageTimeoutRef.current ??= setTimeout(() => {
              removeImageTimeoutRef.current = undefined;
              // Never blank while a replacement non-video decode is actively in flight.
              if (
                activeNonVideoGenRef.current != undefined ||
                pendingNonVideoRef.current != undefined
              ) {
                return;
              }
              lastDisplayedMetaRef.current = undefined;
              lastRawImageEventRef.current = undefined;
              viewportRef.current?.clearDisplay();
              handler?.refreshHUD();
            }, REMOVE_IMAGE_TIMEOUT_MS);
          }
        }
        viewportRef.current?.setAnnotations(new Map());
        handler?.clear();
        if (!isManagedSeek) {
          if (unmanagedRendererFacadeRef.current != undefined) {
            unmanagedRendererFacadeRef.current.currentTime = toNanoSec(activeData.currentTime);
            unmanagedRendererFacadeRef.current.startTime = toNanoSec(activeData.startTime);
            unmanagedRendererFacadeRef.current.subscribeMessageRange = ctx.subscribeMessageRange;
            const session = latestDiagnosticsRef.current;
            unmanagedRendererFacadeRef.current.diagnostics = session
              ? { session, panelId }
              : undefined;
          }
          unmanagedControllerRef.current?.handleSeek();
        }
      }
      lastSeekTime = activeData.lastSeekTime;

      const subscriberEvents = ctx.messageEventsBySubscriberId.get(panelId);
      if (subscriberEvents == undefined || subscriberEvents === lastMessagesIdentity) {
        return;
      }
      lastMessagesIdentity = subscriberEvents;
      if (subscriberEvents.length === 0 || !handler) {
        return;
      }

      const settings = latestSettingsRef.current;
      const converters = latestConvertersRef.current;
      const imgTopic = settings.imageTopic;
      const calTopic = settings.calibrationTopic;
      const synchronize = settings.synchronize;

      const compressedVideoBatch: MessageEvent<CompressedVideo>[] = [];
      const nonVideoImageEvents: MessageEvent[] = [];
      const annotationEvents: MessageEvent[] = [];
      let lastCameraInfoEvent: MessageEvent | undefined;

      for (const rawEvent of subscriberEvents) {
        if (calTopic != undefined && rawEvent.topic === calTopic) {
          const converted = convertMessageIfNeeded(
            rawEvent,
            ALL_SUPPORTED_CALIBRATION_SCHEMAS,
            converters,
          );
          if (converted != undefined) {
            lastCameraInfoEvent = converted;
          }
          continue;
        }

        if (imgTopic != undefined && rawEvent.topic === imgTopic) {
          const converted = convertMessageIfNeeded(
            rawEvent,
            ALL_SUPPORTED_IMAGE_SCHEMAS,
            converters,
          );
          if (converted != undefined) {
            if (COMPRESSED_VIDEO_DATATYPES.has(converted.schemaName)) {
              compressedVideoBatch.push(converted as MessageEvent<CompressedVideo>);
            } else {
              nonVideoImageEvents.push(converted);
            }
          }
          continue;
        }

        if (settings.annotations?.[rawEvent.topic]?.visible === true) {
          const converted = convertMessageIfNeeded(
            rawEvent,
            ALL_SUPPORTED_ANNOTATION_SCHEMAS,
            converters,
          );
          if (converted != undefined) {
            annotationEvents.push(converted);
          }
        }
      }

      // 1. Calibration
      if (lastCameraInfoEvent != undefined) {
        handler.handleCameraInfo(lastCameraInfoEvent as MessageEvent<CameraInfo>);
      }

      // 2. Annotations — stage atomically with pending managed video commits OR unsynchronized
      // non-video image decodes in the same tick to eliminate 1-frame overlay lead/lag.
      const stagedForNonVideo = !synchronize && nonVideoImageEvents.length > 0;
      if (annotationEvents.length > 0) {
        const hasPendingImagePaint =
          stagedForNonVideo ||
          (activeData.presentationCommitId != undefined &&
            activeData.presentationCommitId > 0 &&
            isTopicManagedNow(imgTopic, ctx));
        stagingManagedAnnotationsRef.current = hasPendingImagePaint;
        try {
          if (!synchronize) {
            const lastByTopic = new Map<string, MessageEvent>();
            for (const ev of annotationEvents) {
              lastByTopic.set(ev.topic, ev);
            }
            for (const ev of lastByTopic.values()) {
              handler.handleAnnotations(
                ev as MessageEvent<FoxgloveImageAnnotations | RosImageMarker | RosImageMarkerArray>,
              );
            }
          } else {
            for (const ev of annotationEvents) {
              handler.handleAnnotations(
                ev as MessageEvent<FoxgloveImageAnnotations | RosImageMarker | RosImageMarkerArray>,
              );
            }
          }
          flushDeferredSyncCandidateIfReady();
        } finally {
          stagingManagedAnnotationsRef.current = false;
        }
      }

      // 3. CompressedVideo messages
      if (compressedVideoBatch.length > 0 && imgTopic != undefined) {
        if (isTopicManagedNow(imgTopic, ctx)) {
          if (unmanagedControllerRef.current != undefined) {
            disposeUnmanagedVideoFallback();
          }
          // Skip per-tick MessageHandler wrapper allocations when managed sync is unsynchronized.
          if (synchronize) {
            handler.recordCompressedVideoFrames(compressedVideoBatch);
          }
        } else {
          handler.recordCompressedVideoFrames(compressedVideoBatch);
          const controller = ensureUnmanagedController(imgTopic);
          if (unmanagedRendererFacadeRef.current != undefined) {
            unmanagedRendererFacadeRef.current.currentTime = toNanoSec(activeData.currentTime);
            unmanagedRendererFacadeRef.current.startTime = toNanoSec(activeData.startTime);
            unmanagedRendererFacadeRef.current.subscribeMessageRange = ctx.subscribeMessageRange;
            const session = latestDiagnosticsRef.current;
            unmanagedRendererFacadeRef.current.diagnostics = session
              ? { session, panelId }
              : undefined;
          }
          controller.updatePlaybackState();
          const atEnd =
            toNanoSec(activeData.currentTime) >= toNanoSec(activeData.endTime) &&
            toNanoSec(activeData.endTime) > 0n;
          void controller.enqueueVideoFrames(compressedVideoBatch, {}, atEnd ? "end" : "normal");
        }
      }

      // 4. Non-CompressedVideo images (RawImage, CompressedImage, RemoteVideoFrameReference)
      if (nonVideoImageEvents.length > 0) {
        const seqBeforeNonVideo = nonVideoSeqRef.current;
        const toProcess = synchronize
          ? nonVideoImageEvents
          : [nonVideoImageEvents[nonVideoImageEvents.length - 1]!];
        for (const ev of toProcess) {
          if (ROS_IMAGE_DATATYPES.has(ev.schemaName)) {
            handler.handleRosRawImage(ev as MessageEvent<RosImage>);
          } else if (RAW_IMAGE_DATATYPES.has(ev.schemaName)) {
            handler.handleRawImage(ev as MessageEvent<RawImage>);
          } else if (ROS_COMPRESSED_IMAGE_DATATYPES.has(ev.schemaName)) {
            handler.handleRosCompressedImage(ev as MessageEvent<never>);
          } else if (COMPRESSED_IMAGE_DATATYPES.has(ev.schemaName)) {
            handler.handleCompressedImage(ev as MessageEvent<CompressedImage>);
          } else if (REMOTE_VIDEO_FRAME_REFERENCE_DATATYPES.has(ev.schemaName)) {
            handler.handleRemoteVideoFrameReference(ev as MessageEvent<RemoteVideoFrameReference>);
          }
        }
        if (
          stagedForNonVideo &&
          nonVideoSeqRef.current === seqBeforeNonVideo &&
          viewportRef.current instanceof FastImageViewport
        ) {
          viewportRef.current.flushStagedAnnotations();
        }
      }
    };

    // Hydrate from current pipeline state immediately.
    processPipelineState(getMessagePipeline());
    return subscribeMessagePipeline(processPipelineState);
  }, [
    clearDeferredSyncCandidate,
    configTooNew,
    disposeUnmanagedVideoFallback,
    enqueueNonVideoImage,
    ensureUnmanagedController,
    flushDeferredSyncCandidateIfReady,
    flushStagedNonVideo,
    getMessagePipeline,
    invalidateNonVideoDecodes,
    isTopicManagedNow,
    panelId,
    subscribeMessagePipeline,
    updateFpsDom,
  ]);

  // Reset per-source state ONLY when playerId genuinely changes (never wipe initial paused hydration!).
  const prevPlayerIdRef = useRef(playerId);
  useEffect(() => {
    if (prevPlayerIdRef.current === playerId) {
      return;
    }
    prevPlayerIdRef.current = playerId;
    clearRemoveImageTimeout();
    clearDeferredSyncCandidate();
    invalidateNonVideoDecodes();
    disposeUnmanagedVideoFallback();
    clearSyncHudItems();
    layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, DECODE_IMAGE_ERR_KEY);
    layerErrorsRef.current?.remove(IMAGE_TOPIC_PATH, SYNC_DECODE_ERROR_ID);
    lastDisplayedMetaRef.current = undefined;
    lastCommittedEpochRef.current = undefined;
    lastRawImageEventRef.current = undefined;
    lastCompressedImageEventRef.current = undefined;
    lastCompressedImageScaledRef.current = false;
    lastManagedFrameIsPreviewRef.current = false;
    lastCameraInfoRef.current = undefined;
    lastCameraInfoValidRef.current = false;
    segmentationCaptureRef.current = undefined;
    lastFpsTextRef.current = "";
    const bitmapCache = getSharedDecodedImageBitmapCache();
    pinnedBitmapKeyRef.current = undefined;
    bitmapCache.unpin(panelId);
    bitmapCache.evictUnpinned();
    viewportRef.current?.clearDisplay();
    viewportRef.current?.setAnnotations(new Map());
    messageHandlerRef.current?.clear();
    updateFpsDom(getMessagePipeline(), "force");
  }, [
    clearDeferredSyncCandidate,
    clearRemoveImageTimeout,
    clearSyncHudItems,
    disposeUnmanagedVideoFallback,
    getMessagePipeline,
    invalidateNonVideoDecodes,
    panelId,
    playerId,
    updateFpsDom,
  ]);

  // SettingsTree action handler + builder (full 6-section parity with Renderer baseSettingsTree("image")).
  const handleSettingsAction = useCallback(
    (action: SettingsTreeAction) => {
      const { path } = action.payload;
      if (path.length === 0) {
        return;
      }
      const category = path[0];

      if (action.action === "perform-node-action") {
        const actionId = action.payload.id;
        if (category === "scene" && actionId === "reset-scene") {
          updatePanelConfig((draft) => {
            draft.scene = {};
          });
          return;
        }

        if (category === "transforms" && path.length === 1) {
          if (actionId === "show-all" || actionId === "hide-all") {
            const visible = actionId === "show-all";
            updatePanelConfig((draft) => {
              const prevTransforms = (draft.transforms ?? {}) as Record<
                string,
                Record<string, unknown> | undefined
              >;
              const nextTransforms: Record<string, Record<string, unknown>> = {};
              for (const [key, entry] of Object.entries(prevTransforms)) {
                nextTransforms[key] = { ...entry, visible };
              }
              draft.transforms = nextTransforms;
            });
            if (visible && latestSettingsRef.current.calibrationTopic != undefined) {
              latestOnRequestThreeDeeEscalationRef.current?.();
            }
          }
          return;
        }

        if (category === "topics" && path.length === 1) {
          if (actionId === "show-all" || actionId === "hide-all") {
            const visible = actionId === "show-all";
            const threeDeeTopics = latestTopicsRef.current.filter(isSupportedThreeDeeTopic);
            updatePanelConfig((draft) => {
              const prevTopics = (draft.topics ?? {}) as Record<
                string,
                Record<string, unknown> | undefined
              >;
              const nextTopics: Record<string, Record<string, unknown> | undefined> = {
                ...prevTopics,
              };
              for (const topic of threeDeeTopics) {
                nextTopics[topic.name] = { ...prevTopics[topic.name], visible };
              }
              draft.topics = nextTopics;
            });
          }
          return;
        }

        if (category === "layers" && path.length === 1) {
          if (actionId === GRID_LAYER_ID || actionId.startsWith(`${GRID_LAYER_ID}-`)) {
            const customInstanceId = `Grid-${uuidv4()}`;
            updatePanelConfig((draft) => {
              const prevLayers = (draft.layers ?? {}) as Record<
                string,
                { order?: number } | undefined
              >;
              const maxOrderLayer = _.maxBy(Object.values(prevLayers), (layer) => layer?.order);
              const order = 1 + (maxOrderLayer?.order ?? 0);
              draft.layers = {
                ...prevLayers,
                [customInstanceId]: {
                  visible: true,
                  frameLocked: true,
                  label: "Grid",
                  instanceId: customInstanceId,
                  layerId: GRID_LAYER_ID,
                  frameId: undefined,
                  size: 10,
                  divisions: 10,
                  lineWidth: 1,
                  color: "#248eff",
                  position: [0, 0, 0],
                  rotation: [0, 0, 0],
                  order,
                },
              };
            });
          } else if (actionId === URDF_LAYER_ID || actionId.startsWith(`${URDF_LAYER_ID}-`)) {
            const instanceId = uuidv4();
            updatePanelConfig((draft) => {
              const prevLayers = (draft.layers ?? {}) as Record<
                string,
                { order?: number } | undefined
              >;
              const maxOrderLayer = _.maxBy(Object.values(prevLayers), (layer) => layer?.order);
              const order = 1 + (maxOrderLayer?.order ?? 0);
              draft.layers = {
                ...prevLayers,
                [instanceId]: {
                  visible: true,
                  frameLocked: true,
                  label: "URDF",
                  instanceId,
                  layerId: URDF_LAYER_ID,
                  sourceType: "url",
                  url: "",
                  filePath: "",
                  parameter: "",
                  topic: "",
                  framePrefix: "",
                  displayMode: "auto",
                  fallbackColor: "#ffffff",
                  commonResource: "",
                  order,
                },
              };
            });
          }
          return;
        }

        if (category === "layers" && path.length === 2 && actionId === "delete") {
          const instanceId = path[1]!;
          updatePanelConfig((draft) => {
            const prevLayers = (draft.layers ?? {}) as Record<string, unknown>;
            const nextLayers = { ...prevLayers };
            delete nextLayers[instanceId];
            draft.layers = nextLayers;
          });
        }
        return;
      }

      if (path.length < 2) {
        return;
      }
      const { value } = action.payload;

      if (category === "imageMode") {
        const field = path[1] as keyof ImageModeConfig;
        updateImageModeConfig((draft) => {
          (draft as Record<string, unknown>)[field] = value;
          if (field === "imageTopic" && typeof value === "string") {
            const matchingCalibration = getMatchingCalibrationTopic(latestTopicsRef.current, value);
            if (matchingCalibration != undefined) {
              draft.calibrationTopic = matchingCalibration.name;
            }
          }
        });
        return;
      }

      if (category === "scene") {
        const field = path[1]!;
        updatePanelConfig((draft) => {
          const prevScene = (draft.scene ?? {}) as Record<string, unknown>;
          draft.scene = { ...prevScene, [field]: value };
        });
        return;
      }

      if (category === "imageAnnotations" && path[2] === "visible" && typeof value === "boolean") {
        const annTopic = path[1]!;
        updateImageModeConfig((draft) => {
          draft.annotations ??= {};
          draft.annotations[annTopic] = { ...draft.annotations[annTopic], visible: value };
        });
        return;
      }

      if (category === "transforms" && path.length === 3) {
        if (path[1] === "settings") {
          const setting = path[2]!;
          updatePanelConfig((draft) => {
            const prevScene = (draft.scene ?? {}) as Record<string, unknown>;
            const prevTransformsSettings = (prevScene.transforms ?? {}) as Record<string, unknown>;
            const nextTransformsSettings: Record<string, unknown> = {
              ...prevTransformsSettings,
              [setting]: value,
            };
            if (setting === "scaleInvariantLabels") {
              nextTransformsSettings.labelSize = undefined;
            }
            draft.scene = {
              ...prevScene,
              transforms: nextTransformsSettings,
            };
          });
          if (latestSettingsRef.current.calibrationTopic != undefined) {
            latestOnRequestThreeDeeEscalationRef.current?.();
          }
          return;
        }

        const frameKey = path[1]!;
        const field = path[2]!;
        updatePanelConfig((draft) => {
          const prevTransforms = (draft.transforms ?? {}) as Record<
            string,
            Record<string, unknown> | undefined
          >;
          draft.transforms = {
            ...prevTransforms,
            [frameKey]: { ...prevTransforms[frameKey], [field]: value },
          };
        });
        return;
      }

      if (category === "topics" && path[2] === "visible" && typeof value === "boolean") {
        const topicName = path[1]!;
        updatePanelConfig((draft) => {
          const prevTopics = (draft.topics ?? {}) as Record<
            string,
            Record<string, unknown> | undefined
          >;
          draft.topics = {
            ...prevTopics,
            [topicName]: { ...prevTopics[topicName], visible: value },
          };
        });
        return;
      }

      if (category === "layers" && path[2] === "visible" && typeof value === "boolean") {
        const instanceId = path[1]!;
        updatePanelConfig((draft) => {
          const prevLayers = (draft.layers ?? {}) as Record<
            string,
            Record<string, unknown> | undefined
          >;
          if (prevLayers[instanceId] != undefined) {
            draft.layers = {
              ...prevLayers,
              [instanceId]: { ...prevLayers[instanceId], visible: value },
            };
          }
        });
      }
    },
    [updateImageModeConfig, updatePanelConfig],
  );

  const publishSettingsTree = useCallback(() => {
    if (configTooNew) {
      return;
    }
    const settings = latestSettingsRef.current;
    const topics = latestTopicsRef.current;
    const errors = layerErrorsRef.current;
    const hud = hudManagerRef.current;
    if (!errors || !hud) {
      return;
    }

    const {
      imageTopic: imageTopicName,
      calibrationTopic,
      synchronize,
      flipHorizontal,
      flipVertical,
      rotation,
      brightness,
      contrast,
    } = settings;

    const imageTopics = filterMap(topics, (topic) =>
      topicIsConvertibleToSchema(topic, ALL_SUPPORTED_IMAGE_SCHEMAS)
        ? { label: topic.name, value: topic.name }
        : undefined,
    );

    const calibrationTopics: { label: string; value: string | undefined }[] = filterMap(
      topics,
      (topic) =>
        topicIsConvertibleToSchema(topic, ALL_SUPPORTED_CALIBRATION_SCHEMAS)
          ? { label: topic.name, value: topic.name }
          : undefined,
    );

    if (imageTopicName) {
      sortPrefixMatchesToFront(calibrationTopics, imageTopicName, (option) => option.label);
    }
    calibrationTopics.unshift({ label: t3D("none"), value: undefined });

    const imageTopicExists =
      !imageTopicName || imageTopics.some((topic) => topic.value === imageTopicName);
    errors.errorIfFalse(
      imageTopicExists,
      IMAGE_TOPIC_PATH,
      IMAGE_TOPIC_UNAVAILABLE,
      t("threeDee:topicNotAvailable", { topic: imageTopicName }),
    );

    const calibrationTopicExists = !(
      calibrationTopic && !calibrationTopics.some((topic) => topic.value === calibrationTopic)
    );
    errors.errorIfFalse(
      calibrationTopicExists,
      CALIBRATION_TOPIC_PATH,
      CALIBRATION_TOPIC_UNAVAILABLE,
      t("threeDee:topicNotAvailable", { topic: calibrationTopic }),
    );

    const bothTopicsDoNotExist = !imageTopicExists && !calibrationTopicExists;
    hud.displayIfTrue(bothTopicsDoNotExist, {
      id: BOTH_TOPICS_DO_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: IMAGE_MODE_HUD_GROUP_ID,
      getMessage: () => t3D("imageAndCalibrationDNE"),
    });
    hud.displayIfTrue(!imageTopicExists && calibrationTopic == undefined, {
      id: IMAGE_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: IMAGE_MODE_HUD_GROUP_ID,
      getMessage: () => t3D("imageTopicDNE"),
    });
    hud.displayIfTrue(imageTopicExists && !calibrationTopicExists, {
      id: CALIBRATION_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: IMAGE_MODE_HUD_GROUP_ID,
      getMessage: () => t3D("calibrationTopicDNE"),
    });

    const fields: SettingsTreeFields = {
      imageTopic: {
        label: t3D("topic"),
        input: "select",
        value: imageTopicName,
        options: imageTopics,
        error: errors.errors.errorAtPath(IMAGE_TOPIC_PATH),
      },
      calibrationTopic: {
        label: t3D("calibration"),
        input: "select",
        value: calibrationTopic,
        options: calibrationTopics,
        error: errors.errors.errorAtPath(CALIBRATION_TOPIC_PATH),
      },
      synchronize: {
        input: "boolean",
        label: t3D("syncByTimestamp"),
        value: synchronize,
      },
      flipHorizontal: {
        input: "boolean",
        label: t3D("flipHorizontal"),
        value: flipHorizontal,
      },
      flipVertical: {
        input: "boolean",
        label: t3D("flipVertical"),
        value: flipVertical,
      },
      rotation: {
        input: "toggle",
        label: t3D("rotation"),
        value: rotation,
        options: [
          { label: "0°", value: 0 },
          { label: "90°", value: 90 },
          { label: "180°", value: 180 },
          { label: "270°", value: 270 },
        ],
      },
      brightness: {
        input: "slider",
        label: t3D("brightness"),
        min: MIN_BRIGHTNESS,
        max: MAX_BRIGHTNESS,
        value: brightness,
        step: 5,
      },
      contrast: {
        input: "slider",
        label: t3D("contrast"),
        min: MIN_CONTRAST,
        max: MAX_CONTRAST,
        value: contrast,
        step: 5,
      },
    };

    const selectedTopic =
      imageTopicName != undefined ? latestTopicsByNameRef.current.get(imageTopicName) : undefined;
    const isRawImageTopic =
      selectedTopic != undefined &&
      topicIsConvertibleToSchema(selectedTopic, SUPPORTED_RAW_IMAGE_SCHEMAS);

    if (isRawImageTopic) {
      const colorModeFields = colorModeSettingsFields({
        config: settings as ImageModeConfig,
        defaults: { gradient: DEFAULT_IMAGE_CONFIG.gradient },
        modifiers: {
          supportsPackedRgbModes: false,
          supportsRgbaFieldsMode: false,
          hideFlatColor: true,
          hideExplicitAlpha: true,
        },
      });
      Object.assign(fields, colorModeFields);
    }

    // Build ["scene"] fields matching SceneSettings.ts ("image" mode).
    const rawConfig = latestConfigRef.current;
    const sceneConfig = (rawConfig.scene ?? {}) as {
      enableStats?: boolean;
      debugPicking?: boolean;
      backgroundColor?: string;
      labelScaleFactor?: number;
      ignoreColladaUpAxis?: boolean;
      meshUpAxis?: "y_up" | "z_up";
      transforms?: {
        editable?: boolean;
        showLabel?: boolean;
        scaleInvariantLabels?: boolean;
        labelSize?: number;
        labelMaxDistance?: number;
        labelMinSpacing?: number;
        labelFilter?: string;
        axisScale?: number;
        lineWidth?: number;
        lineColor?: string;
        enablePreloading?: boolean;
      };
    };
    const sceneFields: SettingsTreeFields = {
      enableStats: {
        label: t("threeDee:renderStats"),
        input: "boolean",
        value: sceneConfig.enableStats,
      },
      ...(process.env.NODE_ENV !== "production" && {
        debugPicking: {
          label: t("threeDee:debugPicking"),
          input: "boolean",
          value: sceneConfig.debugPicking ?? false,
        },
      }),
      backgroundColor: {
        label: t("threeDee:background"),
        input: "rgb",
        value: sceneConfig.backgroundColor,
      },
      labelScaleFactor: {
        label: t("threeDee:labelScale"),
        help: t("threeDee:labelScaleHelp"),
        input: "number",
        min: 0,
        step: 0.1,
        precision: 2,
        value: sceneConfig.labelScaleFactor,
        placeholder: String(DEFAULT_LABEL_SCALE_FACTOR),
      },
      ignoreColladaUpAxis: {
        label: t("threeDee:ignoreColladaUpAxis"),
        help: t("threeDee:ignoreColladaUpAxisHelp"),
        input: "boolean",
        value: sceneConfig.ignoreColladaUpAxis,
      },
      meshUpAxis: {
        label: t("threeDee:meshUpAxis"),
        help: t("threeDee:meshUpAxisHelp"),
        input: "select",
        value: sceneConfig.meshUpAxis ?? DEFAULT_MESH_UP_AXIS,
        options: [
          { label: t("threeDee:YUp"), value: "y_up" },
          { label: t("threeDee:ZUp"), value: "z_up" },
        ],
      },
    };

    // Build ["imageAnnotations"] children prefix-sorted relative to imageTopic.
    const annotationTopics = topics.filter((topic) =>
      topicIsConvertibleToSchema(topic, ALL_SUPPORTED_ANNOTATION_SCHEMAS),
    );
    if (imageTopicName) {
      sortPrefixMatchesToFront(annotationTopics, imageTopicName, (topic) => topic.name);
    }
    const annotationChildren: SettingsTreeNodes = {};
    for (const annTopic of annotationTopics) {
      annotationChildren[annTopic.name] = {
        label: annTopic.name,
        visible: settings.annotations?.[annTopic.name]?.visible ?? false,
        error: errors.errors.errorAtPath(["imageAnnotations", annTopic.name]),
      };
    }

    // Build ["transforms"] node matching FrameAxes.ts ("image" mode).
    const transformsSettings = sceneConfig.transforms;
    const showTfLabel = transformsSettings?.showLabel ?? true;
    const scaleInvariantLabels =
      transformsSettings?.scaleInvariantLabels ?? DEFAULT_TF_SCALE_INVARIANT_LABELS;
    const configTransforms = (rawConfig.transforms ?? {}) as Record<
      string,
      { visible?: boolean } | undefined
    >;
    const transformChildren: SettingsTreeChildren = {
      settings: {
        label: t("threeDee:settings"),
        defaultExpansionState: "collapsed",
        order: 0,
        fields: {
          editable: {
            label: t("threeDee:editable"),
            input: "boolean",
            value: transformsSettings?.editable ?? DEFAULT_TF_EDITABLE,
          },
          showLabel: {
            label: t("threeDee:labels"),
            input: "boolean",
            value: showTfLabel,
          },
          ...(showTfLabel && {
            scaleInvariantLabels: {
              label: t("threeDee:scaleInvariantLabels"),
              help: t("threeDee:scaleInvariantLabelsHelp"),
              input: "boolean",
              value: scaleInvariantLabels,
            },
            labelSize: {
              label: t("threeDee:labelSize"),
              input: "number",
              min: 0,
              step: scaleInvariantLabels ? 1 : 0.01,
              precision: scaleInvariantLabels ? 0 : 2,
              placeholder: String(
                scaleInvariantLabels ? DEFAULT_TF_LABEL_SIZE_PX : DEFAULT_TF_LABEL_SIZE,
              ),
              value: transformsSettings?.labelSize,
            },
            labelMaxDistance: {
              label: t("threeDee:labelMaxDistance"),
              help: t("threeDee:labelMaxDistanceHelp"),
              input: "number",
              min: 0,
              step: 1,
              precision: 1,
              placeholder: "0",
              value: transformsSettings?.labelMaxDistance,
            },
            labelMinSpacing: {
              label: t("threeDee:labelMinSpacing"),
              help: t("threeDee:labelMinSpacingHelp"),
              input: "number",
              min: 0,
              step: 5,
              precision: 0,
              placeholder: "0",
              value: transformsSettings?.labelMinSpacing,
            },
            labelFilter: {
              label: t("threeDee:labelHighlightFilter"),
              help: t("threeDee:labelHighlightFilterHelp"),
              input: "string",
              placeholder: "base_link",
              value: transformsSettings?.labelFilter,
            },
          }),
          axisScale: fieldSize(
            t("threeDee:axisScale"),
            transformsSettings?.axisScale,
            DEFAULT_TF_AXIS_SCALE,
          ),
          lineWidth: {
            label: t("threeDee:lineWidth"),
            input: "number",
            min: 0,
            step: 0.5,
            precision: 1,
            value: transformsSettings?.lineWidth,
            placeholder: String(DEFAULT_TF_LINE_WIDTH_PX),
          },
          lineColor: {
            label: t("threeDee:lineColor"),
            input: "rgb",
            value: transformsSettings?.lineColor ?? DEFAULT_TF_LINE_COLOR_STR,
          },
          enablePreloading: {
            label: t("threeDee:enablePreloading"),
            input: "boolean",
            value: transformsSettings?.enablePreloading ?? true,
          },
        },
      },
    };
    let tfOrder = 1;
    let tfFrameCount = 0;
    for (const [frameKey, tfCfg] of Object.entries(configTransforms)) {
      if (frameKey.startsWith("frame:")) {
        tfFrameCount++;
        transformChildren[frameKey] = {
          label: frameKey.slice("frame:".length),
          visible: tfCfg?.visible ?? false,
          order: tfOrder++,
          defaultExpansionState: "collapsed",
        };
      }
    }

    // Build ["topics"] node listing all supported 3D overlay topics (0 extra subscriptions until escalated).
    const configTopics = (rawConfig.topics ?? {}) as Record<
      string,
      { visible?: boolean } | undefined
    >;
    const threeDeeTopics = topics.filter(isSupportedThreeDeeTopic);
    const topicChildren: SettingsTreeNodes = {};
    for (const topic of threeDeeTopics) {
      const visible = configTopics[topic.name]?.visible ?? false;
      topicChildren[topic.name] = {
        label: topic.name,
        visible,
        error: calibrationTopic == undefined && visible ? IMAGE_ONLY_TOPIC_ERROR_MSG : undefined,
      };
    }

    // Build ["layers"] ("Custom Layers") node matching Renderer.ts + Grids.ts + Urdfs.ts.
    const configLayers = (rawConfig.layers ?? {}) as Record<
      string,
      { label?: string; visible?: boolean; order?: number; layerId?: string } | undefined
    >;
    const layerEntries = Object.entries(configLayers).filter(
      (
        entry,
      ): entry is [
        string,
        { label?: string; visible?: boolean; order?: number; layerId?: string },
      ] => entry[1] != undefined,
    );
    const layerChildren: SettingsTreeNodes = {};
    for (const [instanceId, layerCfg] of layerEntries) {
      layerChildren[instanceId] = {
        label: layerCfg.label ?? layerCfg.layerId ?? instanceId,
        visible: layerCfg.visible ?? true,
        order: layerCfg.order,
        actions: [{ type: "action", id: "delete", label: t("threeDee:delete") }],
      };
    }
    const layerCount = layerEntries.length;

    const nodes: SettingsTreeNodes = {
      imageMode: {
        label: t("settingsEditor:general"),
        defaultExpansionState: "expanded",
        fields,
      },
      scene: {
        label: t("threeDee:scene"),
        defaultExpansionState: "collapsed",
        actions: [{ type: "action", id: "reset-scene", label: t("threeDee:reset") }],
        fields: sceneFields,
      },
      imageAnnotations: {
        label: t("threeDee:imageAnnotations"),
        enableVisibilityFilter: true,
        defaultExpansionState: "expanded",
        children: annotationChildren,
      },
      transforms: {
        label: `${t("threeDee:transforms")}${tfFrameCount > 0 ? ` (${tfFrameCount})` : ""}`,
        actions: [
          { id: "show-all", type: "action", label: t("threeDee:showAll") },
          { id: "hide-all", type: "action", label: t("threeDee:hideAll") },
        ],
        children: transformChildren,
      },
      topics: {
        label: t("threeDee:topics"),
        enableVisibilityFilter: true,
        defaultExpansionState: "expanded",
        actions: [
          { id: "show-all", type: "action", label: t("threeDee:showAll") },
          { id: "hide-all", type: "action", label: t("threeDee:hideAll") },
        ],
        children: topicChildren,
      },
      layers: {
        label: `${t("threeDee:customLayers")}${layerCount > 0 ? ` (${layerCount})` : ""}`,
        actions: [
          {
            type: "action",
            id: GRID_LAYER_ID,
            label: t("threeDee:addGrid"),
            icon: "Grid",
          },
          {
            type: "action",
            id: URDF_LAYER_ID,
            label: t3D("addURDF"),
            icon: "PrecisionManufacturing",
          },
        ],
        children: layerChildren,
      },
    };

    updatePanelSettingsTree({
      actionHandler: handleSettingsAction,
      enableFilter: true,
      focusedPath: latestFocusedSettingsPathRef.current,
      nodes,
    });
  }, [configTooNew, handleSettingsAction, updatePanelSettingsTree]);

  // Publish SettingsTree on structural changes, LayerErrors updates, focused path, and i18n language switches.
  useEffect(() => {
    publishSettingsTree();
  }, [config, focusedSettingsPath, imageModeSettings, publishSettingsTree, studioTopics]);

  useEffect(() => {
    const errors = layerErrorsRef.current;
    const onErrorOrLangChange = () => {
      publishSettingsTree();
    };
    errors?.on("update", onErrorOrLangChange);
    errors?.on("remove", onErrorOrLangChange);
    errors?.on("clear", onErrorOrLangChange);
    i18n.on("languageChanged", onErrorOrLangChange);
    return () => {
      errors?.off("update", onErrorOrLangChange);
      errors?.off("remove", onErrorOrLangChange);
      errors?.off("clear", onErrorOrLangChange);
      i18n.off("languageChanged", onErrorOrLangChange);
    };
  }, [publishSettingsTree]);

  // Register Drag-and-Drop handler (image -> replace imageTopic; annotation/3D topic -> add visible).
  useEffect(() => {
    if (configTooNew) {
      setMessagePathDropConfig(undefined);
      return;
    }
    const classifyDropPath = (
      path: DraggedMessagePath,
    ): "image" | "annotation" | "three-dee" | undefined => {
      if (!path.isTopic || path.rootSchemaName == undefined) {
        return undefined;
      }
      const knownTopic = latestTopicsByNameRef.current.get(path.topicName);
      if (
        ALL_SUPPORTED_IMAGE_SCHEMAS.has(path.rootSchemaName) ||
        (knownTopic != undefined &&
          topicIsConvertibleToSchema(knownTopic, ALL_SUPPORTED_IMAGE_SCHEMAS))
      ) {
        return "image";
      }
      if (
        ALL_SUPPORTED_ANNOTATION_SCHEMAS.has(path.rootSchemaName) ||
        (knownTopic != undefined &&
          topicIsConvertibleToSchema(knownTopic, ALL_SUPPORTED_ANNOTATION_SCHEMAS))
      ) {
        return "annotation";
      }
      if (
        path.topicName === ROBOT_DESCRIPTION_TOPIC ||
        ALL_SUPPORTED_3D_TOPIC_SCHEMAS.has(path.rootSchemaName) ||
        (knownTopic != undefined &&
          topicIsConvertibleToSchema(knownTopic, ALL_SUPPORTED_3D_TOPIC_SCHEMAS))
      ) {
        return "three-dee";
      }
      return undefined;
    };

    setMessagePathDropConfig({
      getDropStatus(paths): MessagePathDropStatus {
        let effect: "add" | "replace" | undefined;
        for (const path of paths) {
          const kind = classifyDropPath(path);
          if (kind == undefined) {
            return { canDrop: false };
          }
          if (kind === "image") {
            effect = "replace";
          } else {
            effect ??= "add";
          }
        }
        return effect != undefined ? { canDrop: true, effect } : { canDrop: false };
      },
      handleDrop(paths) {
        updatePanelConfig((draft) => {
          const prevImageMode = (draft.imageMode ?? {}) as Partial<ImageModeConfig>;
          let nextImageMode: Partial<ImageModeConfig> | undefined;
          let nextTopics: Record<string, Record<string, unknown> | undefined> | undefined;

          for (const path of paths) {
            const kind = classifyDropPath(path);
            if (kind === "image") {
              nextImageMode ??= {
                ...prevImageMode,
                annotations: prevImageMode.annotations
                  ? { ...prevImageMode.annotations }
                  : undefined,
              };
              nextImageMode.imageTopic = path.topicName;
            } else if (kind === "annotation") {
              nextImageMode ??= {
                ...prevImageMode,
                annotations: prevImageMode.annotations
                  ? { ...prevImageMode.annotations }
                  : undefined,
              };
              nextImageMode.annotations ??= {};
              nextImageMode.annotations[path.topicName] = { visible: true };
            } else if (kind === "three-dee") {
              const prevTopics = (draft.topics ?? {}) as Record<
                string,
                Record<string, unknown> | undefined
              >;
              nextTopics ??= { ...prevTopics };
              nextTopics[path.topicName] = { ...nextTopics[path.topicName], visible: true };
            }
          }

          if (nextImageMode != undefined) {
            draft.imageMode = nextImageMode;
          }
          if (nextTopics != undefined) {
            draft.topics = nextTopics;
          }
        });
      },
    });
    return () => {
      setMessagePathDropConfig(undefined);
    };
  }, [configTooNew, setMessagePathDropConfig, updatePanelConfig]);

  // Wire SegmentationPanelBridge (publish sources, seek capture block, sync paused encodeImageUrl).
  useEffect(() => {
    if (!segmentation || configTooNew) {
      return;
    }

    const sized = (): boolean => {
      const canvas = viewportRef.current?.getCanvasElement();
      return canvas != undefined && canvas.width > 0 && canvas.height > 0;
    };

    const captureMetadata = (): SegmentationImageMetadata | undefined => {
      if (!sized()) {
        return undefined;
      }
      const meta = viewportRef.current?.getDisplayedMetadata();
      if (!meta || meta.topic !== latestSettingsRef.current.imageTopic) {
        return undefined;
      }
      return meta;
    };

    const captureImage = (): SegmentationImage | undefined => {
      const metadata = captureMetadata();
      if (!metadata) {
        return undefined;
      }
      const current = viewportRef.current;
      if (current instanceof FastImageViewport && !current.ensureNativeFrame()) {
        return undefined;
      }
      const prev = segmentationCaptureRef.current;
      if (prev?.image.decodedIdentity === metadata.decodedIdentity) {
        if (!nativeViewsEqual(prev.image.nativeView, metadata.nativeView)) {
          prev.image = { ...metadata, encodeImageUrl: prev.encode };
        }
        return prev.image;
      }

      let cachedUrl: string | undefined;
      const encode = (): string => {
        if (cachedUrl != undefined) {
          return cachedUrl;
        }
        const viewport = viewportRef.current;
        if (viewport?.getDisplayedMetadata()?.decodedIdentity !== metadata.decodedIdentity) {
          return "";
        }
        const url = viewport.encodeDataUrlSync();
        if (url.length > 0) {
          cachedUrl = url;
        }
        return url;
      };

      const image: SegmentationImage = { ...metadata, encodeImageUrl: encode };
      segmentationCaptureRef.current = { image, encode };
      return image;
    };

    const unpublish = segmentation.publish({
      cachedFrames: () => {
        const topic = latestSettingsRef.current.imageTopic;
        if (topic == undefined) {
          return [];
        }
        if (isTopicManagedNow(topic)) {
          return latestSyncCoordinatorRef.current?.cachedFrames(topic) ?? [];
        }
        return unmanagedControllerRef.current?.cachedFrames() ?? [];
      },
      imageMetadata: captureMetadata,
      image: captureImage,
      isReorderedFrame: (receiveTimeNs, targetTimeNs) => {
        const frame = reorderedFrameRef.current;
        return (
          frame != undefined &&
          frame.topic === latestSettingsRef.current.imageTopic &&
          isTopicManagedNow(frame.topic) &&
          frame.epoch === latestSyncCoordinatorRef.current?.getEpoch() &&
          frame.receiveTimeNs === receiveTimeNs &&
          frame.targetTimeNs === targetTimeNs
        );
      },
      bounds: () =>
        viewportRef.current?.getCanvasElement()?.getBoundingClientRect() ?? new DOMRect(),
      viewControls: {
        reset: () => {
          viewportRef.current?.resetView();
          segmentation.notifyFrame();
        },
        hasModifiedView: () => viewportRef.current?.hasModifiedView() ?? false,
        zoom: (ratio, clientX, clientY) => {
          const canvas = viewportRef.current?.getCanvasElement();
          if (!canvas) {
            return;
          }
          const rect = canvas.getBoundingClientRect();
          viewportRef.current?.zoomAt(ratio, clientX - rect.left, clientY - rect.top);
          segmentation.notifyFrame();
        },
        panBy: (dx, dy) => {
          viewportRef.current?.panBy(dx, dy);
          segmentation.notifyFrame();
        },
        wheel: (event) => {
          viewportRef.current?.getCanvasElement()?.dispatchEvent(new WheelEvent("wheel", event));
          segmentation.notifyFrame();
        },
        mouseDown: (event) => {
          viewportRef.current
            ?.getCanvasElement()
            ?.dispatchEvent(new MouseEvent("mousedown", event));
        },
      },
    });

    return () => {
      unpublish();
      segmentationCaptureRef.current = undefined;
    };
  }, [configTooNew, isTopicManagedNow, segmentation]);

  // Export source pixels for the frame shown when the user selected Download PNG.
  const handleDownloadImage = useCallback(async () => {
    const viewport = viewportRef.current;
    const meta = lastDisplayedMetaRef.current;
    if (!viewport || !meta) {
      return;
    }

    try {
      let blob: Blob;
      if (
        lastCompressedImageScaledRef.current &&
        lastCompressedImageEventRef.current?.topic === meta.topic
      ) {
        const fullResBitmap = await decodeCompressedImageToBitmap(
          lastCompressedImageEventRef.current.message,
        );
        try {
          blob = await viewport.exportPngBlob(fullResBitmap);
        } finally {
          try {
            fullResBitmap.close();
          } catch {
            // Already closed
          }
        }
      } else if (
        (lastManagedFrameIsPreviewRef.current ||
          (viewport instanceof FastImageViewport &&
            !viewport.hasRetainedFrame() &&
            isPlayingRef.current)) &&
        isTopicManagedNow(meta.topic)
      ) {
        const snapshot = await latestSyncCoordinatorRef.current?.requestFullResSnapshot(
          meta.topic,
          toNanoSec(meta.receiveTime),
        );
        if (snapshot != undefined) {
          try {
            blob = await viewport.exportPngBlob(snapshot.frame);
          } finally {
            closeVideoFrameSafe(snapshot.frame);
            snapshot.onFrameClosed?.();
          }
        } else {
          blob = await viewport.exportPngBlob();
        }
      } else {
        blob = await viewport.exportPngBlob();
      }
      const topicName = meta.topic.replace(/^\/+/, "");
      const stamp = meta.timestamp;
      const fileName = `${topicName}-${stamp.sec}-${stamp.nsec}`;
      void analytics.logEvent(AppEvent.IMAGE_DOWNLOAD);
      if (latestOnDownloadImageRef.current != undefined) {
        latestOnDownloadImageRef.current(blob, fileName);
      } else {
        downloadFiles([{ blob, fileName }]);
      }
    } catch (error: unknown) {
      log.error(error);
      enqueueSnackbar((error as Error).toString(), { variant: "error" });
    }
  }, [analytics, enqueueSnackbar, isTopicManagedNow]);

  const getContextMenuItems = useCallback((): PanelContextMenuItem[] => {
    return [
      {
        type: "item",
        label: t3D("downloadImage"),
        onclick: handleDownloadImage,
        disabled: lastDisplayedMetaRef.current == undefined,
      },
    ];
  }, [handleDownloadImage]);

  const onResetView = useCallback(() => {
    viewportRef.current?.resetView();
  }, []);

  const onShowTopicSettings = useCallback((topic: string) => {
    const known = latestTopicsByNameRef.current.get(topic);
    if (known != undefined && topicIsConvertibleToSchema(known, ALL_SUPPORTED_ANNOTATION_SCHEMAS)) {
      setFocusedSettingsPath(["imageAnnotations", topic]);
    } else {
      setFocusedSettingsPath(["topics", topic]);
    }
  }, []);

  const addPanel = useCallback<LayoutActions["addPanel"]>(
    ({ type, updateIfExists, getState }) => {
      openSiblingPanel({
        panelType: type,
        updateIfExists,
        siblingConfigCreator: (existingConfig) => getState(existingConfig) as PanelConfig,
      });
    },
    [openSiblingPanel],
  );

  const selectedObject = useMemo<SelectionObject | undefined>(
    () =>
      selectedAnnotation
        ? {
            object: {
              pose: makePose(),
              interactionData: {
                topic: selectedAnnotation.topic,
                highlighted: true,
                originalMessage: selectedAnnotation.details,
                instanceDetails: undefined,
              },
            },
            instanceIndex: undefined,
          }
        : undefined,
    [selectedAnnotation],
  );

  const [emptyStates, notices] = useMemo(
    () => _.partition(hudItems, (item) => item.displayType === "empty"),
    [hudItems],
  );

  return (
    <div className={classes.root} data-testid="fast-image-panel">
      <PanelToolbar additionalIcons={additionalToolbarIcons} />
      {configTooNew ? (
        <PanelConfigVersionError />
      ) : (
        <div ref={mousePresenceRef} className={classes.viewportStage}>
          <div ref={canvasMountRef} className={classes.canvasMount} />
          <PanelContextMenu getItems={getContextMenuItems} />

          {selectedImageTopic != undefined && (
            <div className={classes.leftOverlay}>
              <Paper
                className={classes.imageTopicFrequency}
                data-testid="image-topic-frequency"
                elevation={4}
                square={false}
              >
                <span className={classes.imageTopicFrequencyLabel}>FPS</span>
                <span
                  ref={fpsValueRef}
                  data-topic={selectedImageTopic}
                  data-topic-stat="frequency"
                  title={selectedImageTopic}
                >
                  {EM_DASH}
                </span>
              </Paper>
            </div>
          )}

          <div className={classes.rightOverlay}>
            {mousePresent && (
              <div style={{ pointerEvents: "auto" }}>
                <Interactions
                  addPanel={addPanel}
                  interactionsTabType={interactionsTabType}
                  onShowTopicSettings={onShowTopicSettings}
                  selectedObject={selectedObject}
                  setInteractionsTabType={setInteractionsTabType}
                  timezone={timezone}
                />
              </div>
            )}
          </div>

          {pickedAnnotations.length > 1 && selectedObject == undefined && (
            <Menu
              open
              onClose={() => {
                setPickedAnnotations([]);
              }}
              anchorReference="anchorPosition"
              anchorPosition={{
                top: clickedPosition.clientY,
                left: clickedPosition.clientX,
              }}
              slotProps={{ list: { dense: true } }}
            >
              {pickedAnnotations.map((hit, idx) => (
                <MenuItem
                  key={`${hit.topic}-${idx}`}
                  data-test="InteractionContextMenuItem"
                  onClick={() => {
                    setPickedAnnotations([]);
                    setSelectedAnnotation(hit);
                  }}
                >
                  {hit.topic}
                </MenuItem>
              ))}
            </Menu>
          )}

          {emptyStates.length > 0 ? (
            <EmptyState className={classes.hudEmpty}>
              {emptyStates[emptyStates.length - 1]!.getMessage()}
            </EmptyState>
          ) : notices.length > 0 ? (
            <div className={classes.hudNotices}>
              {notices.map((item) => (
                <Chip
                  className={classes.hudChip}
                  size="small"
                  key={item.id}
                  label={item.getMessage()}
                />
              ))}
            </div>
          ) : undefined}

          {hasModifiedView && !segmentationCovers && (
            <Button
              className={classes.resetViewButton}
              variant="contained"
              color="secondary"
              onClick={onResetView}
              data-testid="reset-view"
            >
              {tThreeDee("resetView")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

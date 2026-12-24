// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import i18n, { t } from "i18next";
import * as _ from "lodash-es";
import * as THREE from "three";
import { Writable } from "ts-essentials";

import { filterMap } from "@foxglove/den/collection";
import { PinholeCameraModel } from "@foxglove/den/image";
import Logger from "@foxglove/log";
import { fromNanoSec, toNanoSec } from "@foxglove/rostime";
import {
  Immutable,
  MessageEvent,
  SettingsTreeAction,
  SettingsTreeFields,
  type Topic,
} from "@foxglove/studio";
import { PanelContextMenuItem } from "@foxglove/studio-base/components/PanelContextMenu";
import { DraggedMessagePath } from "@foxglove/studio-base/components/PanelExtensionAdapter";
import { Path } from "@foxglove/studio-base/panels/ThreeDeeRender/LayerErrors";
import {
  COMPRESSED_VIDEO_DATATYPES,
  COMPRESSED_IMAGE_DATATYPES,
  RAW_IMAGE_DATATYPES,
} from "@foxglove/studio-base/panels/ThreeDeeRender/foxglove";
import {
  ALL_SUPPORTED_CALIBRATION_SCHEMAS,
  ALL_SUPPORTED_IMAGE_SCHEMAS,
  CALIBRATION_TOPIC_PATH,
  CALIBRATION_TOPIC_UNAVAILABLE,
  CAMERA_MODEL,
  DEFAULT_FOCAL_LENGTH,
  DEFAULT_IMAGE_CONFIG,
  IMAGE_MODE_HUD_GROUP_ID,
  IMAGE_TOPIC_DIFFERENT_FRAME,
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
  BOTH_TOPICS_DO_NOT_EXIST_HUD_ITEM_ID,
  IMAGE_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
  CALIBRATION_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/ImageMode/constants";
import {
  ConfigWithDefaults,
  ImageModeEventMap,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/ImageMode/types";
import {
  CompressedVideoController,
  type CompressedVideoDisplayFrames,
  type SeekKeyframeSearchState,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/CompressedVideoController";
import {
  type CompressedVideoFrameEvent,
  IMAGE_RENDERABLE_DEFAULT_SETTINGS,
  ImageRenderable,
  ImageRenderableSettings,
  ImageSetImageResult,
  ImageUserData,
  type SetCompressedVideoFramesOptions,
  getDecodedImageDimensions,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageRenderable";
import {
  AnyImage,
  CompressedVideo,
  getFrameIdFromImage,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/Images/ImageTypes";
import {
  cameraInfosEqual,
  normalizeCameraInfo,
} from "@foxglove/studio-base/panels/ThreeDeeRender/renderables/projections";
import { t3D } from "@foxglove/studio-base/panels/ThreeDeeRender/t3D";
import { AnyFrameId, makePose } from "@foxglove/studio-base/panels/ThreeDeeRender/transforms";
import {
  REMOTE_VIDEO_FRAME_REFERENCE_DATATYPES,
  type RemoteVideoFrameReference,
} from "@foxglove/studio-base/players/IterablePlayer/Mp4/RemoteVideoFrameRegistry";
// Types only: what the editor runs in this panel comes through the bridge, from its own chunk.
import type {
  SegmentationImage,
  SegmentationImageMetadata,
  SegmentationMaskLayerHandle,
  SegmentationPanelBridge,
} from "@foxglove/studio-base/segmentation/imageSource";
import { AppEvent } from "@foxglove/studio-base/services/IAnalytics";
import {
  closeVideoFrameSafe,
  type DirectCommitMeta,
  type TopicPresentationSlot,
} from "@foxglove/studio-base/services/videoSync";
import { downloadFiles } from "@foxglove/studio-base/util/download";

import { ImageModeCamera } from "./ImageModeCamera";
import { IMessageHandler, MessageHandler, MessageRenderState } from "./MessageHandler";
import { ImageAnnotations } from "./annotations/ImageAnnotations";
import type {
  AnyRendererSubscription,
  IRenderer,
  ImageModeConfig,
  RendererConfig,
} from "../../IRenderer";
import {
  PartialMessageEvent,
  type RemoveAllRenderablesOptions,
  SceneExtension,
} from "../../SceneExtension";
import { SettingsTreeEntry } from "../../SettingsManager";
import {
  IMAGE_DATATYPES as ROS_IMAGE_DATATYPES,
  COMPRESSED_IMAGE_DATATYPES as ROS_COMPRESSED_IMAGE_DATATYPES,
  CameraInfo,
} from "../../ros";
import { topicIsConvertibleToSchema } from "../../topicIsConvertibleToSchema";
import { ICameraHandler } from "../ICameraHandler";
import { getTopicMatchPrefix, sortPrefixMatchesToFront } from "../Images/topicPrefixMatching";
import { colorModeSettingsFields } from "../colorMode";

const log = Logger.getLogger(__filename);

const SYNC_STALE_SOURCE_HUD_ID = "SYNC_STALE_SOURCE_NOTICE";
const SYNC_RECOVERING_HUD_ID = "SYNC_RECOVERING_NOTICE";
const SYNC_STALLED_HUD_ID = "SYNC_STALLED_NOTICE";

export class ImageMode
  extends SceneExtension<ImageRenderable, ImageModeEventMap>
  implements ICameraHandler
{
  public static extensionId = "foxglove.ImageMode";
  #camera: ImageModeCamera;
  #cameraModel:
    | {
        model: PinholeCameraModel;
        info: CameraInfo;
      }
    | undefined;

  readonly #annotations: ImageAnnotations;
  /** Built on the first frame a mask source is installed; Image panels without one never pay for it. */
  #segmentationMasks: SegmentationMaskLayerHandle | undefined;
  #segmentationBridge: SegmentationPanelBridge | undefined;
  #unsubscribeMaskOverlay: (() => void) | undefined;

  #imageWork: Promise<ImageSetImageResult> | undefined;
  protected imageRenderable: ImageRenderable | undefined;
  #removeImageTimeout: ReturnType<typeof setTimeout> | undefined;

  protected readonly messageHandler: IMessageHandler;
  #compressedVideoTopic: string | undefined;
  #compressedVideoController: CompressedVideoController | undefined;
  #syncRegisteredTopic: string | undefined;
  #observedSeekEpoch: number | undefined;
  #stagedSyncEpoch: number | undefined;
  #deferredDirectCommit: { commitId: number; epoch: number } | undefined;
  #synchronize: boolean;
  #directlyDisplayedSeekImages = new WeakSet<AnyImage>();

  protected readonly supportedImageSchemas = ALL_SUPPORTED_IMAGE_SCHEMAS;

  #dragStartPanOffset = new THREE.Vector2();
  #dragStartMouseCoords = new THREE.Vector2();
  #hasModifiedView = false;
  #lastFallbackCameraKey: { width: number; height: number; frameId: string } | undefined;

  #handleLanguageChanged = () => {
    this.updateSettingsTree();
  };

  public constructor(renderer: IRenderer, name: string = ImageMode.extensionId) {
    super(name, renderer);

    this.#camera = new ImageModeCamera();
    const canvasSize = renderer.input.canvasSize;

    const config = this.getImageModeSettings();
    this.#synchronize = config.synchronize;

    this.#camera.setCanvasSize(canvasSize.width, canvasSize.height);
    this.#camera.setRotation(config.rotation);
    this.#camera.setFlipHorizontal(config.flipHorizontal);
    this.#camera.setFlipVertical(config.flipVertical);

    this.messageHandler = this.initMessageHandler(config);
    this.messageHandler.addListener(this.#updateFromMessageState);

    i18n.on("languageChanged", this.#handleLanguageChanged);
    renderer.settings.errors.on("update", this.#handleErrorChange);
    renderer.settings.errors.on("clear", this.#handleErrorChange);
    renderer.settings.errors.on("remove", this.#handleErrorChange);
    this.#annotations = new ImageAnnotations({
      initialScale: this.#camera.getEffectiveScale(),
      initialCanvasWidth: canvasSize.width,
      initialCanvasHeight: canvasSize.height,
      initialPixelRatio: renderer.getPixelRatio(),
      topics: () => renderer.topics ?? [],
      config: () => this.getImageModeSettings(),
      updateConfig: (updateHandler) => {
        renderer.updateConfig((draft) => {
          updateHandler(draft.imageMode);
        });
      },
      updateSettingsTree: () => {
        this.updateSettingsTree();
      },
      labelPool: renderer.labelPool,
      messageHandler: this.messageHandler,
      addSettingsError(path: Path, errorId: string, errorMessage: string) {
        renderer.settings.errors.add(path, errorId, errorMessage);
      },
      removeSettingsError(path: Path, errorId: string) {
        renderer.settings.errors.remove(path, errorId);
      },
    });
    this.add(this.#annotations);

    renderer.input.on("mousedown", (mouseDownCursorCoords) => {
      this.#camera.getPanOffset(this.#dragStartPanOffset);
      this.#dragStartMouseCoords.copy(mouseDownCursorCoords);

      renderer.input.trackDrag((mouseMoveCursorCoords) => {
        this.#camera.setPanOffset(
          mouseMoveCursorCoords
            .clone()
            .sub(this.#dragStartMouseCoords)
            .add(this.#dragStartPanOffset),
        );
        this.#hasModifiedView = true;
        this.dispatchEvent({ type: "hasModifiedViewChanged" });
        this.renderer.queueAnimationFrame();
      });
    });

    renderer.input.on("wheel", (cursorCoords, _worldSpaceCursorCoords, event) => {
      this.#camera.updateZoomFromWheel(
        // Clamp wheel deltas which can vary wildly across different operating systems, browsers, and input devices.
        1 - 0.01 * THREE.MathUtils.clamp(event.deltaY, -30, 30),
        cursorCoords,
      );
      this.#updateAnnotationsScale();
      this.#hasModifiedView = true;
      this.dispatchEvent({ type: "hasModifiedViewChanged" });
      this.renderer.queueAnimationFrame();
    });

    this.renderer.on("topicsChanged", this.#handleTopicsChanged);
    this.renderer.on("configApplied", this.#handleConfigChange);
    this.#handleTopicsChanged();
  }

  protected initMessageHandler(config: Immutable<ConfigWithDefaults>): IMessageHandler {
    return new MessageHandler(config, this.hud, () => this.imageRenderable != undefined);
  }

  public hasModifiedView(): boolean {
    return this.#hasModifiedView;
  }

  /** Zoom around a canvas-pixel point, as the wheel does (annotation view shortcuts). */
  public zoomViewAt(ratio: number, canvasX: number, canvasY: number): void {
    this.#camera.updateZoomFromWheel(ratio, new THREE.Vector2(canvasX, canvasY));
    this.#updateAnnotationsScale();
    this.#hasModifiedView = true;
    this.dispatchEvent({ type: "hasModifiedViewChanged" });
    this.renderer.queueAnimationFrame();
  }

  /** Pan by screen pixels, as a drag does. */
  public panViewBy(dx: number, dy: number): void {
    const offset = new THREE.Vector2();
    this.#camera.getPanOffset(offset);
    this.#camera.setPanOffset(offset.add(new THREE.Vector2(dx, dy)));
    this.#hasModifiedView = true;
    this.dispatchEvent({ type: "hasModifiedViewChanged" });
    this.renderer.queueAnimationFrame();
  }

  public resetViewModifications(): void {
    this.#hasModifiedView = false;
    this.#camera.resetModifications();
    this.#updateAnnotationsScale();
    this.dispatchEvent({ type: "hasModifiedViewChanged" });
  }

  public override getSubscriptions(): readonly AnyRendererSubscription[] {
    const subscriptions: AnyRendererSubscription[] = [
      {
        type: "schema",
        schemaNames: ALL_SUPPORTED_CALIBRATION_SCHEMAS,
        subscription: {
          handler: this.messageHandler.handleCameraInfo,
          shouldSubscribe: this.#cameraInfoShouldSubscribe,
        },
      },
      {
        type: "schema",
        schemaNames: ROS_IMAGE_DATATYPES,
        subscription: {
          handler: this.messageHandler.handleRosRawImage,
          shouldSubscribe: this.imageShouldSubscribe,
          filterQueue: this.#filterMessageQueue.bind(this),
        },
      },
      {
        type: "schema",
        schemaNames: ROS_COMPRESSED_IMAGE_DATATYPES,
        subscription: {
          handler: this.messageHandler.handleRosCompressedImage,
          shouldSubscribe: this.imageShouldSubscribe,
          filterQueue: this.#filterMessageQueue.bind(this),
        },
      },
      {
        type: "schema",
        schemaNames: RAW_IMAGE_DATATYPES,
        subscription: {
          handler: this.messageHandler.handleRawImage,
          shouldSubscribe: this.imageShouldSubscribe,
          filterQueue: this.#filterMessageQueue.bind(this),
        },
      },
      {
        type: "schema",
        schemaNames: COMPRESSED_IMAGE_DATATYPES,
        subscription: {
          handler: this.messageHandler.handleCompressedImage,
          shouldSubscribe: this.imageShouldSubscribe,
          filterQueue: this.#filterMessageQueue.bind(this),
        },
      },
      {
        type: "schema",
        schemaNames: COMPRESSED_VIDEO_DATATYPES,
        subscription: {
          processQueue: this.#processCompressedVideoQueue,
          preload: false,
          shouldSubscribe: this.imageShouldSubscribe,
        },
      },
      {
        type: "schema",
        schemaNames: REMOTE_VIDEO_FRAME_REFERENCE_DATATYPES,
        subscription: {
          handler: this.#handleRemoteVideoFrameReference,
          shouldSubscribe: this.imageShouldSubscribe,
          filterQueue: this.#filterMessageQueue.bind(this),
        },
      },
    ];
    return subscriptions.concat(this.#annotations.getSubscriptions());
  }

  #filterMessageQueue<T>(msgs: MessageEvent<T>[]): MessageEvent<T>[] {
    // only take multiple images in if synchronization is enabled
    if (!this.getImageModeSettings().synchronize) {
      return msgs.slice(msgs.length - 1);
    }
    return msgs;
  }

  public override dispose(): void {
    this.#segmentationCapture = undefined;
    this.#segmentationBlockedImage = undefined;
    i18n.off("languageChanged", this.#handleLanguageChanged);
    this.renderer.settings.errors.off("update", this.#handleErrorChange);
    this.renderer.settings.errors.off("clear", this.#handleErrorChange);
    this.renderer.settings.errors.off("remove", this.#handleErrorChange);
    this.renderer.off("topicsChanged", this.#handleTopicsChanged);
    this.renderer.off("configApplied", this.#handleConfigChange);
    this.#unregisterSyncTopic();
    this.#compressedVideoController?.dispose();
    this.#annotations.dispose();
    this.#unsubscribeMaskOverlay?.();
    this.#segmentationMasks?.dispose();
    this.#segmentationMasks = undefined;
    this.imageRenderable?.dispose();
    super.dispose();
  }

  public override startFrame(
    currentTime: bigint,
    renderFrameId: AnyFrameId,
    fixedFrameId: AnyFrameId,
  ): void {
    super.startFrame(currentTime, renderFrameId, fixedFrameId);
    // The image committed its candidate on the renderer's startFrame event, before this runs, so
    // the overlay binds to the exact frame drawn by this gl.render.
    const bridge = this.#segmentationBridge;
    if (
      bridge != undefined &&
      this.#segmentationMasks == undefined &&
      bridge.maskOverlay.get() != undefined
    ) {
      this.#segmentationMasks = bridge.createMaskLayer({
        // Read lazily: test renderers have no GL context.
        maxTextureSize: () => this.renderer.gl.capabilities.maxTextureSize,
        onChange: () => {
          this.renderer.queueAnimationFrame();
        },
        subscribeContextRestored: (listener) => {
          const canvas = this.renderer.gl.domElement;
          canvas.addEventListener("webglcontextrestored", listener);
          return () => {
            canvas.removeEventListener("webglcontextrestored", listener);
          };
        },
      });
    }
    this.#segmentationMasks?.update(this.imageRenderable);
  }

  /**
   * Connects this panel to the segmentation editor: masks it publishes are drawn over the
   * image. Without a bridge (the default) no segmentation code runs.
   */
  public setSegmentationBridge(bridge: SegmentationPanelBridge | undefined): void {
    if (bridge === this.#segmentationBridge) {
      return;
    }
    this.#unsubscribeMaskOverlay?.();
    this.#unsubscribeMaskOverlay = undefined;
    this.#segmentationMasks?.dispose();
    this.#segmentationMasks = undefined;
    this.#segmentationBridge = bridge;
    if (!bridge) {
      // No editor is left to ask for a capture, so nothing may hold a decoded frame for one.
      this.#segmentationCaptureRequested = false;
      this.#segmentationBlockedImage = undefined;
      this.#segmentationCapture = undefined;
    }
    // Only redraws so the next frame can build the layer; once built, the layer subscribes itself.
    this.#unsubscribeMaskOverlay = bridge?.maskOverlay.subscribe(() => {
      if (this.#segmentationMasks == undefined) {
        this.renderer.queueAnimationFrame();
      }
    });
    this.renderer.queueAnimationFrame();
  }

  public override handleSeek(): void {
    const topic = this.#compressedVideoTopic;
    if (topic != undefined && this.#isTopicManagedBySync(topic)) {
      const currentEpoch = this.renderer.syncCoordinator!.getEpoch();
      const preserveInitialSyncFrame =
        this.#observedSeekEpoch == undefined && this.#stagedSyncEpoch === currentEpoch;
      this.#observedSeekEpoch = currentEpoch;
      if (preserveInitialSyncFrame) {
        // Initial mount's setTopics() can synchronously register and stage the current epoch's
        // paused frame right before the synthetic initial didSeek runs; keep that frame intact.
        return;
      }
      this.#blockSegmentationCaptureOfCurrentImage();
      this.#segmentationCapture = undefined;
      this.imageRenderable?.invalidateImage();
      return;
    }
    this.#blockSegmentationCaptureOfCurrentImage();
    this.#segmentationCapture = undefined;
    this.imageRenderable?.invalidateImage();
    if (topic == undefined) {
      return;
    }
    this.#compressedVideoControllerForTopic(topic).handleSeek();
  }

  public override removeAllRenderables(options: RemoveAllRenderablesOptions = {}): void {
    const topic = this.#compressedVideoTopic;
    const preserveInitialSyncFrame =
      options.reason === "seek" &&
      topic != undefined &&
      this.#isTopicManagedBySync(topic) &&
      this.#observedSeekEpoch == undefined &&
      this.#stagedSyncEpoch === this.renderer.syncCoordinator?.getEpoch();
    if (!preserveInitialSyncFrame) {
      this.#blockSegmentationCaptureOfCurrentImage();
      this.#segmentationCapture = undefined;
      // To avoid flickering while seeking or changing subscriptions, we avoid clearing the
      // ImageRenderable for a short timeout. When a new image message arrives, we cancel the timeout,
      // so the old image will continue displaying until the new one has been decoded.
      if (this.#removeImageTimeout == undefined) {
        this.#removeImageTimeout = setTimeout(() => {
          this.#removeImageTimeout = undefined;
          this.#removeImageRenderable();
          this.renderer.queueAnimationFrame();
        }, REMOVE_IMAGE_TIMEOUT_MS);
      }
    }
    // A seek immediately replaces this recovery in handleSeek, which must acquire
    // the new playback lock before releasing the previous one.
    if (options.reason !== "seek") {
      this.#compressedVideoController?.resetPlaybackState();
    }
    // fallback camera model shouldn't ever be stale so we don't need to clear it
    if (!this.#fallbackCameraModelActive()) {
      this.#clearCameraModel();
    }
    this.#annotations.removeAllRenderables();
    this.messageHandler.clear();
    super.removeAllRenderables(options);
  }

  #removeImageRenderable(): void {
    this.#segmentationCapture = undefined;
    this.#segmentationBlockedImage = undefined;
    const hadImage = this.imageRenderable != undefined;
    this.imageRenderable?.dispose();
    this.imageRenderable?.removeFromParent();
    this.imageRenderable = undefined;
    // The retained image just left the canvas; re-evaluate the "waiting for image" overlay so it
    // can switch from the non-blocking notice to the full-panel empty state.
    if (hadImage) {
      this.messageHandler.refreshHUD();
    }
  }

  /**
   * If no image topic is selected, automatically select the first available one from `renderer.topics`.
   * Also auto-select a new calibration topic to match the new image topic.
   */
  #handleTopicsChanged = () => {
    this.#annotations.handleTopicsChanged(this.renderer.topics);
    const configuredImageTopic = this.getImageModeSettings().imageTopic;
    if (configuredImageTopic != undefined) {
      this.#setCompressedVideoTopic(configuredImageTopic);
      this.messageHandler.setConfig(this.getImageModeSettings());
      return;
    }

    const imageTopic = this.renderer.topics?.find((topic) =>
      topicIsConvertibleToSchema(topic, this.supportedImageSchemas),
    );

    this.hud.displayIfTrue(imageTopic == undefined, NO_IMAGE_TOPICS_HUD_ITEM);

    if (imageTopic) {
      this.setImageTopic(imageTopic);
    } else {
      this.#setCompressedVideoTopic(undefined);
    }
    this.messageHandler.setConfig(this.getImageModeSettings());
  };

  #handleConfigChange = () => {
    const config = this.getImageModeSettings();
    if (
      this.imageRenderable?.userData.topic !== config.imageTopic ||
      this.#compressedVideoTopicFor(config.imageTopic) !== this.#compressedVideoTopic
    ) {
      this.#removeImageRenderable();
    }
    this.#setCompressedVideoTopic(config.imageTopic);
    this.#applySynchronizationSetting(config);
    this.messageHandler.setConfig(config);
  };

  #applySynchronizationSetting({ synchronize }: { synchronize: boolean }): void {
    if (synchronize === this.#synchronize) {
      return;
    }
    this.#synchronize = synchronize;
    this.#compressedVideoController?.resetPlaybackState();
    this.hud.removeGroup(IMAGE_MODE_HUD_GROUP_ID);
    if (synchronize) {
      this.#annotations.removeAllRenderables();
    }
  }

  #setCompressedVideoTopic(topic: string | undefined): void {
    const compressedVideoTopic = this.#compressedVideoTopicFor(topic);

    if (this.#compressedVideoTopic === compressedVideoTopic) {
      this.#updateSyncTopicRegistration();
      return;
    }

    this.#unregisterSyncTopic();
    this.#compressedVideoController?.dispose();
    this.#compressedVideoController = undefined;
    this.#compressedVideoTopic = compressedVideoTopic;
    this.#updateSyncTopicRegistration();
  }

  #isTopicManagedBySync(topic: string): boolean {
    const coordinator = this.renderer.syncCoordinator;
    const panelId = this.renderer.syncPanelId;
    if (coordinator == undefined || panelId == undefined) {
      return false;
    }
    const topicObj =
      this.renderer.topicsByName?.get(topic) ??
      this.renderer.topics?.find((candidate) => candidate.name === topic);
    // Converted topics (via MessageConverter) fall back to CompressedVideoController.
    if (topicObj == undefined || !COMPRESSED_VIDEO_DATATYPES.has(topicObj.schemaName)) {
      return false;
    }
    return coordinator.isTopicManaged(topic);
  }

  #updateSyncTopicRegistration(): void {
    const topic = this.#compressedVideoTopic;
    const desired = topic != undefined && this.#isTopicManagedBySync(topic) ? topic : undefined;
    if (desired === this.#syncRegisteredTopic) {
      return;
    }
    this.#unregisterSyncTopic();
    if (desired != undefined) {
      // Single ownership: dispose any legacy controller when TopicVideoTrack owns this topic.
      this.#compressedVideoController?.dispose();
      this.#compressedVideoController = undefined;
      this.#syncRegisteredTopic = desired;
      this.renderer.syncCoordinator!.registerParticipant(this.renderer.syncPanelId!, desired, {
        diagnosticsPanelId: this.renderer.diagnostics?.panelId,
        onDirectCommit: this.#handleDirectSyncCommit,
      });
    }
  }

  #unregisterSyncTopic(): void {
    if (this.#syncRegisteredTopic == undefined) {
      return;
    }
    const registeredTopic = this.#syncRegisteredTopic;
    this.#syncRegisteredTopic = undefined;
    this.#observedSeekEpoch = undefined;
    this.#stagedSyncEpoch = undefined;
    this.#deferredDirectCommit = undefined;
    this.#clearSyncHudItems();
    const panelId = this.renderer.syncPanelId;
    if (panelId != undefined) {
      this.renderer.syncCoordinator?.unregisterParticipant(panelId, registeredTopic);
    }
  }

  #clearSyncHudItems(): void {
    this.hud.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
    this.hud.removeHUDItem(SYNC_RECOVERING_HUD_ID);
    this.hud.removeHUDItem(SYNC_STALLED_HUD_ID);
  }

  #handleDirectSyncCommit = (meta: DirectCommitMeta): void => {
    const coordinator = this.renderer.syncCoordinator;
    const panelId = this.renderer.syncPanelId;
    const topic = this.#compressedVideoTopic;
    if (coordinator == undefined || panelId == undefined || topic == undefined) {
      return;
    }
    const currentEpoch = coordinator.getEpoch();
    // On a paused seek whose warm GOP decoded before React delivered didSeek + updated
    // renderer.currentTime, defer staging until #processCompressedVideoQueue runs after didSeek!
    if (meta.requiresDidSeek && this.#observedSeekEpoch !== currentEpoch) {
      this.#deferredDirectCommit = { commitId: meta.commitId, epoch: currentEpoch };
      return;
    }
    this.#deferredDirectCommit = undefined;
    const slot = coordinator.claimCommitSlot(meta.commitId, panelId, topic);
    if (slot != undefined) {
      this.#applySyncPresentationSlot(topic, meta.commitId, slot);
    }
    void coordinator.awaitCommitRender(meta.commitId, panelId, () => {
      this.renderer.animationFrame();
    });
  };

  #applySyncPresentationSlot(topic: string, commitId: number, slot: TopicPresentationSlot): void {
    const coordinator = this.renderer.syncCoordinator;
    if (this.#removeImageTimeout != undefined) {
      clearTimeout(this.#removeImageTimeout);
      this.#removeImageTimeout = undefined;
    }

    switch (slot.status) {
      case "ready": {
        this.#clearSyncHudItems();
        this.hud.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
        this.hud.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
        if (slot.frame != undefined) {
          this.#stageSyncedVideoFrame(
            topic,
            commitId,
            slot.frame,
            slot.event,
            slot.onFrameClosed,
            coordinator,
          );
        }
        break;
      }
      case "stale_source": {
        this.hud.removeHUDItem(SYNC_RECOVERING_HUD_ID);
        this.hud.removeHUDItem(SYNC_STALLED_HUD_ID);
        this.hud.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
        this.hud.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
        const lagMs = Math.round(slot.skewMs);
        this.hud.displayIfTrue(true, {
          id: SYNC_STALE_SOURCE_HUD_ID,
          displayType: "notice",
          group: IMAGE_MODE_HUD_GROUP_ID,
          getMessage: () =>
            slot.streamEnded
              ? t("threeDee:streamEndedFrame", { lagMs })
              : t("threeDee:staleSourceFrame", { lagMs }),
        });
        if (slot.clearDisplay) {
          if (slot.frame != undefined) {
            closeVideoFrameSafe(slot.frame);
            slot.onFrameClosed?.();
          }
          this.imageRenderable?.clearDisplayedVideoFrame();
        } else if (slot.frame != undefined) {
          this.#stageSyncedVideoFrame(
            topic,
            commitId,
            slot.frame,
            slot.event,
            slot.onFrameClosed,
            coordinator,
          );
        }
        break;
      }
      case "no_frame_before_t": {
        this.#clearSyncHudItems();
        this.imageRenderable?.clearDisplayedVideoFrame();
        break;
      }
      case "waiting_keyframe": {
        this.#clearSyncHudItems();
        const diag = this.renderer.diagnostics;
        if (diag != undefined) {
          diag.session.panel(diag.panelId, topic).status = "waiting";
        }
        break;
      }
      case "decoder_recovering": {
        this.hud.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
        this.hud.removeHUDItem(SYNC_STALLED_HUD_ID);
        this.hud.displayIfTrue(true, {
          id: SYNC_RECOVERING_HUD_ID,
          displayType: "notice",
          group: IMAGE_MODE_HUD_GROUP_ID,
          getMessage: () => t("threeDee:decoderRecovering"),
        });
        break;
      }
      case "decoder_stalled": {
        this.hud.removeHUDItem(SYNC_STALE_SOURCE_HUD_ID);
        this.hud.removeHUDItem(SYNC_RECOVERING_HUD_ID);
        const lagMs = Math.round(slot.stallDurationMs);
        this.hud.displayIfTrue(true, {
          id: SYNC_STALLED_HUD_ID,
          displayType: "notice",
          group: IMAGE_MODE_HUD_GROUP_ID,
          getMessage: () => t("threeDee:decoderStalled", { lagMs }),
        });
        break;
      }
      case "error": {
        this.#clearSyncHudItems();
        this.renderer.settings.errors.add(IMAGE_TOPIC_PATH, "SyncVideoDecodeError", slot.error);
        break;
      }
    }
  }

  #stageSyncedVideoFrame(
    topic: string,
    commitId: number,
    frame: VideoFrame,
    event: CompressedVideoFrameEvent,
    onFrameClosed: (() => void) | undefined,
    coordinator: IRenderer["syncCoordinator"],
  ): void {
    this.#stagedSyncEpoch = coordinator?.getEpoch();
    const receiveTime = toNanoSec(event.receiveTime);
    const renderable = this.#getImageRenderable(
      topic,
      receiveTime,
      undefined,
      event.message.frame_id,
    );
    if (this.#cameraModel) {
      renderable.userData.cameraInfo = this.#cameraModel.info;
      renderable.setCameraModel(this.#cameraModel.model);
    }
    renderable.stagePreDecodedVideoFrame({
      frame,
      event,
      commitId,
      canCommitNow: () => (coordinator != undefined ? !coordinator.isCommitActive(commitId) : true),
      isRequestCurrent: () =>
        coordinator != undefined ? !coordinator.isCommitCancelled(commitId) : true,
      canDisplay: () => this.messageHandler.canDisplayImage(event),
      onDecoded: () => {
        if (this.#fallbackCameraModelActive()) {
          if (this.#updateFallbackCameraModel(renderable)) {
            this.#updateViewAndRenderables();
          }
        }
      },
      updateImageState: (committedEvent) => {
        this.#directlyDisplayedSeekImages.add(committedEvent.message);
        try {
          this.messageHandler.updateImageState(committedEvent, committedEvent.message);
        } finally {
          this.#directlyDisplayedSeekImages.delete(committedEvent.message);
        }
      },
      onFrameClosed,
    });
  }

  #compressedVideoTopicFor(topicName: string | undefined): string | undefined {
    if (topicName == undefined) {
      return undefined;
    }

    const topic =
      this.renderer.topicsByName?.get(topicName) ??
      this.renderer.topics?.find((candidate) => candidate.name === topicName);
    if (topic == undefined || !topicIsConvertibleToSchema(topic, COMPRESSED_VIDEO_DATATYPES)) {
      return undefined;
    }
    return topicName;
  }

  /** Sets specified image topic on the config and updates calibration topic if a match is found.
   *  Does not check that image topic is different
   **/
  protected setImageTopic(imageTopic: Topic): void {
    const matchingCalibrationTopic = this.#getMatchingCalibrationTopic(imageTopic.name);
    // don't want renderables shared across topics to ensure clean state for new topic
    this.#removeImageRenderable();
    this.#setCompressedVideoTopic(imageTopic.name);

    this.renderer.updateConfig((draft) => {
      draft.imageMode.imageTopic = imageTopic.name;
      if (matchingCalibrationTopic != undefined) {
        if (draft.imageMode.calibrationTopic !== matchingCalibrationTopic.name) {
          this.#clearCameraModel();
        }
        draft.imageMode.calibrationTopic = matchingCalibrationTopic.name;
      }
    });
    if (matchingCalibrationTopic) {
      this.renderer.disableImageOnlySubscriptionMode();
    }
  }

  /** Choose a calibration topic that best matches the given `imageTopic`. */
  #getMatchingCalibrationTopic(imageTopic: string): Topic | undefined {
    const prefix = getTopicMatchPrefix(imageTopic);
    if (prefix == undefined) {
      return undefined;
    }
    return this.renderer.topics?.find(
      (topic) =>
        topicIsConvertibleToSchema(topic, ALL_SUPPORTED_CALIBRATION_SCHEMAS) &&
        topic.name.startsWith(prefix),
    );
  }

  public override settingsNodes(): SettingsTreeEntry[] {
    const handler = this.handleSettingsAction;

    const settings = this.getImageModeSettings();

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

    const imageTopics = filterMap(this.renderer.topics ?? [], (topic) => {
      if (!topicIsConvertibleToSchema(topic, this.supportedImageSchemas)) {
        return;
      }
      return { label: topic.name, value: topic.name };
    });

    const calibrationTopics: { label: string; value: string | undefined }[] = filterMap(
      this.renderer.topics ?? [],
      (topic) => {
        if (!topicIsConvertibleToSchema(topic, ALL_SUPPORTED_CALIBRATION_SCHEMAS)) {
          return;
        }
        return { label: topic.name, value: topic.name };
      },
    );

    // Sort calibration topics with prefixes matching the image topic to the top.
    if (imageTopicName) {
      sortPrefixMatchesToFront(calibrationTopics, imageTopicName, (option) => option.label);
    }

    // add unselected camera calibration option
    calibrationTopics.unshift({ label: t3D("none"), value: undefined });

    const imageTopicExists =
      !imageTopicName || imageTopics.some((topic) => topic.value === imageTopicName);
    this.renderer.settings.errors.errorIfFalse(
      imageTopicExists,
      IMAGE_TOPIC_PATH,
      IMAGE_TOPIC_UNAVAILABLE,
      t("threeDee:topicNotAvailable", { topic: imageTopicName }),
    );

    const calibrationTopicExists = !(
      calibrationTopic && !calibrationTopics.some((topic) => topic.value === calibrationTopic)
    );

    this.renderer.settings.errors.errorIfFalse(
      calibrationTopicExists,
      CALIBRATION_TOPIC_PATH,
      CALIBRATION_TOPIC_UNAVAILABLE,
      t("threeDee:topicNotAvailable", { topic: calibrationTopic }),
    );

    const bothTopicsDoNotExist = !imageTopicExists && !calibrationTopicExists;
    this.hud.displayIfTrue(bothTopicsDoNotExist, {
      id: BOTH_TOPICS_DO_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: "IMAGE_MODE",
      getMessage: () => t3D("imageAndCalibrationDNE"),
    });

    this.hud.displayIfTrue(!imageTopicExists && calibrationTopic == undefined, {
      id: IMAGE_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: "IMAGE_MODE",
      getMessage: () => t3D("imageTopicDNE"),
    });

    this.hud.displayIfTrue(imageTopicExists && !calibrationTopicExists, {
      id: CALIBRATION_TOPIC_DOES_NOT_EXIST_HUD_ITEM_ID,
      displayType: "empty",
      group: "IMAGE_MODE",
      getMessage: () => t3D("calibrationTopicDNE"),
    });

    const imageTopicError = this.renderer.settings.errors.errors.errorAtPath(IMAGE_TOPIC_PATH);
    const calibrationTopicError =
      this.renderer.settings.errors.errors.errorAtPath(CALIBRATION_TOPIC_PATH);

    const fields: SettingsTreeFields = {};
    fields.imageTopic = {
      label: t3D("topic"),
      input: "select",
      value: imageTopicName,
      options: imageTopics,
      error: imageTopicError,
    };
    fields.calibrationTopic = {
      label: t3D("calibration"),
      input: "select",
      value: calibrationTopic,
      options: calibrationTopics,
      error: calibrationTopicError,
    };
    fields.synchronize = {
      input: "boolean",
      label: t3D("syncByTimestamp"),
      value: synchronize,
    };
    fields.flipHorizontal = {
      input: "boolean",
      label: t3D("flipHorizontal"),
      value: flipHorizontal,
    };
    fields.flipVertical = {
      input: "boolean",
      label: t3D("flipVertical"),
      value: flipVertical,
    };
    fields.rotation = {
      input: "toggle",
      label: t3D("rotation"),
      value: rotation,
      options: [
        { label: "0°", value: 0 },
        { label: "90°", value: 90 },
        { label: "180°", value: 180 },
        { label: "270°", value: 270 },
      ],
    };
    fields.brightness = {
      input: "slider",
      label: t3D("brightness"),
      min: MIN_BRIGHTNESS,
      max: MAX_BRIGHTNESS,
      value: brightness,
      step: 5,
    };
    fields.contrast = {
      input: "slider",
      label: t3D("contrast"),
      min: MIN_CONTRAST,
      max: MAX_CONTRAST,
      value: contrast,
      step: 5,
    };

    const imageTopic =
      imageTopicName != undefined ? this.renderer.topicsByName?.get(imageTopicName) : undefined;
    const isRawImageTopic =
      imageTopic != undefined &&
      topicIsConvertibleToSchema(imageTopic, SUPPORTED_RAW_IMAGE_SCHEMAS);

    // color settings only apply to raw image topics, so we can hide them otherwise
    if (isRawImageTopic) {
      const colorModeFields = colorModeSettingsFields({
        config: settings as ImageModeConfig,

        defaults: {
          gradient: DEFAULT_IMAGE_CONFIG.gradient,
        },
        modifiers: {
          supportsPackedRgbModes: false,
          supportsRgbaFieldsMode: false,
          hideFlatColor: true,
          hideExplicitAlpha: true,
        },
      });

      Object.assign(fields, colorModeFields);
    }

    return [
      {
        path: ["imageMode"],
        node: {
          label: t("settingsEditor:general"),
          defaultExpansionState: "expanded",
          handler,
          fields,
        },
      },
      ...this.#annotations.settingsNodes(),
    ];
  }

  public override handleSettingsAction = (action: SettingsTreeAction): void => {
    if (action.action !== "update" || action.payload.path.length === 0) {
      return;
    }

    const path = action.payload.path;
    const category = path[0]!;
    const value = action.payload.value;

    if (category !== "imageMode") {
      return;
    }

    const prevImageModeConfig = this.getImageModeSettings();
    this.saveSetting(path, value);
    const config = this.getImageModeSettings();

    const calibrationTopicChanged =
      config.calibrationTopic !== prevImageModeConfig.calibrationTopic;
    if (calibrationTopicChanged) {
      this.#lastFallbackCameraKey = undefined;
      const changingToUnselectedCalibration = config.calibrationTopic == undefined;
      if (changingToUnselectedCalibration) {
        this.renderer.enableImageOnlySubscriptionMode();
        if (this.imageRenderable) {
          this.#updateFallbackCameraModel(this.imageRenderable);
        }
      }

      const changingFromUnselectedCalibration = prevImageModeConfig.calibrationTopic == undefined;
      if (changingFromUnselectedCalibration) {
        this.renderer.disableImageOnlySubscriptionMode();
      }
    }

    const imageTopicChanged = config.imageTopic !== prevImageModeConfig.imageTopic;
    if (imageTopicChanged && config.imageTopic != undefined) {
      const imageTopic = this.renderer.topics?.find((topic) => topic.name === config.imageTopic);
      if (imageTopic) {
        this.setImageTopic(imageTopic);
      }
    }

    if (config.rotation !== prevImageModeConfig.rotation) {
      this.#camera.setRotation(config.rotation);
    }
    if (config.flipHorizontal !== prevImageModeConfig.flipHorizontal) {
      this.#camera.setFlipHorizontal(config.flipHorizontal);
    }
    if (config.flipVertical !== prevImageModeConfig.flipVertical) {
      this.#camera.setFlipVertical(config.flipVertical);
    }
    this.imageRenderable?.setSettings({
      ...this.imageRenderable.userData.settings,
      colorMode: config.colorMode,
      flatColor: config.flatColor,
      gradient: config.gradient as [string, string],
      colorMap: config.colorMap,
      explicitAlpha: config.explicitAlpha,
      minValue: config.minValue,
      maxValue: config.maxValue,
      brightness: config.brightness,
      contrast: config.contrast,
    });
    this.#applySynchronizationSetting(config);
    this.messageHandler.setConfig(config);

    this.#updateViewAndRenderables();

    // Update the settings sidebar
    this.updateSettingsTree();
  };

  public override getDropEffectForPath = (
    path: DraggedMessagePath,
  ): "add" | "replace" | undefined => {
    if (!path.isTopic || path.rootSchemaName == undefined) {
      return undefined;
    }
    if (this.supportedImageSchemas.has(path.rootSchemaName)) {
      return "replace";
    } else if (this.#annotations.supportedAnnotationSchemas.has(path.rootSchemaName)) {
      return "add";
    }
    return undefined;
  };

  public override updateConfigForDropPath = (
    draft: Writable<RendererConfig>,
    path: DraggedMessagePath,
  ): void => {
    if (path.rootSchemaName == undefined) {
      return;
    }
    if (this.supportedImageSchemas.has(path.rootSchemaName)) {
      draft.imageMode.imageTopic = path.topicName;
    } else if (this.#annotations.supportedAnnotationSchemas.has(path.rootSchemaName)) {
      draft.imageMode.annotations ??= {};
      draft.imageMode.annotations[path.topicName] = { visible: true };
    }
  };

  #cameraInfoShouldSubscribe = (topic: string): boolean => {
    return this.getImageModeSettings().calibrationTopic === topic;
  };

  protected imageShouldSubscribe = (topic: string): boolean => {
    return this.getImageModeSettings().imageTopic === topic;
  };

  #processCompressedVideoQueue = async (
    queue: readonly PartialMessageEvent<CompressedVideo>[],
  ): Promise<void> => {
    const imageWork = this.#imageWork;
    this.#imageWork = undefined;
    const topic = this.#compressedVideoTopic;
    if (topic == undefined) {
      await imageWork;
      return;
    }
    const frames = queue.filter((event) => event.topic === topic);
    if (frames.length > 0) {
      this.messageHandler.recordCompressedVideoFrames(frames);
    }

    // Managed compressed-video topics are decoded ahead by SyncPresentationCoordinator's TopicVideoTrack.
    if (this.#isTopicManagedBySync(topic)) {
      this.#updateSyncTopicRegistration();
      const coordinator = this.renderer.syncCoordinator!;
      const panelId = this.renderer.syncPanelId!;
      const activeCommitId = this.renderer.activePresentationCommitId;
      const deferred =
        this.#deferredDirectCommit?.epoch === coordinator.getEpoch()
          ? this.#deferredDirectCommit
          : undefined;
      this.#deferredDirectCommit = undefined;

      const commitId = activeCommitId ?? deferred?.commitId;
      if (commitId != undefined) {
        const slot = coordinator.claimCommitSlot(commitId, panelId, topic);
        if (slot != undefined) {
          this.#applySyncPresentationSlot(topic, commitId, slot);
        }
        // If ThreeDeeRender did not own this commitId via activePresentationCommitId (e.g., direct
        // paused-seek delivery), join the coordinator's shared rAF barrier here after didSeek ran.
        if (activeCommitId == undefined && deferred != undefined) {
          await coordinator.awaitCommitRender(commitId, panelId, () => {
            this.renderer.animationFrame();
          });
        }
      }
      await imageWork;
      return;
    }

    this.#unregisterSyncTopic();
    const controller = this.#compressedVideoControllerForTopic(topic);
    controller.updatePlaybackState();
    const atEnd =
      this.renderer.endTime != undefined && this.renderer.currentTime >= this.renderer.endTime;
    await Promise.all([
      imageWork,
      controller.enqueueVideoFrames(frames, {}, atEnd ? "end" : "normal"),
    ]);
  };

  #handleRemoteVideoFrameReference = (
    messageEvent: PartialMessageEvent<RemoteVideoFrameReference>,
  ): void => {
    this.messageHandler.handleRemoteVideoFrameReference(messageEvent);
  };

  #displayCompressedVideoFrames: CompressedVideoDisplayFrames = async (
    frames,
    mode,
    options,
  ): Promise<ImageSetImageResult> => {
    const targetFrame = frames[frames.length - 1];
    if (targetFrame == undefined) {
      return { ok: false, reason: "failed" };
    }

    if (mode === "seek") {
      return await this.#setCompressedVideoFramesOnRenderable(frames, mode, options);
    }

    // The batch may contain delta-prefix frames that the target depends on.
    // They must all reach the decoder, even when an intermediate output is displayed. Routing just the
    // target through the message handler would drop the prefix and break the H.264/H.265
    // reference chain.
    return await this.#setCompressedVideoFramesOnRenderable(frames, mode, {
      ...options,
      updateImageState: (event) => {
        options?.updateImageState?.(event);
        this.messageHandler.updateImageState(event, event.message);
      },
    });
  };

  #compressedVideoControllerForTopic(topic: string): CompressedVideoController {
    if (this.#compressedVideoTopic !== topic) {
      this.#setCompressedVideoTopic(topic);
    }
    if (this.#compressedVideoController == undefined) {
      this.#compressedVideoController = new CompressedVideoController({
        topic,
        renderer: this.renderer,
        displayFrames: this.#displayCompressedVideoFrames,
        cancelLateTarget: () => this.imageRenderable?.cancelLateTargetFrame(),
        resetDecoder: () => {
          this.imageRenderable?.resetForSeek();
        },
        onSeekKeyframeSearchChange: this.#handleSeekKeyframeSearchChange,
      });
      if (this.renderer.getPlaybackIsPlaying?.() === false) {
        this.#compressedVideoController.handleSeek();
      }
    } else {
      this.#compressedVideoController.updateOptions({
        displayFrames: this.#displayCompressedVideoFrames,
        cancelLateTarget: () => this.imageRenderable?.cancelLateTargetFrame(),
        resetDecoder: () => {
          this.imageRenderable?.resetForSeek();
        },
        onSeekKeyframeSearchChange: this.#handleSeekKeyframeSearchChange,
      });
    }
    return this.#compressedVideoController;
  }

  #handleSeekKeyframeSearchChange = ({ active }: SeekKeyframeSearchState): void => {
    if (!active) {
      return;
    }

    if (this.#removeImageTimeout != undefined) {
      clearTimeout(this.#removeImageTimeout);
      this.#removeImageTimeout = undefined;
    }
    this.hud.removeHUDItem(WAITING_FOR_IMAGES_EMPTY_HUD_ID);
    this.hud.removeHUDItem(WAITING_FOR_IMAGES_NOTICE_ID);
  };

  async #setCompressedVideoFramesOnRenderable(
    frames: readonly CompressedVideoFrameEvent[],
    mode: "direct" | "seek" | "playback",
    options?: SetCompressedVideoFramesOptions,
  ): Promise<ImageSetImageResult> {
    const targetFrame = frames[frames.length - 1];
    if (targetFrame == undefined) {
      return { ok: false, reason: "failed" };
    }

    const image = targetFrame.message;
    const topic = targetFrame.topic;
    const receiveTime = toNanoSec(targetFrame.receiveTime);
    const frameId = image.frame_id;

    if (this.#removeImageTimeout != undefined) {
      clearTimeout(this.#removeImageTimeout);
      this.#removeImageTimeout = undefined;
    }

    const renderable = this.#getImageRenderable(topic, receiveTime, undefined, frameId);

    if (this.#cameraModel) {
      renderable.userData.cameraInfo = this.#cameraModel.info;
      renderable.setCameraModel(this.#cameraModel.model);
    }

    const result = await renderable.setCompressedVideoFrames(frames, {
      ...options,
      canDisplayFrame: (event) => this.messageHandler.canDisplayImage(event),
      onDecoded: () => {
        options?.onDecoded?.();
        if (this.#fallbackCameraModelActive()) {
          if (this.#updateFallbackCameraModel(renderable)) {
            this.#updateViewAndRenderables();
          }
        }
      },
      updateImageState:
        mode === "seek"
          ? (event) => {
              options?.updateImageState?.(event);
              this.#directlyDisplayedSeekImages.add(event.message);
              try {
                this.messageHandler.updateImageState(event, event.message);
              } finally {
                this.#directlyDisplayedSeekImages.delete(event.message);
              }
            }
          : options?.updateImageState,
    });

    return result;
  }

  #updateFromMessageState = (
    newState: MessageRenderState,
    oldState: MessageRenderState | undefined,
  ): void => {
    if (newState.missingAnnotationTopics && this.#compressedVideoTopic == undefined) {
      this.#removeImageRenderable();
    }
    const displayedImage = this.imageRenderable?.userData.image;
    if (newState.image?.message === displayedImage && displayedImage != undefined) {
      this.#annotations.updateFromMessageState(newState);
    }
    if (
      newState.image != undefined &&
      newState.image.message !== oldState?.image?.message &&
      newState.image.message !== displayedImage &&
      !this.#directlyDisplayedSeekImages.has(newState.image.message)
    ) {
      if (newState.image.topic !== this.#compressedVideoTopic) {
        this.#handleImageChange(newState.image, newState.image.message, newState);
      }
    }
    if (newState.cameraInfo != undefined && newState.cameraInfo !== oldState?.cameraInfo) {
      this.#handleCameraInfoChange(newState.cameraInfo);
    }
  };

  /** Processes camera info messages and updates state */
  #handleCameraInfoChange = (cameraInfo: CameraInfo): void => {
    // Store the last camera info on each topic, when processing an image message we'll look up
    // the camera info by the info topic configured for the image
    this.#lastFallbackCameraKey = undefined;
    this.#updateCameraModel(cameraInfo);
    this.#updateViewAndRenderables();
  };

  #handleImageChange = (
    messageEvent: PartialMessageEvent<AnyImage>,
    image: AnyImage,
    state: MessageRenderState,
  ): void => {
    this.#imageWork = this.#setImageOnRenderable(messageEvent, image, state);
  };

  async #setImageOnRenderable(
    messageEvent: PartialMessageEvent<AnyImage>,
    image: AnyImage,
    state: MessageRenderState,
  ): Promise<ImageSetImageResult> {
    const topic = messageEvent.topic;
    const receiveTime = toNanoSec(messageEvent.receiveTime);
    const frameId = "header" in image ? image.header.frame_id : image.frame_id;

    if (this.#removeImageTimeout != undefined) {
      clearTimeout(this.#removeImageTimeout);
      this.#removeImageTimeout = undefined;
    }

    const renderable = this.#getImageRenderable(topic, receiveTime, undefined, frameId);

    if (this.#cameraModel) {
      renderable.userData.cameraInfo = this.#cameraModel.info;
      renderable.setCameraModel(this.#cameraModel.model);
    }

    const setImageResult = renderable.setImage(
      image,
      /*resizeWidth=*/ undefined,
      () => {
        this.#annotations.updateFromMessageState(state);
        if (this.#fallbackCameraModelActive()) {
          if (this.#updateFallbackCameraModel(renderable)) {
            this.#updateViewAndRenderables();
          }
        }
      },
      messageEvent,
    );
    return await setImageResult;
  }

  /** Creates a fallback camera model based off of the renderable with a decoded image and updates the camera.
   * Returns `true` when the camera model or renderable camera binding changed and requires `#updateViewAndRenderables()`.
   */
  #updateFallbackCameraModel(renderable: ImageRenderable): boolean {
    const decodedImage = renderable.getDecodedImage();
    const lastImageMessage = renderable.userData.image;
    // if we've already received an image, use it to create a fallback camera model
    // otherwise we would need to wait for the next image
    if (!decodedImage || !lastImageMessage) {
      return false;
    }
    const frameId = getFrameIdFromImage(lastImageMessage);
    const { width, height } = getDecodedImageDimensions(decodedImage);
    if (
      this.#cameraModel != undefined &&
      this.#lastFallbackCameraKey != undefined &&
      this.#lastFallbackCameraKey.width === width &&
      this.#lastFallbackCameraKey.height === height &&
      this.#lastFallbackCameraKey.frameId === frameId &&
      renderable.userData.cameraModel === this.#cameraModel.model
    ) {
      return false;
    }
    const cameraInfo = createFallbackCameraInfoForImage({
      frameId,
      height,
      width,
      focalLength: DEFAULT_FOCAL_LENGTH,
    });
    this.#updateCameraModel(cameraInfo);
    this.#lastFallbackCameraKey = { width, height, frameId };
    return true;
  }

  #fallbackCameraModelActive = (): boolean => {
    // Don't use #getImageModeSettings here for performance reasons
    return this.renderer.config.imageMode.calibrationTopic == undefined;
  };

  #clearCameraModel = (): void => {
    this.#cameraModel = undefined;
    this.#lastFallbackCameraKey = undefined;
    this.#camera.updateCamera(undefined);
    this.#camera.updateProjectionMatrix();
  };

  #getImageRenderable(
    topicName: string,
    receiveTime: bigint,
    image: AnyImage | undefined,
    frameId: string,
  ): ImageRenderable {
    let renderable = this.imageRenderable;
    if (renderable) {
      return renderable;
    }
    const config = this.getImageModeSettings();

    const userSettings: ImageRenderableSettings = {
      ...IMAGE_RENDERABLE_DEFAULT_SETTINGS,
      visible: true,
      colorMode: config.colorMode,
      gradient: config.gradient as [string, string],
      colorMap: config.colorMap,
      minValue: config.minValue,
      maxValue: config.maxValue,
      // planarProjectionFactor must be 1 to avoid imprecise projection due to small number of grid subdivisions
      planarProjectionFactor: 1,
    };
    const messageTime = image
      ? toNanoSec("header" in image ? image.header.stamp : image.timestamp)
      : 0n;
    renderable = this.initRenderable(topicName, {
      receiveTime,
      messageTime,
      firstMessageTime: messageTime,
      frameId: this.renderer.normalizeFrameId(frameId),
      pose: makePose(),
      settingsPath: IMAGE_TOPIC_PATH,
      topic: topicName,
      settings: userSettings,
      cameraInfo: undefined,
      cameraModel: undefined,
      image,
      texture: undefined,
      material: undefined,
      geometry: undefined,
      mesh: undefined,
    });

    this.add(renderable);
    this.imageRenderable = renderable;
    renderable.setRenderBehindScene();
    renderable.visible = true;
    return renderable;
  }

  protected initRenderable(topicName: string, userData: ImageUserData): ImageRenderable {
    return new ImageRenderable(topicName, this.renderer, userData);
  }

  /** Gets frame from active info or image message if info does not have one*/
  #getCurrentFrameId(): string | undefined {
    const { imageMode } = this.renderer.config;
    const { calibrationTopic, imageTopic } = imageMode;

    if (calibrationTopic == undefined && imageTopic == undefined) {
      return undefined;
    }

    const selectedCameraInfo = this.#cameraModel?.info;
    const selectedImage = this.imageRenderable?.userData.image;

    const cameraInfoFrameId = selectedCameraInfo?.header.frame_id;

    const imageFrameId = selectedImage && getFrameIdFromImage(selectedImage);

    if (imageFrameId != undefined) {
      if (imageFrameId !== cameraInfoFrameId) {
        this.renderer.settings.errors.add(
          IMAGE_TOPIC_PATH,
          IMAGE_TOPIC_DIFFERENT_FRAME,
          `Image topic's frame id (${imageFrameId}) does not match camera info's frame id (${cameraInfoFrameId})`,
        );
      } else {
        this.renderer.settings.errors.remove(IMAGE_TOPIC_PATH, IMAGE_TOPIC_DIFFERENT_FRAME);
      }
    }

    return cameraInfoFrameId ?? imageFrameId;
  }

  protected getImageModeSettings(): Immutable<ConfigWithDefaults> {
    const config = { ...this.renderer.config.imageMode };

    const colorMode =
      config.colorMode === "rgba-fields"
        ? DEFAULT_IMAGE_CONFIG.colorMode
        : (config.colorMode ?? DEFAULT_IMAGE_CONFIG.colorMode);

    // Ensures that no required fields are left undefined
    // rightmost values are applied last and have the most precedence
    return _.merge({}, DEFAULT_IMAGE_CONFIG, { colorMode }, config);
  }

  /**
   * Updates renderable, frame, and camera to be in sync with current camera model
   */
  #updateViewAndRenderables(): void {
    const cameraInfo = this.#cameraModel?.info;
    if (!this.#fallbackCameraModelActive() && !cameraInfo) {
      this.renderer.settings.errors.add(
        CALIBRATION_TOPIC_PATH,
        MISSING_CAMERA_INFO,
        "Missing camera info for topic",
      );
      return;
    } else {
      this.renderer.settings.errors.remove(CALIBRATION_TOPIC_PATH, MISSING_CAMERA_INFO);
    }

    // set the render frame id to the camera info's frame id
    this.renderer.setFollowFrameId(this.#getCurrentFrameId());
    if (this.#cameraModel?.model) {
      this.#camera.updateCamera(this.#cameraModel.model);
      this.#updateAnnotationsScale();
      const imageRenderable = this.imageRenderable;
      if (imageRenderable) {
        imageRenderable.userData.cameraInfo = this.#cameraModel.info;
        imageRenderable.setCameraModel(this.#cameraModel.model);
        imageRenderable.update();
      }
    }
  }

  /**
   * update this.cameraModel with a new model if the camera info has changed
   */
  #updateCameraModel(newCameraInfo: CameraInfo) {
    // If the camera info has not changed, we don't need to make a new model and can return the existing one
    const currentCameraInfo = this.#cameraModel?.info;
    const dataEqual = cameraInfosEqual(currentCameraInfo, newCameraInfo);

    if (dataEqual && currentCameraInfo != undefined) {
      return;
    }

    const model = this.#getPinholeCameraModel(newCameraInfo);

    if (model) {
      this.#cameraModel = {
        model,
        info: newCameraInfo,
      };
      this.#annotations.updateCameraModel(model);
    }
  }

  /**
   * Returns PinholeCameraModel for given CameraInfo
   * This function will set a topic error on the image topic if the camera model creation fails.
   * @param cameraInfo - CameraInfo to create model from
   */
  #getPinholeCameraModel(cameraInfo: CameraInfo): PinholeCameraModel | undefined {
    let model = undefined;
    try {
      model = new PinholeCameraModel(cameraInfo);
      this.renderer.settings.errors.remove(CALIBRATION_TOPIC_PATH, CAMERA_MODEL);
    } catch (errUnk) {
      this.#cameraModel = undefined;
      const err = errUnk as Error;
      this.renderer.settings.errors.add(CALIBRATION_TOPIC_PATH, CAMERA_MODEL, err.message);
    }
    return model;
  }

  public getActiveCamera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this.#camera;
  }

  public handleResize(width: number, height: number, _pixelRatio: number): void {
    this.#camera.setCanvasSize(width, height);
    this.#updateAnnotationsScale();
  }

  #updateAnnotationsScale(): void {
    this.#annotations.updateScale(
      this.#camera.getEffectiveScale(),
      this.renderer.input.canvasSize.width,
      this.renderer.input.canvasSize.height,
      this.renderer.getPixelRatio(),
    );
  }

  public setCameraState(): void {
    this.#updateViewAndRenderables();
  }

  public getCameraState(): undefined {
    return undefined;
  }

  #handleErrorChange = (): void => {
    this.updateSettingsTree();
  };

  #segmentationCapture: { image: SegmentationImage; encode: () => string } | undefined;
  #segmentationBlockedImage: object | undefined;
  /** Set once something asks for a capture; panels nobody annotates never hold a frame for it. */
  #segmentationCaptureRequested = false;

  /**
   * A capture right after a seek must not return the frame shown before it. Blocked while an editor
   * is connected, even before its first capture, or after one was requested.
   */
  #blockSegmentationCaptureOfCurrentImage(): void {
    if (this.#segmentationCaptureRequested || this.#segmentationBridge != undefined) {
      this.#segmentationBlockedImage = this.imageRenderable?.userData.displayedFrameState;
    }
  }

  /**
   * The compressed frames this panel still holds for its image topic, in receive order. Only what
   * the decoder cache has kept, so the list grows as playback and seeks bring frames in.
   */
  public cachedSegmentationFrames(): MessageEvent[] {
    const topic = this.getImageModeSettings().imageTopic;
    if (topic == undefined || this.#compressedVideoTopic !== topic) {
      return [];
    }
    if (this.#isTopicManagedBySync(topic)) {
      return this.renderer.syncCoordinator?.cachedFrames(topic) ?? [];
    }
    return this.#compressedVideoController?.cachedFrames() ?? [];
  }

  public captureSegmentationImageMetadata(): SegmentationImageMetadata | undefined {
    this.#segmentationCaptureRequested = true;
    const renderable = this.imageRenderable;
    // The picture on screen is what counts. Its pixels may be gone (playback closes each frame
    // once uploaded), so neither readiness nor identity may depend on them.
    const size = renderable?.getDisplayedImageSize();
    const displayed = renderable?.userData.displayedFrameState;
    if (
      !size ||
      !displayed ||
      displayed === this.#segmentationBlockedImage ||
      renderable.userData.topic !== this.getImageModeSettings().imageTopic
    ) {
      return undefined;
    }
    const { width, height } = size;
    const mesh = renderable.userData.mesh;
    // Only a connected editor reads the projection; it supplies the code that computes it.
    const view =
      mesh && this.#segmentationBridge
        ? this.#segmentationBridge.nativeImageView(
            mesh,
            this.#camera,
            this.renderer.input.canvasSize.width,
            this.renderer.input.canvasSize.height,
            width,
            height,
          )
        : undefined;
    this.#segmentationBlockedImage = undefined;
    const message = displayed.image;
    return {
      nativeView: view,
      imageWidth: width,
      imageHeight: height,
      topic: renderable.userData.topic,
      timestamp: "header" in message ? message.header.stamp : message.timestamp,
      receiveTime: fromNanoSec(displayed.receiveTime),
      // A new object for every frame committed to the screen, also when a message shows twice.
      decodedIdentity: displayed,
    };
  }

  /**
   * Capture pixels and their displayed message together; pending decodes never relabel old pixels.
   * `encodeImageUrl()` makes a PNG of the decoded frame on its first call and keeps it for that
   * frame: callers that need only identity, size or projection never pay for the encode. Right
   * after a pause the pixels may still be on their way: it returns "" until the next frame event.
   */
  public captureSegmentationImage(): SegmentationImage | undefined {
    const metadata = this.captureSegmentationImageMetadata();
    const renderable = this.imageRenderable;
    if (!metadata || !renderable) {
      return undefined;
    }
    void this.#restoreDisplayedPixels();
    const previous = this.#segmentationCapture;
    if (previous?.image.decodedIdentity === metadata.decodedIdentity) {
      if (!nativeViewsEqual(previous.image.nativeView, metadata.nativeView)) {
        previous.image = { ...metadata, encodeImageUrl: previous.encode };
      }
      return previous.image;
    }
    this.#segmentationBlockedImage = undefined;
    const pixels = renderable.getDecodedImage();
    let encodePixels = pixels && memoizedEncode(pixels);
    const encode = () => {
      if (!encodePixels) {
        const restored =
          renderable.userData.displayedFrameState === metadata.decodedIdentity
            ? renderable.getDecodedImage()
            : undefined;
        encodePixels = restored && memoizedEncode(restored);
      }
      return encodePixels?.() ?? "";
    };
    this.#segmentationCapture = { image: { ...metadata, encodeImageUrl: encode }, encode };
    return this.#segmentationCapture.image;
  }

  #pixelsRequestedFor: object | undefined;
  /**
   * Fetches the pixels of the paused video frame on screen when playback has closed them. Asks once
   * per displayed frame; a frame event follows when they are back.
   */
  async #restoreDisplayedPixels(): Promise<void> {
    const renderable = this.imageRenderable;
    const displayed = renderable?.userData.displayedFrameState;
    const topic = this.#compressedVideoTopic;
    if (
      !renderable ||
      !displayed ||
      topic == undefined ||
      renderable.userData.topic !== topic ||
      renderable.getDecodedImage() != undefined ||
      this.#pixelsRequestedFor === displayed ||
      !this.renderer.isPlaybackStopped() ||
      !this.#isTopicManagedBySync(topic)
    ) {
      return;
    }
    this.#pixelsRequestedFor = displayed;
    try {
      const snapshot = await this.renderer.syncCoordinator?.requestFullResSnapshot(
        topic,
        displayed.receiveTime,
      );
      if (!snapshot) {
        return;
      }
      if (
        renderable !== this.imageRenderable ||
        renderable.userData.displayedFrameState !== displayed ||
        snapshot.event == undefined ||
        toNanoSec(snapshot.event.receiveTime) !== displayed.receiveTime
      ) {
        closeVideoFrameSafe(snapshot.frame);
        snapshot.onFrameClosed?.();
        return;
      }
      renderable.restoreDisplayedVideoFrame(snapshot.frame, snapshot.onFrameClosed);
      this.renderer.queueAnimationFrame();
    } catch (error) {
      log.warn(`Could not read the paused frame of ${topic}: ${String(error)}`);
    }
  }

  #getDownloadImageCallback = (): (() => Promise<void>) => {
    return async () => {
      if (!this.imageRenderable) {
        return;
      }
      await this.#restoreDisplayedPixels();
      const currentImage = this.imageRenderable.getDecodedImage();
      if (!currentImage) {
        return;
      }

      const { topic, image: imageMessage } = this.imageRenderable.userData;
      if (!imageMessage) {
        return;
      }
      const settings = this.getImageModeSettings();
      const { rotation, flipHorizontal, flipVertical } = settings;
      const stamp = "header" in imageMessage ? imageMessage.header.stamp : imageMessage.timestamp;
      try {
        const { width: imageWidth, height: imageHeight } = getDecodedImageDimensions(currentImage);
        const width = rotation === 90 || rotation === 270 ? imageHeight : imageWidth;
        const height = rotation === 90 || rotation === 270 ? imageWidth : imageHeight;

        // re-render the image onto a new canvas to download the original image
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          throw new Error("Unable to create rendering context for image download");
        }
        // Need to transform ImageData to bitmap because ctx.putImageData does not support canvas transformations
        const bitmap =
          currentImage instanceof ImageData ? await createImageBitmap(currentImage) : currentImage;

        // Draw the image in the selected orientation so it aligns with the canvas viewport
        ctx.translate(width / 2, height / 2);
        ctx.scale(flipHorizontal ? -1 : 1, flipVertical ? -1 : 1);
        ctx.rotate((rotation / 180) * Math.PI);
        ctx.translate(-imageWidth / 2, -imageHeight / 2);
        ctx.drawImage(bitmap, 0, 0);

        // read the canvas data as an image (png)
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((result) => {
            if (result) {
              resolve(result);
            } else {
              reject(new Error(`Failed to create an image from ${width}x${height} canvas`));
            }
          }, "image/png");
        });
        // name the image the same name as the topic
        // note: the / characters in the file name will be replaced with _ by the browser
        // remove any leading / so the image name doesn't start with _
        const topicName = topic.replace(/^\/+/, "");
        const fileName = `${topicName}-${stamp.sec}-${stamp.nsec}`;
        void this.renderer.analytics?.logEvent(AppEvent.IMAGE_DOWNLOAD);
        if (this.renderer.testOptions.onDownloadImage) {
          this.renderer.testOptions.onDownloadImage(blob, fileName);
        } else {
          downloadFiles([{ blob, fileName }]);
        }
      } catch (error) {
        log.error(error);
        if (this.renderer.displayTemporaryError) {
          this.renderer.displayTemporaryError((error as Error).toString());
        }
      }
    };
  };

  public override getContextMenuItems(): PanelContextMenuItem[] {
    return [
      {
        type: "item",
        label: t3D("downloadImage"),
        onclick: this.#getDownloadImageCallback(),
        disabled: this.imageRenderable?.getDisplayedImageSize() == undefined,
      },
    ];
  }
}

const createFallbackCameraInfoForImage = (options: {
  // should be over ~50 for a fallback at least, otherwise warping can occur in the center
  focalLength: number;
  frameId: string;
  width: number;
  height: number;
}): CameraInfo => {
  const { width, height, focalLength, frameId } = options;
  const cx = width / 2;
  const cy = height / 2;
  const fx = focalLength;
  const fy = focalLength;
  const cameraInfo = normalizeCameraInfo({
    header: { seq: 0, stamp: { sec: 0, nsec: 0 }, frame_id: frameId },
    height,
    width,
    distortion_model: "",
    R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    D: [],
    // prettier-ignore
    K: [
      fx, 0, cx,
      0, fy, cy,
      0, 0, 1,
    ],
    // prettier-ignore
    P: [
      fx, 0, cx, 0,
      0, fy, cy, 0,
      0, 0, 1, 0,
    ],
  });
  return cameraInfo;
};

function nativeViewsEqual(
  left: SegmentationImageMetadata["nativeView"],
  right: SegmentationImageMetadata["nativeView"],
): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** PNG data URL of one decoded frame, encoded once on first call ("" when no 2D context). */
function memoizedEncode(
  image: NonNullable<ReturnType<ImageRenderable["getDecodedImage"]>>,
): () => string {
  let url: string | undefined;
  return () => {
    if (url != undefined) {
      return url;
    }
    const { width, height } = getDecodedImageDimensions(image);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      return (url = "");
    }
    if (image instanceof ImageData) {
      context.putImageData(image, 0, 0);
    } else {
      context.drawImage(image, 0, 0);
    }
    return (url = canvas.toDataURL("image/png"));
  };
}

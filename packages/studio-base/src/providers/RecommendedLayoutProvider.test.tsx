/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { renderHook, waitFor } from "@testing-library/react";

import {
  type MessagePipelineContext,
  useMessagePipeline,
} from "@foxglove/studio-base/components/MessagePipeline";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  usePlayerSelection,
  type PlayerSelection,
} from "@foxglove/studio-base/context/PlayerSelectionContext";
import { useRecommendedLayouts } from "@foxglove/studio-base/context/RecommendedLayoutContext";
import { PlayerPresence, type Topic } from "@foxglove/studio-base/players/types";
import { useFeatureIsOnWithConfig } from "@foxglove/studio-base/providers/GrowthBookProvider";
import RecommendedLayoutProvider, {
  GrowthBookRecommendedLayoutProvider,
  RecommendedLayoutEnabledOverrideContext,
} from "@foxglove/studio-base/providers/RecommendedLayoutProvider";
import {
  hasCompressedVideoTopic,
  listRecommendedLayouts,
  loadRecommendedLayoutData,
  loadRecommendedLayoutManifest,
  matchRecommendedLayoutDeviceType,
  resolveRecommendedLayout,
  type RecommendedLayoutDescriptor,
  type RecommendedLayoutManifest,
} from "@foxglove/studio-base/services/RecommendedLayouts";

jest.mock("@foxglove/studio-base/components/MessagePipeline", () => ({
  useMessagePipeline: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/PlayerSelectionContext", () => ({
  usePlayerSelection: jest.fn(),
}));
jest.mock("@foxglove/studio-base/providers/GrowthBookProvider", () => ({
  useFeatureIsOnWithConfig: jest.fn(),
}));
jest.mock("@foxglove/studio-base/services/RecommendedLayouts", () => ({
  hasCompressedVideoTopic: jest.fn(),
  listRecommendedLayouts: jest.fn(),
  loadRecommendedLayoutData: jest.fn(),
  loadRecommendedLayoutManifest: jest.fn(),
  matchRecommendedLayoutDeviceType: jest.fn(),
  resolveRecommendedLayout: jest.fn(),
}));

function descriptor(robot: string, transport: "default" | "h264"): RecommendedLayoutDescriptor {
  return {
    id: `recommended:${robot}:${transport}` as RecommendedLayoutDescriptor["id"],
    robot,
    resolution: "_default",
    transport,
    workflow: "review",
    role: "viewer",
    name: "review / viewer",
    url: `https://honeybee-public-layouts.coscene.io/${robot}/${transport}.json`,
  };
}

function recordState(deviceType: string, name?: string): CoreDataStore["record"] {
  return {
    loading: false,
    value: {
      ...(name != undefined ? { name } : {}),
      customMetadata: {
        attributes: {
          deviceType: { kind: { case: "stringValue", value: deviceType } },
        },
      },
    },
  } as unknown as CoreDataStore["record"];
}

function makeMessagePipelineContext({
  presence = PlayerPresence.PRESENT,
  sourceId = "coscene-data-platform",
  key = "records/record-a",
  topics = [],
  hasCompressedVideoTopic: rawHasCompressedVideoTopic,
}: {
  presence?: PlayerPresence;
  sourceId?: string;
  key?: string;
  topics?: Topic[];
  hasCompressedVideoTopic?: boolean;
} = {}): MessagePipelineContext {
  return {
    playerState: {
      presence,
      urlState: { sourceId, parameters: { key } },
      activeData: { topics, hasCompressedVideoTopic: rawHasCompressedVideoTopic },
    },
  } as unknown as MessagePipelineContext;
}

describe("RecommendedLayoutProvider", () => {
  let coreData: Pick<CoreDataStore, "dataSource" | "externalInitConfig" | "record" | "showtUrlKey">;
  let pipelineContext: MessagePipelineContext;
  let playerSelection: Partial<PlayerSelection>;
  let manifest: RecommendedLayoutManifest;
  const robotALayouts = [descriptor("RobotA", "default"), descriptor("RobotA", "h264")];

  beforeEach(() => {
    jest.clearAllMocks();
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
      showtUrlKey: "records/record-a",
    };
    pipelineContext = makeMessagePipelineContext();
    playerSelection = {};
    manifest = {
      robots: {
        RobotA: { device_type_match: {}, resolution: {} },
        RobotB: { device_type_match: {}, resolution: {} },
      },
    };

    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData as CoreDataStore));
    jest.mocked(usePlayerSelection).mockImplementation(() => playerSelection as PlayerSelection);
    jest.mocked(useMessagePipeline).mockImplementation((selector) => selector(pipelineContext));
    jest.mocked(loadRecommendedLayoutManifest).mockResolvedValue(manifest);
    jest
      .mocked(matchRecommendedLayoutDeviceType)
      .mockImplementation((_manifest, deviceType) =>
        deviceType === "RobotA" || deviceType === "RobotB"
          ? { robot: deviceType, config: "_default" }
          : undefined,
      );
    jest
      .mocked(listRecommendedLayouts)
      .mockImplementation((_manifest, match) =>
        match.robot === "RobotA" ? robotALayouts : [descriptor(match.robot, "default")],
      );
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(false);
    jest.mocked(useFeatureIsOnWithConfig).mockReturnValue(false);
    jest
      .mocked(resolveRecommendedLayout)
      .mockImplementation((_manifest, match, transport) => descriptor(match.robot, transport));
  });

  it("uses the GrowthBook flag to disable and re-enable recommendations", async () => {
    let enabled = false;
    jest.mocked(useFeatureIsOnWithConfig).mockImplementation(() => enabled);

    function Wrapper({ children }: React.PropsWithChildren): React.JSX.Element {
      return <GrowthBookRecommendedLayoutProvider>{children}</GrowthBookRecommendedLayoutProvider>;
    }

    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: Wrapper,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();
    expect(useFeatureIsOnWithConfig).toHaveBeenCalledWith("honeybee_recommended_layouts", {
      fallback: false,
    });

    enabled = true;
    rerender();
    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", robot: "RobotA" });
    });

    enabled = false;
    rerender();
    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
  });

  it("preserves the explicit enabled override", async () => {
    function Wrapper({ children }: React.PropsWithChildren): React.JSX.Element {
      return (
        <GrowthBookRecommendedLayoutProvider enabled>
          {children}
        </GrowthBookRecommendedLayoutProvider>
      );
    }

    const { result } = renderHook(() => useRecommendedLayouts(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", robot: "RobotA" });
    });
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
  });

  it("preserves the explicit disabled override", async () => {
    jest.mocked(useFeatureIsOnWithConfig).mockReturnValue(true);

    function Wrapper({ children }: React.PropsWithChildren): React.JSX.Element {
      return (
        <GrowthBookRecommendedLayoutProvider enabled={false}>
          {children}
        </GrowthBookRecommendedLayoutProvider>
      );
    }

    const { result } = renderHook(() => useRecommendedLayouts(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();
  });

  it("honors the SharedProviders override context when enabled prop is omitted", async () => {
    jest.mocked(useFeatureIsOnWithConfig).mockReturnValue(false);

    function Wrapper({ children }: React.PropsWithChildren): React.JSX.Element {
      return (
        <RecommendedLayoutEnabledOverrideContext.Provider value={true}>
          <GrowthBookRecommendedLayoutProvider>{children}</GrowthBookRecommendedLayoutProvider>
        </RecommendedLayoutEnabledOverrideContext.Provider>
      );
    }

    const { result } = renderHook(() => useRecommendedLayouts(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", robot: "RobotA" });
    });
  });

  it("waits for the Record and showtUrlKey before loading recommendations", async () => {
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: { loading: true },
    };
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    expect(result.current.status).toBe("loading");
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();

    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
      showtUrlKey: "records/record-a",
    };
    rerender();

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
  });

  it("stays loading until active player topics are ready instead of prematurely guessing default", async () => {
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.INITIALIZING,
      topics: [],
    });
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
    });
    // Must stay loading while player is initializing so it does not misclassify h264 as default.
    expect(result.current.status).toBe("loading");
    expect(resolveRecommendedLayout).not.toHaveBeenCalled();

    const h264Topics: Topic[] = [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }];
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(true);
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      topics: h264Topics,
    });
    rerender();

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        layouts: robotALayouts,
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });
    expect(hasCompressedVideoTopic).toHaveBeenCalledWith(h264Topics);
    expect(resolveRecommendedLayout).toHaveBeenCalledWith(
      manifest,
      { robot: "RobotA", config: "_default" },
      "h264",
    );
  });

  it("keeps recommendations ready without flashing loading during PRESENT <-> BUFFERING transitions", async () => {
    const h264Topics: Topic[] = [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }];
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(true);
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      topics: h264Topics,
    });
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });

    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.BUFFERING,
      topics: h264Topics,
    });
    rerender();

    expect(result.current).toMatchObject({
      status: "ready",
      automaticLayout: descriptor("RobotA", "h264"),
    });
  });

  it("waits for the Record playback source to finish initializing", async () => {
    coreData = {
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
      showtUrlKey: "records/record-a",
    };
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    expect(result.current.status).toBe("loading");
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();

    coreData = {
      ...coreData,
      dataSource: { id: "coscene-data-platform", type: "connection" },
    };
    rerender();

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
  });

  it("finishes without recommendations for a cached Record context without playback", async () => {
    coreData = {
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
    };
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();
  });

  it("unblocks layout startup when loading a cached Record fails", async () => {
    coreData = {
      externalInitConfig: { recordId: "record-a" },
      record: { loading: true },
    };
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    expect(result.current.status).toBe("loading");

    coreData = {
      ...coreData,
      record: { loading: false, error: new Error("Record unavailable") },
    };
    rerender();

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();
  });

  it("disables recommendations without a Record playback context", async () => {
    coreData = { record: { loading: true } };
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(result.current.layouts).toEqual([]);
    expect(loadRecommendedLayoutManifest).not.toHaveBeenCalled();
  });

  it("uses the exact deviceType and player topics transport", async () => {
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(true);
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(matchRecommendedLayoutDeviceType).toHaveBeenCalledWith(manifest, "RobotA");
    expect(listRecommendedLayouts).toHaveBeenCalledWith(manifest, {
      robot: "RobotA",
      config: "_default",
    });
    expect(hasCompressedVideoTopic).toHaveBeenCalledWith([]);
    expect(resolveRecommendedLayout).toHaveBeenCalledWith(
      manifest,
      { robot: "RobotA", config: "_default" },
      "h264",
    );
    expect(result.current).toMatchObject({
      status: "ready",
      robot: "RobotA",
      layouts: robotALayouts,
      automaticLayout: descriptor("RobotA", "h264"),
    });
  });

  it("uses raw activeData.hasCompressedVideoTopic even when broken video channels were filtered from topics", async () => {
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(false);
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      topics: [],
      hasCompressedVideoTopic: true,
    });
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        layouts: robotALayouts,
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });
    expect(resolveRecommendedLayout).toHaveBeenCalledWith(
      manifest,
      { robot: "RobotA", config: "_default" },
      "h264",
    );
  });

  it("hides recommendations without an exact robot match even while player is still initializing", async () => {
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: recordState("robota"),
      showtUrlKey: "records/record-a",
    };
    pipelineContext = makeMessagePipelineContext({ presence: PlayerPresence.INITIALIZING });
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(result.current.layouts).toEqual([]);
    expect(matchRecommendedLayoutDeviceType).toHaveBeenCalledWith(manifest, "robota");
    expect(listRecommendedLayouts).not.toHaveBeenCalled();
  });

  it("passes a display-name deviceType into the matcher", async () => {
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: recordState("星尘-S1"),
      showtUrlKey: "records/record-a",
    };
    jest.mocked(matchRecommendedLayoutDeviceType).mockReturnValue({
      robot: "astribot-s1",
      config: "_default",
    });
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(matchRecommendedLayoutDeviceType).toHaveBeenCalledWith(manifest, "星尘-S1");
    expect(listRecommendedLayouts).toHaveBeenCalledWith(manifest, {
      robot: "astribot-s1",
      config: "_default",
    });
    expect(resolveRecommendedLayout).toHaveBeenCalledWith(
      manifest,
      { robot: "astribot-s1", config: "_default" },
      "default",
    );
    expect(result.current).toMatchObject({ status: "ready", robot: "astribot-s1" });
  });

  it("automatically selects the same-config default layout for a video record without H.264 layouts", async () => {
    const service = jest.requireActual<
      typeof import("@foxglove/studio-base/services/RecommendedLayouts")
    >("@foxglove/studio-base/services/RecommendedLayouts");
    manifest = service.parseRecommendedLayoutManifest({
      robots: {
        test: {
          device_type_match: { RobotA: "gripper" },
          resolution: {
            _default: { h264: { first: { viewer: "layouts/other-config.json" } } },
            gripper: { default: { first: { viewer: "layouts/gripper.json" } } },
          },
        },
      },
    });
    jest.mocked(loadRecommendedLayoutManifest).mockResolvedValue(manifest);
    jest
      .mocked(matchRecommendedLayoutDeviceType)
      .mockImplementation(service.matchRecommendedLayoutDeviceType);
    jest.mocked(listRecommendedLayouts).mockImplementation(service.listRecommendedLayouts);
    jest.mocked(resolveRecommendedLayout).mockImplementation(service.resolveRecommendedLayout);
    jest.mocked(hasCompressedVideoTopic).mockImplementation(service.hasCompressedVideoTopic);
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      topics: [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }],
    });

    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });
    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(resolveRecommendedLayout).toHaveBeenCalledWith(
      manifest,
      { robot: "test", config: "gripper" },
      "h264",
    );
    const state = result.current;
    if (state.status !== "ready") {
      throw new Error("Expected recommended layouts to be ready");
    }
    expect(state.automaticLayout).toMatchObject({
      transport: "default",
      resolution: "gripper",
      url: "https://honeybee-public-layouts.coscene.io/layouts/gripper.json",
    });
    expect(state.layouts).toHaveLength(1);
    expect(state.automaticLayout).toBe(state.layouts[0]);
  });

  it("retries manifest loading once, then hides the entire recommendation capability", async () => {
    jest.mocked(loadRecommendedLayoutManifest).mockRejectedValue(new Error("manifest unavailable"));
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(2);
    expect(result.current.layouts).toEqual([]);
  });

  it("unblocks with error status when the active player enters PlayerPresence.ERROR", async () => {
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.ERROR,
      topics: [],
    });
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(result.current.layouts).toEqual([]);
  });

  it("unblocks with error status when factory initialization fails before installing a player", async () => {
    // Simulate PlayerManager.commitFailedSource(): dataSource cleared, selectedSource committed,
    // sourceError populated, and MessagePipeline has PlayerPresence.NOT_PRESENT with no urlState.
    coreData = {
      dataSource: undefined,
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
      showtUrlKey: "records/record-a",
    };
    playerSelection = {
      selectedSource: {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "coScene",
        initialize: jest.fn(),
      },
      sourceError: new Error("syncMedia failed"),
    };
    pipelineContext = {
      playerState: {
        presence: PlayerPresence.NOT_PRESENT,
        urlState: undefined,
        activeData: undefined,
      },
    } as unknown as MessagePipelineContext;

    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "error",
        layouts: [],
        error: expect.objectContaining({ message: "syncMedia failed" }),
      });
    });

    // When the user retries and factory initialization succeeds, recommendations recover.
    coreData = {
      ...coreData,
      dataSource: { id: "coscene-data-platform", type: "connection" },
    };
    playerSelection = {
      selectedSource: playerSelection.selectedSource,
      sourceError: undefined,
    };
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "records/record-a",
      topics: [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }],
    });
    jest.mocked(hasCompressedVideoTopic).mockReturnValue(true);
    rerender();

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });
  });

  it("hides stale recommendations after leaving Record playback", async () => {
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", robot: "RobotA" });
    });

    coreData = {
      ...coreData,
      dataSource: { id: "foxglove-file", type: "file" },
    };
    rerender();

    await waitFor(() => {
      expect(result.current).toEqual({
        status: "ready",
        layouts: [],
        loadLayout: expect.any(Function),
      });
    });
  });

  it("hides stale recommendations after clearing Record playback", async () => {
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", robot: "RobotA" });
    });

    coreData = { ...coreData, dataSource: undefined };
    rerender();

    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    });
  });

  it("does not apply stale topics from the previous record while switching records", async () => {
    jest
      .mocked(hasCompressedVideoTopic)
      .mockImplementation((topics) =>
        topics.some((topic) => topic.schemaName === "foxglove.CompressedVideo"),
      );
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "records/record-a",
      topics: [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }],
    });
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });

    // Switch to Record B while playerState still reflects Record A.
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-b" },
      record: recordState("RobotB"),
      showtUrlKey: "records/record-b",
    };
    rerender();

    expect(result.current.status).toBe("loading");

    // Once Player B emits its own topics (without H.264), resolve default for Record B.
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "records/record-b",
      topics: [{ name: "/imu", schemaName: "sensor_msgs/Imu" }],
    });
    rerender();

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotB",
        automaticLayout: descriptor("RobotB", "default"),
      });
    });
  });

  it("delegates layout loading to the validated layout service", async () => {
    const layoutData = { configById: {}, globalVariables: {}, userNodes: {} };
    jest.mocked(loadRecommendedLayoutData).mockResolvedValue(layoutData);
    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    await expect(result.current.loadLayout(robotALayouts[0]!)).resolves.toBe(layoutData);
    expect(loadRecommendedLayoutData).toHaveBeenCalledWith(robotALayouts[0]);
  });

  it("synchronously transitions to loading without a 1-render stale ready state when record context commits and deviceType arrives", async () => {
    let resolveManifest: ((value: RecommendedLayoutManifest) => void) | undefined;
    jest.mocked(loadRecommendedLayoutManifest).mockImplementation(
      async () =>
        await new Promise<RecommendedLayoutManifest>((resolve) => {
          resolveManifest = resolve;
        }),
    );

    // Initial mount before record context exists settles as ready with no layouts.
    coreData = {
      dataSource: undefined,
      externalInitConfig: undefined,
      record: { loading: true, value: undefined },
      showtUrlKey: undefined,
    };
    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });
    expect(result.current).toMatchObject({ status: "ready", layouts: [] });

    // Atomic commit introduces coscene-data-platform playback with recordId while record is still loading.
    // Must immediately return "loading" synchronously on this exact render (no 1-render stale "ready").
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: { loading: true, value: undefined },
      showtUrlKey: undefined,
    };
    rerender();
    expect(result.current.status).toBe("loading");

    // Once record finishes loading with deviceType: "RobotA" and showtUrlKey is set,
    // must still synchronously report "loading" while manifest resolution for RobotA is in flight.
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: recordState("RobotA"),
      showtUrlKey: "records/record-a",
    };
    rerender();
    expect(result.current.status).toBe("loading");

    resolveManifest?.(manifest);
    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        automaticLayout: descriptor("RobotA", "default"),
      });
    });

    // Switching deviceType from RobotA to RobotB must also synchronously enter "loading"
    // without leaking RobotA's previous ready state for a single render.
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-b" },
      record: recordState("RobotB"),
      showtUrlKey: "records/record-b",
    };
    rerender();
    expect(result.current.status).toBe("loading");
  });

  it("stays loading through every separate commit when switching from record A to record B without leaking A recommendations", async () => {
    jest
      .mocked(hasCompressedVideoTopic)
      .mockImplementation((topics) =>
        topics.some((topic) => topic.schemaName === "foxglove.CompressedVideo"),
      );

    const recordAName = "warehouses/wh-a/projects/proj-a/records/record-a";
    const recordBName = "warehouses/wh-b/projects/proj-b/records/record-b";
    const recordA = recordState("RobotA", recordAName);
    const recordB = recordState("RobotB", recordBName);

    playerSelection = {
      selectedSource: {
        id: "coscene-data-platform",
        type: "connection",
        displayName: "coScene",
        initialize: jest.fn(),
      },
    };
    coreData = {
      dataSource: {
        id: "coscene-data-platform",
        type: "connection",
        sessionId: "session-a",
        params: { key: "key-a" },
      },
      externalInitConfig: { warehouseId: "wh-a", projectId: "proj-a", recordId: "record-a" },
      record: recordA,
      showtUrlKey: "key-a",
    };
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "key-a",
      topics: [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }],
    });

    const { result, rerender } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotA",
        automaticLayout: descriptor("RobotA", "h264"),
      });
    });

    // Commit 1: PlayerManager publishes new dataSource for record B (params.key = "key-b")
    // while externalInitConfig, showtUrlKey, record, and playerState still hold record A.
    coreData = {
      ...coreData,
      dataSource: {
        id: "coscene-data-platform",
        type: "connection",
        sessionId: "session-b",
        params: { key: "key-b" },
      },
    };
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });
    expect(result.current).not.toHaveProperty("automaticLayout");
    expect(result.current).not.toHaveProperty("robot");

    // Commit 2: CoreDataSyncAdapter publishes record B externalInitConfig before showtUrlKey
    // updates and before syncRecord marks record.loading = true.
    coreData = {
      ...coreData,
      externalInitConfig: { warehouseId: "wh-b", projectId: "proj-b", recordId: "record-b" },
    };
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });
    expect(result.current).not.toHaveProperty("automaticLayout");

    // Commit 3: useSetShowtUrlKey publishes showtUrlKey = "key-b" while record.value is still
    // record A (loading: false) prior to syncRecord's effect running.
    coreData = {
      ...coreData,
      showtUrlKey: "key-b",
    };
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });
    expect(result.current).not.toHaveProperty("automaticLayout");

    // Even if Player B already emitted topics for "key-b" before GetRecord(recordB) returns,
    // mismatched record.value.name (still record A) must keep status loading.
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "key-b",
      topics: [{ name: "/imu", schemaName: "sensor_msgs/Imu" }],
    });
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });
    expect(result.current).not.toHaveProperty("automaticLayout");

    // Commit 4: syncRecord marks record.loading = true (still holding previous record A value).
    coreData = {
      ...coreData,
      record: { loading: true, value: recordA.value },
    };
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });

    // Commit 5: GetRecord(recordB) resolves with record B's resource name, while playerState is
    // still emitting record A's key ("key-a").
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "key-a",
      topics: [{ name: "/camera/video", schemaName: "foxglove.CompressedVideo" }],
    });
    coreData = {
      ...coreData,
      record: recordB,
    };
    rerender();
    expect(result.current).toMatchObject({ status: "loading", layouts: [] });

    // Commit 6: Player B emits its own topics with matching key "key-b" -> ready for RobotB!
    pipelineContext = makeMessagePipelineContext({
      presence: PlayerPresence.PRESENT,
      key: "key-b",
      topics: [{ name: "/imu", schemaName: "sensor_msgs/Imu" }],
    });
    rerender();
    await waitFor(() => {
      expect(result.current).toMatchObject({
        status: "ready",
        robot: "RobotB",
        automaticLayout: descriptor("RobotB", "default"),
      });
    });
  });

  it("warms the static manifest fetch before the Record / deviceType finishes loading", () => {
    coreData = {
      dataSource: { id: "coscene-data-platform", type: "connection" },
      externalInitConfig: { recordId: "record-a" },
      record: { loading: true },
      showtUrlKey: "records/record-a",
    };

    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    expect(result.current.status).toBe("loading");
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
  });

  it("warms the static manifest fetch before externalInitConfig.recordId arrives when a record playback key is already selected", () => {
    coreData = {
      dataSource: {
        id: "coscene-data-platform",
        type: "connection",
        params: { key: "records/record-a" },
      },
      record: { loading: true },
    };

    const { result } = renderHook(() => useRecommendedLayouts(), {
      wrapper: RecommendedLayoutProvider,
    });

    expect(result.current).toMatchObject({ status: "ready", layouts: [] });
    expect(loadRecommendedLayoutManifest).toHaveBeenCalledTimes(1);
  });
});

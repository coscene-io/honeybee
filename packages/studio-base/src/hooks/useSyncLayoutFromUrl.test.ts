/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, renderHook, waitFor } from "@testing-library/react";

import { useLayoutManager } from "@foxglove/studio-base/context/CoSceneLayoutManagerContext";
import { useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import type { CoreDataStore, DataSource } from "@foxglove/studio-base/context/CoreDataContext";
import {
  useCurrentLayoutActions,
  useCurrentLayoutSelector,
} from "@foxglove/studio-base/context/CurrentLayoutContext";
import type {
  CurrentLayoutActions,
  LayoutID,
  LayoutState,
} from "@foxglove/studio-base/context/CurrentLayoutContext";
import { useRecommendedLayouts } from "@foxglove/studio-base/context/RecommendedLayoutContext";
import { useWorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import type { WorkspaceActions } from "@foxglove/studio-base/context/Workspace/useWorkspaceActions";
import { useSyncLayoutFromUrl } from "@foxglove/studio-base/hooks/useSyncLayoutFromUrl";
import {
  createDefaultRemoteMp4Layout,
  defaultRemoteMp4Layout,
  REMOTE_MP4_DEFAULT_LAYOUT_ID,
  REMOTE_MP4_DEFAULT_LAYOUT_NAME,
} from "@foxglove/studio-base/providers/CurrentLayoutProvider/defaultRemoteMp4Layout";
import type { ILayoutManager } from "@foxglove/studio-base/services/CoSceneILayoutManager";
import type { Layout } from "@foxglove/studio-base/services/CoSceneILayoutStorage";
import type { RecommendedLayoutDescriptor } from "@foxglove/studio-base/services/RecommendedLayouts";
import type { AppURLState } from "@foxglove/studio-base/util/appURLState";

const mockEnqueueSnackbar = jest.fn();
jest.mock("notistack", () => ({
  useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
}));

jest.mock("@foxglove/studio-base/context/CoSceneLayoutManagerContext", () => ({
  useLayoutManager: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CurrentLayoutContext", () => ({
  useCurrentLayoutActions: jest.fn(),
  useCurrentLayoutSelector: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/RecommendedLayoutContext", () => ({
  useRecommendedLayouts: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/Workspace/useWorkspaceActions", () => ({
  useWorkspaceActions: jest.fn(),
}));

function layout(id: string, permission: Layout["permission"] = "PERSONAL_WRITE"): Layout {
  return {
    id: id as LayoutID,
    parent: permission === "PERSONAL_WRITE" ? "users/u" : "warehouses/w/projects/p",
    folder: "",
    name: id,
    permission,
    baseline: {
      data: { layout: "Panel!1", configById: {}, globalVariables: {}, userNodes: {} },
      savedAt: undefined,
      modifier: undefined,
      modifierNickname: undefined,
    },
    working: undefined,
    syncInfo: undefined,
  };
}

function recommendedLayout(transport: "default" | "h264"): RecommendedLayoutDescriptor {
  return {
    id: `recommended:RobotA:${transport}` as LayoutID,
    robot: "RobotA",
    resolution: "_default",
    transport,
    workflow: "review",
    role: "viewer",
    name: "review / viewer",
    url: `https://honeybee-public-layouts.coscene.io/RobotA/${transport}.json`,
  };
}

function makeCurrentLayoutActions(setSelectedLayoutId: jest.Mock): CurrentLayoutActions {
  return {
    getCurrentLayoutState: jest.fn(() => ({ selectedLayout: undefined })),
    setSelectedLayoutId,
    setCurrentLayout: jest.fn(),
    saveRecommendedLayout: jest.fn(),
    withRecommendedLayoutCopyLock: jest.fn(async (operation) => await operation()),
    updateSharedPanelState: jest.fn(),
    savePanelConfigs: jest.fn(),
    updatePanelConfigs: jest.fn(),
    createTabPanel: jest.fn(),
    changePanelLayout: jest.fn(),
    overwriteGlobalVariables: jest.fn(),
    setGlobalVariables: jest.fn(),
    setUserScripts: jest.fn(),
    closePanel: jest.fn(),
    splitPanel: jest.fn(),
    swapPanel: jest.fn(),
    moveTab: jest.fn(),
    addPanel: jest.fn(),
    dropPanel: jest.fn(),
    startDrag: jest.fn(),
    endDrag: jest.fn(),
  };
}

function makeWorkspaceActions(openLayoutDrawer: jest.Mock): WorkspaceActions {
  return {
    dialogActions: {
      dataSource: {
        close: jest.fn(),
        open: jest.fn(),
      },
      openFile: {
        open: jest.fn(async () => {}),
      },
      preferences: {
        close: jest.fn(),
        open: jest.fn(),
      },
      keyboardShortcuts: {
        close: jest.fn(),
        open: jest.fn(),
      },
    },
    featureTourActions: {
      startTour: jest.fn(),
      finishTour: jest.fn(),
    },
    openPanelSettings: jest.fn(),
    resetPanels: jest.fn(),
    layoutDrawer: {
      close: jest.fn(),
      open: openLayoutDrawer,
    },
    playbackControlActions: {
      setRepeat: jest.fn(),
      setMomentTimeline: jest.fn(),
      setRollingEditEnabled: jest.fn(),
      setSpeed: jest.fn(),
      setTimelineHeight: jest.fn(),
      setMomentSubtitleEnabled: jest.fn(),
      setMomentSubtitleFontSize: jest.fn(),
      setMomentSubtitlePosition: jest.fn(),
    },
    sidebarActions: {
      left: {
        selectItem: jest.fn(),
        setOpen: jest.fn(),
        setSize: jest.fn(),
      },
      right: {
        updateUserScriptEditor: jest.fn(),
        selectItem: jest.fn(),
        setOpen: jest.fn(),
        setSize: jest.fn(),
      },
    },
  };
}

describe("useSyncLayoutFromUrl", () => {
  let selectedLayoutId: LayoutID | undefined;
  let isReadyForSyncLayout: boolean;
  let dataSource: DataSource | undefined;
  let setSelectedLayoutId: jest.Mock;
  let openLayoutDrawer: jest.Mock;
  let layoutManager: Pick<ILayoutManager, "getLayout" | "getLayouts" | "getHistory">;
  let currentLayoutActions: CurrentLayoutActions;
  let recommendedLayoutState: ReturnType<typeof useRecommendedLayouts>;

  beforeEach(() => {
    mockEnqueueSnackbar.mockClear();
    selectedLayoutId = undefined;
    isReadyForSyncLayout = true;
    dataSource = undefined;
    setSelectedLayoutId = jest.fn();
    openLayoutDrawer = jest.fn();
    layoutManager = {
      getLayout: jest.fn(),
      getLayouts: jest.fn(),
      getHistory: jest.fn(),
    };
    currentLayoutActions = makeCurrentLayoutActions(setSelectedLayoutId);
    recommendedLayoutState = {
      status: "ready",
      layouts: [],
      loadLayout: jest.fn(),
    };

    jest.mocked(useLayoutManager).mockReturnValue(layoutManager as ILayoutManager);
    jest
      .mocked(useCoreData)
      .mockImplementation((selector) =>
        selector({ isReadyForSyncLayout, dataSource } as CoreDataStore),
      );
    jest.mocked(useCurrentLayoutSelector).mockImplementation((selector) =>
      selector({
        selectedLayout: selectedLayoutId ? { id: selectedLayoutId } : undefined,
      } as LayoutState),
    );
    jest.mocked(useCurrentLayoutActions).mockReturnValue(currentLayoutActions);
    jest.mocked(useRecommendedLayouts).mockImplementation(() => recommendedLayoutState);
    jest.mocked(useWorkspaceActions).mockReturnValue(makeWorkspaceActions(openLayoutDrawer));
  });

  it("restores history when the URL layout is missing", async () => {
    const urlLayoutId = "users/u/layouts/missing-url" as LayoutID;
    const historyLayout = layout("users/u/layouts/history");
    jest.mocked(layoutManager.getLayout).mockResolvedValue(undefined);
    jest.mocked(layoutManager.getHistory).mockResolvedValue(historyLayout);

    renderHook(() => {
      useSyncLayoutFromUrl({
        layoutId: urlLayoutId,
      });
    });

    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(historyLayout.id);
    });
    expect(openLayoutDrawer).not.toHaveBeenCalled();
  });

  it("retries a failed explicit layout before considering history", async () => {
    const linked = layout("users/u/layouts/linked");
    jest
      .mocked(layoutManager.getLayout)
      .mockRejectedValueOnce(new Error("blocked"))
      .mockResolvedValueOnce(linked);
    renderHook(() => {
      useSyncLayoutFromUrl({ layoutId: linked.id });
    });
    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(linked.id);
    });
    expect(layoutManager.getLayout).toHaveBeenCalledTimes(2);
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(openLayoutDrawer).not.toHaveBeenCalled();
  });

  it("offers manual selection instead of silently replacing an unreadable URL layout", async () => {
    jest.mocked(layoutManager.getLayout).mockRejectedValue(new Error("blocked"));
    renderHook(() => {
      useSyncLayoutFromUrl({ layoutId: "users/u/layouts/linked" as LayoutID });
    });
    await waitFor(() => {
      expect(openLayoutDrawer).toHaveBeenCalledTimes(1);
    });
    expect(layoutManager.getLayout).toHaveBeenCalledTimes(2);
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(expect.any(String), { variant: "error" });
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("continues to the automatic recommendation when history is unavailable", async () => {
    const descriptor = recommendedLayout("default");
    recommendedLayoutState = {
      status: "ready",
      layouts: [descriptor],
      automaticLayout: descriptor,
      loadLayout: jest.fn().mockResolvedValue(layout("example").baseline.data),
    };
    jest.mocked(layoutManager.getHistory).mockRejectedValue(new Error("blocked"));
    renderHook(() => {
      useSyncLayoutFromUrl(undefined);
    });
    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith(
        expect.objectContaining({ id: descriptor.id }),
      );
    });
    expect(openLayoutDrawer).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
  });

  it("does not retry a failed URL lookup after unmount", async () => {
    let fail!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => {
      fail = reject;
    });
    jest.mocked(layoutManager.getLayout).mockReturnValue(pending);
    const { unmount } = renderHook(() => {
      useSyncLayoutFromUrl({ layoutId: "users/u/layouts/linked" as LayoutID });
    });
    unmount();
    await act(async () => {
      fail(new Error("blocked"));
    });
    expect(layoutManager.getLayout).toHaveBeenCalledTimes(1);
    expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    expect(openLayoutDrawer).not.toHaveBeenCalled();
  });

  it("selects a valid ordinary URL layout without reading history or recommendations", async () => {
    const urlLayout = layout("users/u/layouts/url");
    jest.mocked(layoutManager.getLayout).mockResolvedValue(urlLayout);

    renderHook(() => {
      useSyncLayoutFromUrl({ layoutId: urlLayout.id });
    });

    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(urlLayout.id);
    });
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(recommendedLayoutState.loadLayout).not.toHaveBeenCalled();
  });

  it("selects a valid recommended URL layout before history", async () => {
    const descriptor = recommendedLayout("default");
    const data = { layout: "Panel!1", configById: {}, globalVariables: {}, userNodes: {} };
    recommendedLayoutState = {
      status: "ready",
      layouts: [descriptor],
      automaticLayout: recommendedLayout("h264"),
      loadLayout: jest.fn().mockResolvedValue(data),
    };

    renderHook(() => {
      useSyncLayoutFromUrl({ layoutId: descriptor.id });
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: descriptor.id,
        name: descriptor.name,
        data,
        source: "recommended",
        recommendedLayout: descriptor,
      });
    });
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
  });

  it("restores history before loading the automatic recommendation", async () => {
    const historyLayout = layout("users/u/layouts/history");
    recommendedLayoutState = {
      status: "ready",
      layouts: [recommendedLayout("default")],
      automaticLayout: recommendedLayout("default"),
      loadLayout: jest.fn(),
    };
    jest.mocked(layoutManager.getHistory).mockResolvedValue(historyLayout);

    renderHook(() => {
      useSyncLayoutFromUrl(undefined);
    });

    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(historyLayout.id);
    });
    expect(recommendedLayoutState.loadLayout).not.toHaveBeenCalled();
  });

  it.each(["default", "h264"] as const)(
    "loads the %s automatic recommendation after URL and history are missing",
    async (transport) => {
      const descriptor = recommendedLayout(transport);
      const data = { layout: "Panel!1", configById: {}, globalVariables: {}, userNodes: {} };
      recommendedLayoutState = {
        status: "ready",
        layouts: [descriptor],
        automaticLayout: descriptor,
        loadLayout: jest.fn().mockResolvedValue(data),
      };
      jest.mocked(layoutManager.getHistory).mockResolvedValue(undefined);

      renderHook(() => {
        useSyncLayoutFromUrl(undefined);
      });

      await waitFor(() => {
        expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
          id: descriptor.id,
          name: descriptor.name,
          data,
          source: "recommended",
          recommendedLayout: descriptor,
        });
      });
      expect(openLayoutDrawer).not.toHaveBeenCalled();
    },
  );

  it.each(["resolve", "reject"] as const)(
    "ignores a recommended layout %s after workspace unmount",
    async (outcome) => {
      const descriptor = recommendedLayout("default");
      const data = { layout: "Panel!1", configById: {}, globalVariables: {}, userNodes: {} };
      let finish: () => void = () => {
        throw new Error("layout was not requested");
      };
      const loadLayout = jest.fn(
        async () =>
          await new Promise<typeof data>((resolve, reject) => {
            finish = () => {
              if (outcome === "resolve") {
                resolve(data);
              } else {
                reject(new Error("layout unavailable"));
              }
            };
          }),
      );
      recommendedLayoutState = {
        status: "ready",
        layouts: [descriptor],
        automaticLayout: descriptor,
        loadLayout,
      };
      jest.mocked(layoutManager.getHistory).mockResolvedValue(undefined);

      const { unmount } = renderHook(() => {
        useSyncLayoutFromUrl(undefined);
      });
      await waitFor(() => {
        expect(loadLayout).toHaveBeenCalledWith(descriptor);
      });
      unmount();
      await act(async () => {
        finish();
      });

      expect(currentLayoutActions.setCurrentLayout).not.toHaveBeenCalled();
      expect(openLayoutDrawer).not.toHaveBeenCalled();
      expect(mockEnqueueSnackbar).not.toHaveBeenCalled();
    },
  );

  it("opens the drawer and reports an automatic recommendation load failure", async () => {
    const descriptor = recommendedLayout("default");
    recommendedLayoutState = {
      status: "ready",
      layouts: [descriptor],
      automaticLayout: descriptor,
      loadLayout: jest.fn().mockRejectedValue(new Error("layout unavailable")),
    };
    jest.mocked(layoutManager.getHistory).mockResolvedValue(undefined);

    renderHook(() => {
      useSyncLayoutFromUrl(undefined);
    });

    await waitFor(() => {
      expect(openLayoutDrawer).toHaveBeenCalledTimes(1);
    });
    expect(currentLayoutActions.setCurrentLayout).not.toHaveBeenCalled();
    expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
      expect.stringContaining("layout unavailable"),
      { variant: "error" },
    );
  });

  it("always applies the built-in MP4 layout for remote-mp4", async () => {
    const historyLayout = layout("users/u/layouts/history");
    const urlLayout = layout("users/u/layouts/url");
    jest.mocked(layoutManager.getHistory).mockResolvedValue(historyLayout);
    jest.mocked(layoutManager.getLayout).mockResolvedValue(urlLayout);

    renderHook(() => {
      useSyncLayoutFromUrl({
        ds: "remote-mp4",
        layoutId: urlLayout.id,
      });
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: defaultRemoteMp4Layout,
        transient: true,
      });
    });
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(layoutManager.getLayout).not.toHaveBeenCalled();
    expect(setSelectedLayoutId).not.toHaveBeenCalled();
    expect(openLayoutDrawer).not.toHaveBeenCalled();
  });

  it("subscribes the MP4 Image panel to ds.topic", async () => {
    renderHook(() => {
      useSyncLayoutFromUrl({
        ds: "remote-mp4",
        dsParams: { topic: "/vehicle/front" },
      });
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout("/vehicle/front"),
        transient: true,
      });
    });
  });

  it("applies the built-in MP4 layout when remote-mp4 is selected in-app", async () => {
    const historyLayout = layout("users/u/layouts/history");
    jest.mocked(layoutManager.getHistory).mockResolvedValue(historyLayout);
    dataSource = {
      id: "remote-mp4",
      type: "connection",
      params: { topic: "/cam/custom" },
    };

    renderHook(() => {
      useSyncLayoutFromUrl(undefined);
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout("/cam/custom"),
        transient: true,
      });
    });
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(setSelectedLayoutId).not.toHaveBeenCalled();
  });

  it("replaces a previously restored layout when remote-mp4 is selected later", async () => {
    const historyLayout = layout("users/u/layouts/history");
    jest.mocked(layoutManager.getHistory).mockResolvedValue(historyLayout);

    const { rerender } = renderHook(
      ({ urlState }: { urlState: AppURLState | undefined }) => {
        useSyncLayoutFromUrl(urlState);
      },
      { initialProps: { urlState: undefined as AppURLState | undefined } },
    );

    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(historyLayout.id);
    });

    selectedLayoutId = historyLayout.id;
    dataSource = {
      id: "remote-mp4",
      type: "connection",
      params: { topic: "/cam/custom" },
    };

    rerender({ urlState: undefined });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout("/cam/custom"),
        transient: true,
      });
    });
  });

  it("uses the live source default topic instead of the launch ds.topic", async () => {
    const urlState: AppURLState = { ds: "remote-mp4", dsParams: { topic: "/vehicle/front" } };

    const { rerender } = renderHook(
      ({ state }: { state: AppURLState | undefined }) => {
        useSyncLayoutFromUrl(state);
      },
      { initialProps: { state: urlState } },
    );

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout("/vehicle/front"),
        transient: true,
      });
    });

    // The user picks a URL-only remote-mp4 recent: the live source has no topic
    // and publishes on the default, so the layout must follow it.
    jest.mocked(currentLayoutActions.setCurrentLayout).mockClear();
    selectedLayoutId = REMOTE_MP4_DEFAULT_LAYOUT_ID;
    dataSource = { id: "remote-mp4", type: "connection" };

    rerender({ state: urlState });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: createDefaultRemoteMp4Layout(),
        transient: true,
      });
    });
  });

  it("does not keep the MP4 layout after switching away from a remote-mp4 deep link", async () => {
    dataSource = { id: "remote-mp4", type: "connection" };

    const { rerender } = renderHook(
      ({ urlState }: { urlState: AppURLState | undefined }) => {
        useSyncLayoutFromUrl(urlState);
      },
      { initialProps: { urlState: { ds: "remote-mp4" } } },
    );

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith(
        expect.objectContaining({ id: REMOTE_MP4_DEFAULT_LAYOUT_ID }),
      );
    });

    jest.mocked(currentLayoutActions.setCurrentLayout).mockClear();
    selectedLayoutId = "users/u/layouts/personal" as LayoutID;
    dataSource = { id: "coscene-data-platform", type: "connection" };

    await act(async () => {
      rerender({ urlState: { ds: "remote-mp4" } });
    });

    expect(currentLayoutActions.setCurrentLayout).not.toHaveBeenCalled();
  });

  it("does not re-apply the MP4 layout after the remote-mp4 source is cleared", async () => {
    dataSource = { id: "remote-mp4", type: "connection" };

    const { rerender } = renderHook(
      ({ urlState }: { urlState: AppURLState | undefined }) => {
        useSyncLayoutFromUrl(urlState);
      },
      { initialProps: { urlState: { ds: "remote-mp4" } } },
    );

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith(
        expect.objectContaining({ id: REMOTE_MP4_DEFAULT_LAYOUT_ID }),
      );
    });

    jest.mocked(currentLayoutActions.setCurrentLayout).mockClear();
    selectedLayoutId = "users/u/layouts/personal" as LayoutID;
    dataSource = undefined;

    await act(async () => {
      rerender({ urlState: { ds: "remote-mp4" } });
    });

    expect(currentLayoutActions.setCurrentLayout).not.toHaveBeenCalled();
  });

  it("opens the layout drawer when the URL layout and history are missing", async () => {
    const urlLayoutId = "users/u/layouts/missing-url" as LayoutID;
    jest.mocked(layoutManager.getLayout).mockResolvedValue(undefined);
    jest.mocked(layoutManager.getHistory).mockResolvedValue(undefined);
    jest.mocked(layoutManager.getLayouts).mockResolvedValue([layout("users/u/layouts/personal-1")]);

    renderHook(() => {
      useSyncLayoutFromUrl({
        layoutId: urlLayoutId,
      });
    });

    await waitFor(() => {
      expect(openLayoutDrawer).toHaveBeenCalledTimes(1);
    });
    expect(setSelectedLayoutId).not.toHaveBeenCalled();
    expect(layoutManager.getLayouts).not.toHaveBeenCalled();
  });

  it("waits for isUserContextReady before resolving remote URL or history layouts", async () => {
    const urlLayout = layout("users/u/layouts/url");
    jest.mocked(layoutManager.getLayout).mockResolvedValue(urlLayout);

    const { rerender } = renderHook(
      ({ isUserContextReady }: { isUserContextReady: boolean }) => {
        useSyncLayoutFromUrl({ layoutId: urlLayout.id }, { isUserContextReady });
      },
      { initialProps: { isUserContextReady: false } },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(layoutManager.getLayout).not.toHaveBeenCalled();
    expect(layoutManager.getHistory).not.toHaveBeenCalled();
    expect(openLayoutDrawer).not.toHaveBeenCalled();

    rerender({ isUserContextReady: true });

    await waitFor(() => {
      expect(setSelectedLayoutId).toHaveBeenCalledWith(urlLayout.id);
    });
  });

  it("applies the built-in remote-mp4 layout even before isUserContextReady becomes true", async () => {
    renderHook(() => {
      useSyncLayoutFromUrl({ ds: "remote-mp4" }, { isUserContextReady: false });
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: REMOTE_MP4_DEFAULT_LAYOUT_ID,
        name: REMOTE_MP4_DEFAULT_LAYOUT_NAME,
        data: defaultRemoteMp4Layout,
        transient: true,
      });
    });
  });

  it("does not open layout drawer or lock out automatic layout when recommendedLayouts transitions to loading while getHistory is in flight", async () => {
    const descriptor = recommendedLayout("h264");
    const layoutData = { layout: "Panel!1", configById: {}, globalVariables: {}, userNodes: {} };
    const loadLayout = jest.fn().mockResolvedValue(layoutData);

    const historyResolvers: Array<(value: Layout | undefined) => void> = [];
    jest.mocked(layoutManager.getHistory).mockImplementation(
      async () =>
        await new Promise<Layout | undefined>((resolve) => {
          historyResolvers.push(resolve);
        }),
    );

    // Initial render starts getHistory() with a stale { status: "ready", layouts: [] } closure.
    recommendedLayoutState = {
      status: "ready",
      layouts: [],
      loadLayout,
    };
    const { rerender } = renderHook(() => {
      useSyncLayoutFromUrl(undefined);
    });

    await waitFor(() => {
      expect(layoutManager.getHistory).toHaveBeenCalledTimes(1);
    });

    // While the first getHistory() is still pending, recommendedLayouts transitions to loading.
    recommendedLayoutState = {
      status: "loading",
      layouts: [],
      loadLayout,
    };
    rerender();

    await waitFor(() => {
      expect(layoutManager.getHistory).toHaveBeenCalledTimes(2);
    });

    // Resolve both in-flight getHistory() calls with undefined: neither the superseded first run
    // nor the loading second run may open the drawer or mark layout initialization processed.
    await act(async () => {
      historyResolvers[0]?.(undefined);
      historyResolvers[1]?.(undefined);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(openLayoutDrawer).not.toHaveBeenCalled();
    expect(currentLayoutActions.setCurrentLayout).not.toHaveBeenCalled();

    // Once recommendedLayouts resolves with the automatic layout, it must load and apply cleanly.
    recommendedLayoutState = {
      status: "ready",
      layouts: [descriptor],
      automaticLayout: descriptor,
      loadLayout,
    };
    rerender();

    await waitFor(() => {
      expect(layoutManager.getHistory).toHaveBeenCalledTimes(3);
    });
    await act(async () => {
      historyResolvers[2]?.(undefined);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(currentLayoutActions.setCurrentLayout).toHaveBeenCalledWith({
        id: descriptor.id,
        name: descriptor.name,
        data: layoutData,
        source: "recommended",
        recommendedLayout: descriptor,
      });
    });
    expect(openLayoutDrawer).not.toHaveBeenCalled();
  });
});

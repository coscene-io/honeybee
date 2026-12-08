/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { renderHook, waitFor } from "@testing-library/react";

import { useSetShowtUrlKey } from "@foxglove/studio-base/components/CoreDataSyncAdapter";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataStore, useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import { useTasks } from "@foxglove/studio-base/context/TasksContext";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks";
import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";

jest.mock("@foxglove/studio-base/context/CoSceneConsoleApiContext", () => ({
  useConsoleApi: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/TasksContext", () => ({
  useTasks: jest.fn(),
}));
jest.mock("@foxglove/studio-base/hooks", () => ({
  useAppConfigurationValue: jest.fn(),
}));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: () => {
      resolve?.();
    },
  };
}

describe("useSetShowtUrlKey", () => {
  it("coordinates updates across hook instances without blocking the newer request", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    let updateGeneration = 0;
    const beginExternalInitConfigUpdate = jest.fn(() => {
      const generation = ++updateGeneration;
      return { isCurrent: () => generation === updateGeneration };
    });
    const coreData = {
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate,
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const firstBaseInfo = deferred();
    const setApiBaseInfo = jest.fn(async ({ recordId }: { recordId?: string }) => {
      if (recordId === "record-a") {
        await firstBaseInfo.promise;
      }
    });
    const consoleApi = {
      getExternalInitConfig: jest.fn(async (key: string) => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: key,
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => undefined),
      getProject: jest.fn(async () => ({
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      })),
      getStorageCluster: jest.fn(async () => ({ endpoints: [] })),
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const firstHook = renderHook(() => useSetShowtUrlKey());
    const secondHook = renderHook(() => useSetShowtUrlKey());
    const first = firstHook.result.current("record-a");
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
    });

    const second = secondHook.result.current("record-b");
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(2);
    });
    await second;

    expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setExternalInitConfig).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: "record-b" }),
    );
    expect(setShowtUrlKey).toHaveBeenCalledTimes(1);
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-b");

    firstBaseInfo.resolve();
    await first;

    expect(setApiBaseInfo.mock.calls.map(([baseInfo]) => baseInfo.recordId)).toEqual([
      "record-a",
      "record-b",
    ]);
    expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setLastExternalInitConfig).toHaveBeenCalledTimes(1);
    expect(setLastExternalInitConfig).toHaveBeenCalledWith(
      JSON.stringify({ warehouseId: "warehouse", projectId: "project", recordId: "record-b" }),
    );
    expect(setShowtUrlKey).toHaveBeenCalledTimes(1);
  });

  it("starts GetProject and GetStorageCluster in parallel with setApiBaseInfo", async () => {
    const setExternalInitConfig = jest.fn();
    const setIsReadyForSyncLayout = jest.fn();
    const setProject = jest.fn();
    const setBaseUrl = jest.fn();
    const setShowtUrlKey = jest.fn();
    const setFocusedTask = jest.fn();
    const setLastExternalInitConfig = jest.fn();
    const beginExternalInitConfigUpdate = jest.fn(() => ({ isCurrent: () => true }));
    const coreData = {
      project: { loading: false, value: undefined },
      beginExternalInitConfigUpdate,
      setExternalInitConfig,
      setIsReadyForSyncLayout,
      setProject,
      setBaseUrl,
      setShowtUrlKey,
    } as unknown as CoreDataStore;
    jest.mocked(useCoreData).mockImplementation((selector) => selector(coreData));
    jest.mocked(useTasks).mockImplementation((selector) => selector({ setFocusedTask } as never));
    jest
      .mocked(useAppConfigurationValue)
      .mockReturnValue([undefined, setLastExternalInitConfig] as never);

    const permissionGate = deferred();
    const storageClusterGate = deferred();
    const setApiBaseInfo = jest.fn(async () => {
      await permissionGate.promise;
    });
    const getProject = jest.fn(async () => ({
      name: "warehouses/warehouse/projects/project",
      storageCluster: "clusters/cluster",
    }));
    const getStorageCluster = jest.fn(async () => {
      await storageClusterGate.promise;
      return { endpoints: [{ honeybeeAddress: "https://viz.example.com" }] };
    });
    const setConsoleBaseUrl = jest.fn();

    const consoleApi = {
      getExternalInitConfig: jest.fn(async () => ({
        warehouseId: "warehouse",
        projectId: "project",
        recordId: "record-a",
      })),
      setApiBaseInfo,
      getBaseUrl: jest.fn(() => undefined),
      setBaseUrl: setConsoleBaseUrl,
      getProject,
      getStorageCluster,
    } as unknown as ConsoleApi;
    jest.mocked(useConsoleApi).mockReturnValue(consoleApi);

    const { result } = renderHook(() => useSetShowtUrlKey());
    const pending = result.current("record-a");

    // GetProject and GetStorageCluster must start while setApiBaseInfo is still pending.
    await waitFor(() => {
      expect(setApiBaseInfo).toHaveBeenCalledTimes(1);
      expect(getProject).toHaveBeenCalledTimes(1);
      expect(getStorageCluster).toHaveBeenCalledTimes(1);
    });
    // Permissions have not loaded yet, so externalInitConfig and project are not committed yet.
    expect(setExternalInitConfig).not.toHaveBeenCalled();
    expect(setProject).not.toHaveBeenCalled();

    // Once setApiBaseInfo finishes, externalInitConfig is published immediately even while
    // GetStorageCluster is still in flight.
    permissionGate.resolve();
    await waitFor(() => {
      expect(setExternalInitConfig).toHaveBeenCalledTimes(1);
    });
    expect(setIsReadyForSyncLayout).not.toHaveBeenCalled();

    storageClusterGate.resolve();
    await pending;

    expect(setProject).toHaveBeenCalledWith({
      loading: false,
      value: {
        name: "warehouses/warehouse/projects/project",
        storageCluster: "clusters/cluster",
      },
    });
    expect(setBaseUrl).toHaveBeenCalledWith("https://viz.example.com");
    expect(setConsoleBaseUrl).toHaveBeenCalledWith("https://viz.example.com");
    expect(setIsReadyForSyncLayout).toHaveBeenCalledWith({ isReadyForSyncLayout: true });
    expect(setShowtUrlKey).toHaveBeenCalledWith("record-a");
  });
});

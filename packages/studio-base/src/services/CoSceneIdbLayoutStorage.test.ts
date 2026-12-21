// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as IDB from "idb";

import type { LayoutID } from "@foxglove/studio-base/context/CurrentLayoutContext";
import type { Layout } from "@foxglove/studio-base/services/CoSceneILayoutStorage";

import { IdbLayoutStorage } from "./CoSceneIdbLayoutStorage";
import CoSceneWriteThroughLayoutCache from "./LayoutManager/CoSceneWriteThroughLayoutCache";

jest.mock("idb", () => ({
  openDB: jest.fn(),
  deleteDB: jest.fn().mockResolvedValue(undefined),
}));

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function fakeDatabase(): IDB.IDBPDatabase {
  return {
    close: jest.fn(),
    get: jest.fn().mockResolvedValue(undefined),
    put: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    getAllFromIndex: jest.fn().mockResolvedValue([]),
    getFromIndex: jest.fn().mockResolvedValue(undefined),
  } as unknown as IDB.IDBPDatabase;
}

describe("CoSceneIdbLayoutStorage", () => {
  const openDB = jest.mocked(IDB.openDB);

  beforeEach(() => {
    openDB.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("closes a database that opens after the deadline and retries on the next operation", async () => {
    jest.useFakeTimers();
    const firstOpen = deferred<IDB.IDBPDatabase>();
    const lateDatabase = fakeDatabase();
    const retryDatabase = fakeDatabase();
    openDB.mockReturnValueOnce(firstOpen.promise).mockResolvedValueOnce(retryDatabase);
    const storage = new IdbLayoutStorage();

    const firstHistory = storage
      .getHistory("local", "projects/demo")
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5_000);
    await expect(firstHistory).resolves.toEqual(
      expect.objectContaining({
        message: "Timed out opening layout database coScene-layouts",
      }),
    );

    firstOpen.resolve(lateDatabase);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateDatabase.close).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();

    await expect(storage.getHistory("local", "projects/demo")).resolves.toBeUndefined();
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it("retries a failed namespaced cache initialization after IndexedDB recovers", async () => {
    openDB
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValueOnce(fakeDatabase());
    const cache = new CoSceneWriteThroughLayoutCache(new IdbLayoutStorage());
    await expect(cache.list("local", [""])).rejects.toThrow("temporarily unavailable");
    await expect(cache.list("local", [""])).resolves.toEqual([]);
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it("retries after the underlying open request fails", async () => {
    const database = fakeDatabase();
    openDB.mockRejectedValueOnce(new Error("open failed")).mockResolvedValueOnce(database);
    const storage = new IdbLayoutStorage();

    await expect(storage.list("local")).rejects.toThrow("open failed");
    await expect(storage.list("local")).resolves.toEqual([]);

    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it("retries after the underlying open request throws synchronously", async () => {
    const database = fakeDatabase();
    openDB
      .mockImplementationOnce(() => {
        throw new Error("open threw");
      })
      .mockResolvedValueOnce(database);
    const storage = new IdbLayoutStorage();

    await expect(storage.get("local", "layout-1" as LayoutID)).rejects.toThrow("open threw");
    await expect(storage.get("local", "layout-1" as LayoutID)).resolves.toBeUndefined();

    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it("closes and invalidates a connection that blocks a newer database version", async () => {
    const firstDatabase = fakeDatabase();
    const secondDatabase = fakeDatabase();
    openDB.mockResolvedValueOnce(firstDatabase).mockResolvedValueOnce(secondDatabase);
    const storage = new IdbLayoutStorage();

    await storage.list("local");
    const callbacks = openDB.mock.calls[0]![2]!;
    callbacks.blocking?.(2, 3, {} as IDBVersionChangeEvent);

    expect(firstDatabase.close).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
    await storage.list("local");
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it("invalidates the cached connection when terminated unexpectedly", async () => {
    const firstDatabase = fakeDatabase();
    const secondDatabase = fakeDatabase();
    openDB.mockResolvedValueOnce(firstDatabase).mockResolvedValueOnce(secondDatabase);
    const storage = new IdbLayoutStorage();

    await storage.list("local");
    const callbacks = openDB.mock.calls[0]![2]!;
    callbacks.terminated?.();

    expect(console.warn).toHaveBeenCalled();
    jest.mocked(console.warn).mockClear();
    await storage.put("local", {
      id: "layout-1" as LayoutID,
      name: "Test",
      parent: "users/me",
      folder: "",
      permission: "CREATOR_WRITE",
      baseline: {
        data: { configById: {}, globalVariables: {}, userNodes: {}, playbackConfig: { speed: 1 } },
        savedAt: undefined,
      },
      working: undefined,
      syncInfo: undefined,
    } as unknown as Layout);
    expect(openDB).toHaveBeenCalledTimes(2);
  });
});

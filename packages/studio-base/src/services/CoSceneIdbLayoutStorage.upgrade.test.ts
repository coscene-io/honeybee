// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { IDBFactory as TestIDBFactory } from "fake-indexeddb";
import * as IDB from "idb";

import type { LayoutID } from "@foxglove/studio-base/context/CurrentLayoutContext";

import { IdbLayoutStorage } from "./CoSceneIdbLayoutStorage";
import CoSceneLayoutManager from "./LayoutManager/CoSceneLayoutManager";

const name = "coScene-layouts";
const parent = "users/alice";
const project = "warehouses/demo/projects/demo";
const id = "old" as LayoutID;
const data = {
  layout: "Plot!a",
  configById: {},
  globalVariables: {},
  userNodes: {},
  playbackConfig: { speed: 1 },
};
const layout = {
  id,
  name: "Draft",
  parent,
  folder: "",
  permission: "PERSONAL_WRITE",
  baseline: { data, savedAt: "2025-01-01" },
  working: { data: { ...data, globalVariables: { unsaved: true } }, savedAt: "2025-01-02" },
  syncInfo: { status: "updated" },
};

function signedInManager(local = new IdbLayoutStorage()) {
  const remote = {
    namespace: "alice",
    userName: parent,
    projectName: project,
    getLayouts: jest.fn(),
    getLayout: jest.fn(),
    saveNewLayout: jest.fn(),
    updateLayout: jest.fn(),
    deleteLayout: jest.fn(),
  };
  // This Node test has IndexedDB but no browser localStorage.
  jest.spyOn(local, "migrateUnnamespacedLayouts").mockResolvedValue(undefined);
  const manager = new CoSceneLayoutManager({ local, remote, currentUser: undefined });
  return { manager, remote };
}

describe("existing layout databases", () => {
  beforeEach(() => {
    jest.replaceProperty(globalThis, "indexedDB", new TestIDBFactory());
  });

  it.each([true, false])(
    "preserves V1 layouts and drafts with a history store present = %s",
    async (withHistory) => {
      const old = await IDB.openDB(name, 1, {
        upgrade(db) {
          db.createObjectStore("layouts", { keyPath: ["namespace", "layout.parent", "layout.id"] });
          if (withHistory) {
            db.createObjectStore("history", { keyPath: ["namespace", "history.parent"] });
          }
        },
      });
      await old.put("layouts", { namespace: "alice", layout });
      await old.put("layouts", { namespace: "local", layout: { ...layout, parent: "" } });
      if (withHistory) {
        await old.put("history", { namespace: "alice", history: { parent: project, id } });
        await old.put("history", { namespace: "local", history: { parent: "local", id } });
      }
      old.close();
      const storage = new IdbLayoutStorage();
      const fullId = `${parent}/layouts/${id}` as LayoutID;
      expect(await storage.get("alice", fullId)).toMatchObject({ ...layout, id: fullId });
      expect(await storage.get("local", id)).toMatchObject({ ...layout, parent: "" });
      expect(await storage.listByParent("alice", parent)).toHaveLength(1);
      expect(await storage.getHistory("alice", project)).toEqual(
        withHistory ? await storage.get("alice", fullId) : undefined,
      );
      expect(await storage.getHistory("local", "")).toEqual(
        withHistory ? await storage.get("local", id) : undefined,
      );
      await storage.putHistory("alice", { id: fullId, parent, savedAt: undefined });
      expect((await storage.getHistory("alice", parent))?.working).toEqual(layout.working);
    },
  );

  it.each([
    { namespace: "remote-alice", sourceId: id, historyParent: project, status: "new" },
    { namespace: "local", sourceId: id, historyParent: "local", status: "updated" },
    { namespace: "local", sourceId: "/layouts/old", historyParent: "", status: undefined },
  ])(
    "opens a $namespace copy of $sourceId from history after login",
    async ({ namespace, sourceId, historyParent, status }) => {
      const old = await IDB.openDB(name, 1, {
        upgrade(db) {
          db.createObjectStore("layouts", { keyPath: ["namespace", "layout.parent", "layout.id"] });
          db.createObjectStore("history", { keyPath: ["namespace", "history.parent"] });
        },
      });
      const syncInfo = status == undefined ? undefined : { status };
      await old.put("layouts", {
        namespace,
        layout: { ...layout, parent: "", id: sourceId, syncInfo },
      });
      await old.put("history", { namespace, history: { parent: historyParent, id: sourceId } });
      old.close();

      const { manager } = signedInManager();
      const fullId = `${parent}/layouts/${id}` as LayoutID;
      const recovered = await manager.getHistory();
      expect(recovered).toMatchObject({ ...layout, id: fullId, syncInfo });
      expect(await manager.getLayout({ id: fullId })).toEqual(recovered);
      expect(await manager.getLayouts()).toEqual([recovered]);
    },
  );

  it("retries a failed guest import before caching the signed-in layout list", async () => {
    const storage = new IdbLayoutStorage();
    await storage.list("local");
    const db = await IDB.openDB(name);
    await db.put("layouts", { namespace: "local", layout: { ...layout, parent: "" } });
    await db.put("history", { namespace: "local", history: { parent: "", id } });
    db.close();

    const failure = new Error("Timed out opening layout database coScene-layouts");
    jest.spyOn(storage, "importLayouts").mockRejectedValueOnce(failure);
    const { manager } = signedInManager(storage);
    await new Promise((resolve) => setImmediate(resolve));
    expect(console.error).toHaveBeenCalled();
    jest.mocked(console.error).mockClear();
    const fullId = `${parent}/layouts/${id}` as LayoutID;
    expect(await manager.getLayouts()).toMatchObject([{ ...layout, id: fullId }]);
    expect(await manager.getHistory()).toMatchObject({ ...layout, id: fullId });
    expect(await storage.get("local", id)).toBeUndefined();
  });

  it("keeps guest history and both drafts when the destination already exists", async () => {
    const storage = new IdbLayoutStorage();
    await storage.list("local");
    const db = await IDB.openDB(name);
    const guest = { ...layout, parent: "" };
    const existing = { ...layout, name: "Existing", id: `${parent}/layouts/${id}` as LayoutID };
    await db.put("layouts", { namespace: "local", layout: guest });
    await db.put("history", { namespace: "local", history: { parent: "", id } });
    await db.put("layouts", { namespace: "remote-alice", layout: existing });
    db.close();

    const { manager } = signedInManager();
    expect(await manager.getLayout({ id: existing.id })).toMatchObject(existing);
    expect(await storage.getHistory("local", "")).toMatchObject(guest);
  });

  it.each([
    { status: "tracked", working: undefined, removed: true, cancel: false },
    { status: "tracked", working: undefined, removed: true, cancel: true },
    { status: "tracked", working: layout.working, removed: false, cancel: false },
    { status: "new", working: undefined, removed: false, cancel: false },
    { status: "updated", working: undefined, removed: false, cancel: false },
  ])(
    "cleans up only a disposable $status backup (removed=$removed, cancel=$cancel)",
    async ({ status, working, removed, cancel }) => {
      const storage = new IdbLayoutStorage();
      await storage.list("local");
      const db = await IDB.openDB(name);
      const fullId = `${parent}/layouts/${id}` as LayoutID;
      const primary = {
        ...layout,
        id: fullId,
        working: undefined,
        syncInfo: { status: "tracked" },
      };
      const backup = { ...primary, name: "Offline", working, syncInfo: { status } };
      const other = { ...primary, id: "users/bob/layouts/old", parent: "users/bob" };
      await db.put("layouts", { namespace: "remote-alice", layout: primary });
      await db.put("layouts", { namespace: "local", layout: backup });
      await db.put("layouts", { namespace: "local", layout: other });
      db.close();

      const { manager, remote } = signedInManager();
      expect(await manager.getLayout({ id: fullId })).toMatchObject(primary);
      await manager.deleteLayout({ id: fullId });
      remote.getLayouts.mockResolvedValueOnce([{ id: fullId }]);
      manager.setOnline(true);
      const controller = new AbortController();
      remote.deleteLayout.mockImplementationOnce(async () => {
        if (cancel) {
          controller.abort();
        }
        return true;
      });
      await manager.syncWithRemote(controller.signal);
      if (cancel) {
        expect((await storage.get("remote-alice", fullId))?.syncInfo?.status).toBe(
          "locally-deleted",
        );
        expect(await storage.get("local", fullId)).toMatchObject(backup);
        remote.getLayouts.mockResolvedValueOnce([]);
        await manager.syncWithRemote(new AbortController().signal);
      }
      expect(remote.deleteLayout).toHaveBeenCalledTimes(1);
      expect(await storage.get("remote-alice", fullId)).toBeUndefined();
      expect(await storage.get("local", other.id as LayoutID)).toMatchObject(other);

      const restarted = signedInManager().manager;
      if (removed) {
        expect(await restarted.getLayout({ id: fullId })).toBeUndefined();
      } else {
        expect(await restarted.getLayout({ id: fullId })).toMatchObject(backup);
      }
    },
  );

  it("does not overwrite a second draft when short and full IDs already coexist", async () => {
    const old = await IDB.openDB(name, 1, {
      upgrade(db) {
        db.createObjectStore("layouts", { keyPath: ["namespace", "layout.parent", "layout.id"] });
      },
    });
    const fullId = `${parent}/layouts/${id}` as LayoutID;
    await old.put("layouts", { namespace: "alice", layout });
    await old.put("layouts", {
      namespace: "alice",
      layout: { ...layout, id: fullId, name: "Second draft" },
    });
    old.close();
    const storage = new IdbLayoutStorage();
    expect(await storage.get("alice", id)).toMatchObject(layout);
    expect(await storage.get("alice", fullId)).toMatchObject({
      ...layout,
      id: fullId,
      name: "Second draft",
    });
  });

  it("leaves existing V2 layouts and same-namespace imports unchanged", async () => {
    const storage = new IdbLayoutStorage();
    await storage.list("local");
    const db = await IDB.openDB(name);
    await db.put("layouts", { namespace: "local", layout });
    await db.put("history", { namespace: "local", history: { parent, id } });
    const next = new IdbLayoutStorage();
    await next.importLayouts({ fromNamespace: "local", toNamespace: "local" });
    expect(await next.getHistory("local", parent)).toMatchObject(layout);
    expect(await db.getAll("layouts")).toEqual([{ namespace: "local", layout }]);
    db.close();
  });

  it("does not remove other layout databases on first open", async () => {
    const old = await IDB.openDB("foxglove-layouts", 1, {
      upgrade(db) {
        db.createObjectStore("layouts");
      },
    });
    await old.put("layouts", layout, id);
    old.close();
    await new IdbLayoutStorage().list("local");
    const preserved = await IDB.openDB("foxglove-layouts");
    expect(await preserved.get("layouts", id)).toEqual(layout);
    preserved.close();
  });
});

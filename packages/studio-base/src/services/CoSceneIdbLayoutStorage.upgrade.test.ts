// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { IDBFactory as TestIDBFactory } from "fake-indexeddb";
import * as IDB from "idb";

import type { LayoutID } from "@foxglove/studio-base/context/CurrentLayoutContext";

import { IdbLayoutStorage } from "./CoSceneIdbLayoutStorage";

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

/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import i18n from "i18next";

import { confirm, destination, polygons, row, setup, structureDocument } from "./fixtures/tree";
import { SegmentationTree } from "../components/SegmentationTree/SegmentationTree";
import { createSegmentationStore } from "../store";
import { render, testHost, installSegmentationTestHost } from "../testing/host";
import { createMockSegmentationService, createSeedDocument } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage("en");
  });
  testHost().session.setState({
    open: false,
    panelId: undefined,
    surfaces: {},
    previewFrames: {},
    runtime: undefined,
    strokeFrameId: undefined,
  });
});

function moreButton(id: string): HTMLButtonElement {
  return within(row(id)).getByRole<HTMLButtonElement>("button", { name: /^Actions for / });
}

describe("tree menu and toolbar semantics", () => {
  it("keeps row menus, Done editing, and record-wide edits working while waiting for the image", async () => {
    const document = structureDocument();
    const service = createMockSegmentationService({ document, controls: { delayMs: 0 } });
    const store = createSegmentationStore(service);
    await store.getState().initialize();
    act(() => {
      store.getState().setSelection([{ type: "instance", id: "empty-instance" }]);
      store.getState().setFocus({ type: "instance", id: "empty-instance" });
      store.getState().setViewMode("instance");
      store.getState().setEditing(true);
    });
    render(<SegmentationTree store={store} editLocked />);

    // Frame-dependent creation/drawing actions stay held back while waiting for the image.
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "New" }).disabled).toBe(true);
    expect(
      within(row("empty-instance")).getByRole<HTMLButtonElement>("button", { name: /^Annotate / })
        .disabled,
    ).toBe(true);

    // Exiting edit mode, multi-select, toolbar delete/merge, and every row's ⋮ menu stay usable.
    const doneEditing = screen.getByRole<HTMLButtonElement>("button", { name: "Done editing" });
    expect(doneEditing.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Select" }).disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Merge" }).disabled).toBe(false);
    expect(moreButton("empty-instance").disabled).toBe(false);
    expect(moreButton("E").disabled).toBe(false);

    // Clicking Done editing exits edit mode even while editLocked; re-entering Edit waits for image.
    fireEvent.click(doneEditing);
    expect(store.getState().editing).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Edit" }).disabled).toBe(true);

    // Open ⋮ on the absent focused instance: current-frame delete is individually disabled with reason,
    // while Clear focus, Rename, Move, and Delete all frames remain enabled.
    fireEvent.click(moreButton("empty-instance"));
    const deleteFrameItem = screen.getByRole("menuitem", {
      name: "Delete instance in current frame…",
    });
    expect(deleteFrameItem.getAttribute("aria-disabled")).toBe("true");
    expect(within(deleteFrameItem).getByText("No annotation in current frame")).toBeDefined();
    expect(
      screen.getByRole("menuitem", { name: "Clear focus" }).getAttribute("aria-disabled"),
    ).toBeNull();

    // Rename succeeds while editLocked.
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename instance" }));
    fireEvent.change(screen.getByLabelText("Instance name"), {
      target: { value: "Renamed empty" },
    });
    await confirm();
    expect(
      store.getState().document!.instances.find((item) => item.id === "empty-instance")?.name,
    ).toBe("Renamed empty");

    // Move to another class succeeds while editLocked.
    fireEvent.click(moreButton("empty-instance"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to class…" }));
    await destination("D", "class");
    await confirm();
    expect(
      store.getState().document!.instances.find((item) => item.id === "empty-instance")?.classId,
    ).toBe("D");

    // Delete all frames succeeds while editLocked and converges focus/viewMode/editing cleanly.
    fireEvent.click(moreButton("empty-instance"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete instance in all frames…" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Current frame" }).disabled,
    ).toBe(true);
    expect(within(dialog).getByText("No annotation in current frame")).toBeDefined();
    expect(
      within(dialog).getByRole("button", { name: "All frames" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await confirm("Delete");

    expect(store.getState().document!.instances.some((item) => item.id === "empty-instance")).toBe(
      false,
    );
    expect(store.getState().focus).toBeUndefined();
    expect(store.getState().selection).toEqual([]);
    expect(store.getState().editing).toBe(false);
    expect(store.getState().viewMode).toBe("all");
    store.getState().dispose();
  });

  it("disables only Delete in current frame for an absent instance, and enables it for a present one", async () => {
    const { store } = await setup();

    // Absent instance: ⋮ opens, only "Delete instance in current frame…" is disabled.
    fireEvent.click(moreButton("empty-instance"));
    const absentDeleteFrame = screen.getByRole("menuitem", {
      name: "Delete instance in current frame…",
    });
    expect(absentDeleteFrame.getAttribute("aria-disabled")).toBe("true");
    expect(within(absentDeleteFrame).getByText("No annotation in current frame")).toBeDefined();
    expect(
      screen
        .getByRole("menuitem", { name: "Delete instance in all frames…" })
        .getAttribute("aria-disabled"),
    ).toBeNull();
    fireEvent.keyDown(absentDeleteFrame, { key: "Escape" });

    // Present instance: "Delete instance in current frame…" is enabled and deletes only frame-0.
    fireEvent.click(moreButton("I"));
    const presentDeleteFrame = screen.getByRole("menuitem", {
      name: "Delete instance in current frame…",
    });
    expect(presentDeleteFrame.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(presentDeleteFrame);
    await confirm("Delete");
    expect(polygons(store.getState().document!, 0, "I")).toEqual([]);
    expect(polygons(store.getState().document!, 1, "I").length).toBeGreaterThan(0);
    expect(store.getState().document!.instances.some((item) => item.id === "I")).toBe(true);
  });

  it("evaluates current-frame deletion against the active camera frame in multi-camera mode", async () => {
    const document = createSeedDocument();
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    await store.getState().loadFrameWindow("video-side", 0, 0.8);
    // instance-side has geometry on side-0 but is absent on frame-0.
    act(() => {
      store.getState().setCurrentFrame("frame-0");
    });
    testHost().session.setState({
      open: true,
      panelId: "left",
      surfaces: {
        left: { frameId: "frame-0", sourceReady: true },
        right: { frameId: "side-0", sourceReady: true },
      },
    });
    render(<SegmentationTree store={store} />);

    // Active frame is frame-0 (where instance-side is absent) -> disabled.
    fireEvent.click(moreButton("instance-side"));
    expect(
      screen
        .getByRole("menuitem", { name: "Delete instance in current frame…" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Delete instance in current frame…" }), {
      key: "Escape",
    });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });

    // Switch active frame to side-0 (where instance-side is present) -> enabled.
    act(() => {
      store.getState().setCurrentFrame("side-0");
    });
    fireEvent.click(moreButton("instance-side"));
    expect(
      screen
        .getByRole("menuitem", { name: "Delete instance in current frame…" })
        .getAttribute("aria-disabled"),
    ).toBeNull();
    store.getState().dispose();
  });

  it("disables current-frame delete on a present instance while editLocked, with Waiting for image reason", async () => {
    const document = structureDocument();
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    render(<SegmentationTree store={store} editLocked />);

    fireEvent.click(moreButton("I"));
    const deleteFrame = screen.getByRole("menuitem", {
      name: "Delete instance in current frame…",
    });
    expect(deleteFrame.getAttribute("aria-disabled")).toBe("true");
    expect(within(deleteFrame).getByText("Waiting for the current frame image")).toBeDefined();
    expect(
      screen
        .getByRole("menuitem", { name: "Delete instance in all frames…" })
        .getAttribute("aria-disabled"),
    ).toBeNull();
    fireEvent.keyDown(deleteFrame, { key: "Escape" });

    // Polygon menu is also openable, with frame geometry items disabled while Focus stays enabled.
    fireEvent.click(moreButton("I-P-0"));
    expect(
      screen.getByRole("menuitem", { name: "Focus polygon" }).getAttribute("aria-disabled"),
    ).toBeNull();
    for (const label of ["Merge into instance…", "Draw another polygon", "Delete polygon…"]) {
      const item = screen.getByRole("menuitem", { name: label });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(within(item).getByText("Waiting for the current frame image")).toBeDefined();
    }
    store.getState().dispose();
  });

  it("disables Move to class when there is only one class in the document", async () => {
    const document = structureDocument();
    document.classes = [document.classes[0]!];
    document.instances = document.instances.filter((item) => item.classId === "C");
    await setup(document);

    fireEvent.click(moreButton("I"));
    const moveItem = screen.getByRole("menuitem", { name: "Move to class…" });
    expect(moveItem.getAttribute("aria-disabled")).toBe("true");
    expect(within(moveItem).getByText("No other class to move to")).toBeDefined();
    expect(
      screen.getByRole("menuitem", { name: "Rename instance" }).getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("disables instance-dependent items on an empty class while keeping Delete class enabled", async () => {
    const { store } = await setup();

    fireEvent.click(moreButton("empty-class"));
    for (const label of ["Merge into instance…", "Move to class…", "Delete all instances…"]) {
      const item = screen.getByRole("menuitem", { name: label });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(within(item).getByText("This class has no instances")).toBeDefined();
    }
    expect(
      screen.getByRole("menuitem", { name: "Rename class" }).getAttribute("aria-disabled"),
    ).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Focus this class" }).getAttribute("aria-disabled"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete class and all instances" }));
    await confirm("Delete");
    expect(store.getState().document!.classes.some((item) => item.id === "empty-class")).toBe(
      false,
    );
  });

  it("disables toolbar Delete and Merge when only an empty class is selected", async () => {
    await setup();
    fireEvent.click(within(row("empty-class")).getByRole("button", { name: /^Empty class / }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Merge" }).disabled).toBe(true);
  });

  it("supports toolbar Delete (all frames) and Merge for an absent instance", async () => {
    const { store } = await setup();

    // Selecting an absent instance enables toolbar Delete and defaults dialog to All frames.
    fireEvent.click(screen.getByRole("button", { name: "○ Empty instance" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Delete" }).disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Merge" }).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const deleteDialog = screen.getByRole("dialog");
    expect(
      within(deleteDialog).getByRole<HTMLButtonElement>("button", { name: "Current frame" })
        .disabled,
    ).toBe(true);
    expect(
      within(deleteDialog).getByRole("button", { name: "All frames" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(within(deleteDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Merging the absent instance into K works across all frames.
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    await destination("K");
    await confirm();
    expect(store.getState().document!.instances.some((item) => item.id === "empty-instance")).toBe(
      false,
    );
    expect(store.getState().focus).toEqual({ type: "instance", id: "K" });
  });

  it("cleanly converges focus, viewMode, and editing when deleting a focused class or clearing focus from the menu", async () => {
    const { store } = await setup();

    // Focus and edit instance I in Instance view, then clear focus from I's own ⋮ menu.
    act(() => {
      store.getState().setFocus({ type: "instance", id: "I" });
      store.getState().setViewMode("instance");
      store.getState().setEditing(true);
    });
    fireEvent.click(moreButton("I"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Clear focus" }));
    expect(store.getState().focus).toBeUndefined();
    expect(store.getState().editing).toBe(false);
    expect(store.getState().viewMode).toBe("all");

    // Focus and edit instance I in Instance view, then delete its parent class C.
    act(() => {
      store.getState().setFocus({ type: "instance", id: "I" });
      store.getState().setViewMode("instance");
      store.getState().setEditing(true);
    });
    fireEvent.click(moreButton("C"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete class and all instances" }));
    await confirm("Delete");
    expect(store.getState().focus).toBeUndefined();
    expect(store.getState().selection).toEqual([]);
    expect(store.getState().editing).toBe(false);
    expect(store.getState().drawing).toBeUndefined();
    expect(store.getState().viewMode).toBe("all");
  });

  it("keeps ⋮ menus disabled when the tree is hard-disabled (read-only preview)", async () => {
    const document = structureDocument();
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    render(<SegmentationTree store={store} disabled />);
    expect(moreButton("I").disabled).toBe(true);
    expect(moreButton("C").disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Select" }).disabled).toBe(true);
    store.getState().dispose();
  });

  it("shows localized Chinese disabled reasons in the menu", async () => {
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    const document = structureDocument();
    document.classes = [{ id: "E", name: "夹爪", color: "#7ccf92" }];
    document.instances = [{ id: "empty-instance", name: "#6", classId: "E" }];
    document.annotations = {};
    document.annotationSummaries = {};
    const store = createSegmentationStore(
      createMockSegmentationService({ document, controls: { delayMs: 0 } }),
    );
    await store.getState().initialize();
    render(<SegmentationTree store={store} editLocked />);

    fireEvent.click(within(row("empty-instance")).getByRole("button", { name: /的操作$/ }));
    const deleteFrame = screen.getByRole("menuitem", { name: "删除此实例（本帧）…" });
    expect(deleteFrame.getAttribute("aria-disabled")).toBe("true");
    expect(within(deleteFrame).getByText("当前帧无标注")).toBeDefined();

    const moveItem = screen.getByRole("menuitem", { name: "移动到其他类别…" });
    expect(moveItem.getAttribute("aria-disabled")).toBe("true");
    expect(within(moveItem).getByText("暂无其他目标类别")).toBeDefined();

    expect(
      screen.getByRole("menuitem", { name: "删除此实例（全部帧）…" }).getAttribute("aria-disabled"),
    ).toBeNull();
    store.getState().dispose();
  });
});

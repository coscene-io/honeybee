/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import type { Organization } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/organization_pb";
import { ProjectSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/project_pb";
import { DeviceSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/device_pb";
import { RecordSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/record_pb";
import { CustomFieldSchemaSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { createStore } from "zustand";

import RecordInfo from "@foxglove/studio-base/components/RecordInfo";
import CoSceneConsoleApiContext from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import {
  SubscriptionEntitlementContext,
  SubscriptionEntitlementStore,
} from "@foxglove/studio-base/context/SubscriptionEntitlementContext";
import CoreDataProvider from "@foxglove/studio-base/providers/CoreDataProvider";
import type ConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

jest.mock("@foxglove/studio-base/components/RecordInfo/ProjectDeviceSelector", () => {
  const React = jest.requireActual<typeof import("react")>("react");
  return {
    __esModule: true,
    default: () => React.createElement(React.Fragment),
  };
});

const deviceId = "e7bf6e9d-e95e-42f4-9ce3-fcb86674d785";
const device = create(DeviceSchema, {
  name: `devices/${deviceId}`,
  serialNumber: "bag-noetic_043",
});

const subscriptionStore = createStore<SubscriptionEntitlementStore>(() => ({
  paid: true,
  subscription: undefined,
  setSubscription: jest.fn(),
  getEntitlement: jest.fn(),
}));

function CoreDataSeeder(): ReactNull {
  const setOrganization = useCoreData((state) => state.setOrganization);
  const setProject = useCoreData((state) => state.setProject);
  const setRecord = useCoreData((state) => state.setRecord);

  useLayoutEffect(() => {
    setOrganization({
      loading: false,
      value: { slug: "coscene-lark" } as Organization,
    });
    setProject({
      loading: false,
      value: create(ProjectSchema, { slug: "bubbl" }),
    });
    setRecord({
      loading: false,
      value: create(RecordSchema, {
        name: "warehouses/warehouse/projects/project/records/record",
        device,
      }),
    });
  }, [setOrganization, setProject, setRecord]);

  return ReactNull;
}

describe("<RecordInfo />", () => {
  it("links a record device to its project-device details page", async () => {
    const consoleApi = {
      getDevice: jest.fn(async () => device),
      updateRecord: Object.assign(jest.fn(), { permission: () => true }),
    } as unknown as ConsoleApi;

    const root = render(
      <CoSceneConsoleApiContext.Provider value={consoleApi}>
        <SubscriptionEntitlementContext.Provider value={subscriptionStore}>
          <CoreDataProvider>
            <CoreDataSeeder />
            <ThemeProvider isDark>
              <RecordInfo />
            </ThemeProvider>
          </CoreDataProvider>
        </SubscriptionEntitlementContext.Provider>
      </CoSceneConsoleApiContext.Provider>,
    );

    const deviceLink = await root.findByRole("link", { name: device.serialNumber });

    expect(deviceLink.getAttribute("href")).toBe(
      `/coscene-lark/bubbl/devices/project-devices/${deviceId}`,
    );
  });
});

const schema = create(CustomFieldSchemaSchema, {
  properties: [
    { id: "reason", name: "Reason", description: "Notes", type: { case: "text", value: {} } },
    {
      id: "issues",
      name: "Issues",
      description: "Issues",
      type: { case: "enums", value: { multiple: true, values: { a: "Blur", b: "Glare" } } },
    },
  ],
});

function EditableRecord({ recordId }: { recordId: string }): ReactNull {
  const setExternalInitConfig = useCoreData((state) => state.setExternalInitConfig);
  const setRecord = useCoreData((state) => state.setRecord);
  const setSchema = useCoreData((state) => state.setRecordCustomFieldSchema);
  useLayoutEffect(() => {
    setExternalInitConfig({ warehouseId: "w", projectId: "p", recordId });
    setSchema(schema);
    setRecord({
      loading: false,
      value: create(RecordSchema, { name: `warehouses/w/projects/p/records/${recordId}` }),
    });
  }, [recordId, setExternalInitConfig, setRecord, setSchema]);
  return ReactNull;
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function renderEditor(delay = 180) {
  const update = jest.fn(async (request: Parameters<ConsoleApi["updateRecord"]>[0]) => {
    const record = create(RecordSchema, request.record);
    await new Promise((resolve) => setTimeout(resolve, delay));
    return record;
  });
  const consoleApi = {
    listLabels: jest.fn(async () => ({ labels: [] })),
    updateRecord: Object.assign(update, { permission: () => true }),
  } as unknown as ConsoleApi;

  const view = (recordId: string) => (
    <CoSceneConsoleApiContext.Provider value={consoleApi}>
      <SubscriptionEntitlementContext.Provider value={subscriptionStore}>
        <CoreDataProvider>
          <EditableRecord recordId={recordId} />
          <ThemeProvider isDark>
            <RecordInfo />
          </ThemeProvider>
        </CoreDataProvider>
      </SubscriptionEntitlementContext.Provider>
    </CoSceneConsoleApiContext.Provider>
  );
  const { rerender } = render(view("first"));
  await advance(0);
  const input = () => screen.getByPlaceholderText<HTMLInputElement>("Notes");
  return {
    input,
    update,
    switchRecord: () => {
      rerender(view("second"));
    },
  };
}

describe("record custom field autosave", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("only saves the committed IME candidate, even after a long pause", async () => {
    const { input, update } = await renderEditor();
    fireEvent.compositionStart(input());
    fireEvent.change(input(), { target: { value: "shouzhi" } });
    await advance(600);
    expect(update).not.toHaveBeenCalled();
    expect(input().value).toBe("shouzhi");
    fireEvent.change(input(), { target: { value: "手指" } });
    fireEvent.compositionEnd(input(), { data: "手指" });
    await advance(500);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0]).toMatchObject({
      record: { customFieldValues: [{ value: { case: "text", value: { value: "手指" } } }] },
      updateMask: { paths: ["customFieldValues.reason"] },
    });
    expect(input().value).toBe("手指");
  });

  it.each(["", "手指"])(
    "saves the input immediately following compositionend (previous value %p)",
    async (previous) => {
      const { input, update } = await renderEditor();
      const field = input();
      if (previous) {
        fireEvent.change(field, { target: { value: previous } });
        await advance(500);
        update.mockClear();
      }
      fireEvent.compositionStart(field);
      fireEvent.input(field, { target: { value: "shouzhi" }, isComposing: true });
      await advance(360);
      act(() => {
        fireEvent.compositionEnd(field, { data: "手指" });
        fireEvent.input(field, { target: { value: "手指" }, isComposing: false });
      });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0]![0].record?.customFieldValues?.[0]?.value).toMatchObject({
        case: "text",
        value: { value: "手指" },
      });
      expect(field.value).toBe("手指");
    },
  );

  it("retains a failed draft and lets the following edit save normally", async () => {
    const { input, update } = await renderEditor();
    const failure = new Error("offline");
    update.mockRejectedValueOnce(failure);
    fireEvent.change(input(), { target: { value: "draft" } });
    await advance(310);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(failure);
    jest.mocked(console.error).mockClear();
    expect(input().value).toBe("draft");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(input(), { target: { value: "retry" } });
    await advance(500);
    expect(update).toHaveBeenCalledTimes(2);
    expect(input().value).toBe("retry");
    expect(input().getAttribute("aria-invalid")).toBe("false");
  });

  it("preserves a newer edit and its timer when the previous response arrives", async () => {
    const { input, update } = await renderEditor();
    fireEvent.change(input(), { target: { value: "abc" } });
    await advance(360);
    fireEvent.change(input(), { target: { value: "abcd" } });
    await advance(140);
    expect(input().value).toBe("abcd");
    expect(update).toHaveBeenCalledTimes(1);
    await advance(400);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[0]![0].record?.customFieldValues?.[0]?.value).toMatchObject({
      value: { value: "abc" },
    });
    expect(input().value).toBe("abcd");
  });

  it("keeps composition across a response and serializes writes slower than the debounce", async () => {
    const { input, update } = await renderEditor(900);
    fireEvent.change(input(), { target: { value: "A" } });
    await advance(320);
    fireEvent.compositionStart(input());
    fireEvent.change(input(), { target: { value: "Ashou" } });
    await advance(900);
    expect(input().value).toBe("Ashou");
    fireEvent.compositionEnd(input(), { target: { value: "A手" } });
    await advance(320);
    fireEvent.change(input(), { target: { value: "" } });
    await advance(320);
    expect(update).toHaveBeenCalledTimes(2);
    await advance(600);
    expect(update).toHaveBeenCalledTimes(3);
    expect(update.mock.calls[2]![0].record?.customFieldValues?.[0]?.value?.case).toBeUndefined();
    expect(input().value).toBe("");
    await advance(900);
    expect(input().value).toBe("");
  });

  it("keeps rapid multi-select edits together before the first save", async () => {
    const { update } = await renderEditor();
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Issues" }));
    fireEvent.click(screen.getByRole("option", { name: "Blur" }));
    fireEvent.click(screen.getByRole("option", { name: "Glare" }));
    await advance(500);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0].record?.customFieldValues?.[0]?.value).toMatchObject({
      case: "enums",
      value: { ids: ["a", "b"] },
    });
  });

  it("flushes the old record only and isolates drafts when both records have identical fields", async () => {
    const { input, update, switchRecord } = await renderEditor(900);
    fireEvent.change(input(), { target: { value: "first note" } });
    switchRecord();
    expect(input().value).toBe("");
    await advance(200);
    expect(input().value).toBe("");
    fireEvent.change(input(), { target: { value: "second note" } });
    await advance(320);
    expect(update.mock.calls.map(([request]) => request.record?.name)).toEqual([
      "warehouses/w/projects/p/records/first",
      "warehouses/w/projects/p/records/second",
    ]);
    await advance(400);
    expect(input().value).toBe("second note");
    await advance(600);
    expect(input().value).toBe("second note");
  });
});

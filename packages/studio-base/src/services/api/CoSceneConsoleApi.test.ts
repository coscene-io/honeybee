// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { Policy_Effect } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/role_pb";

import { getPromiseClient } from "@foxglove/studio-base/util/coscene";
import {
  Endpoint,
  EndpointDataplatformV1alph3,
} from "@foxglove/studio-base/util/permission/endpoint";

import CoSceneConsoleApi, { type ApiBaseInfo } from "./CoSceneConsoleApi";
import { CustomFieldSchemaSchema } from "./moment-custom-field/generated/common/custom_field_pb";
import { CustomFieldService as MomentCustomFieldService } from "./moment-custom-field/generated/services/custom_field_pb";

jest.mock("@foxglove/studio-base/util/coscene", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/coscene"),
  getPromiseClient: jest.fn(),
}));

const mockGetPromiseClient = getPromiseClient as jest.MockedFunction<typeof getPromiseClient>;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CoSceneConsoleApi", () => {
  const originalFetch = global.fetch;
  const recordName = "warehouses/warehouse-id/projects/project-id/records/record-id";
  const completeBaseInfo: ApiBaseInfo = {
    warehouseId: "warehouse-id",
    projectId: "project-id",
    recordId: "record-id",
  };

  let fetchMock: jest.MockedFunction<typeof fetch>;
  let listUserRolesMock: jest.Mock;

  async function createApi(baseInfo: ApiBaseInfo): Promise<CoSceneConsoleApi> {
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "  Bearer test-token  ",
    );

    await api.setApiBaseInfo(baseInfo);

    return api;
  }

  function getHeadersFromCall(callIndex = 0): Record<string, string> {
    return fetchMock.mock.calls[callIndex]?.[1]?.headers as Record<string, string>;
  }

  beforeEach(() => {
    fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;

    listUserRolesMock = jest.fn().mockResolvedValue({ userRoles: [] });
    mockGetPromiseClient.mockReset();
    mockGetPromiseClient.mockReturnValue({
      listUserRoles: listUserRolesMock,
    } as never);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("reads project grouping and field track rules through the existing transport", async () => {
    const api = await createApi(completeBaseInfo);
    const schema = create(CustomFieldSchemaSchema, {
      groupingRules: [{ propertyId: "platform" }],
      trackRules: [{ propertyId: "action" }, { propertyId: "participants" }],
    });
    const getMomentCustomFieldSchema = jest.fn().mockResolvedValue(schema);
    mockGetPromiseClient.mockReturnValue({ getMomentCustomFieldSchema } as never);
    expect(
      await api.getMomentCustomFieldSchema("warehouses/warehouse-id/projects/project-id"),
    ).toBe(schema);
    expect(getMomentCustomFieldSchema).toHaveBeenCalledWith(
      expect.objectContaining({ project: "warehouses/warehouse-id/projects/project-id" }),
    );
    expect(mockGetPromiseClient).toHaveBeenLastCalledWith(MomentCustomFieldService, undefined);
  });

  it.each([
    { actions: [], denies: [], permitted: false },
    {
      actions: [EndpointDataplatformV1alph3.GetMomentCustomFieldSchema],
      denies: [],
      permitted: false,
    },
    {
      actions: [
        "coscene.dataplatform.v1alpha3.services.CustomFieldService.SetMomentCustomFieldRules",
      ],
      denies: [],
      permitted: true,
    },
    {
      actions: ["coscene.dataplatform.v1alpha3.services.CustomFieldService.*"],
      denies: [
        "coscene.dataplatform.v1alpha3.services.CustomFieldService.SetMomentCustomFieldRules",
      ],
      permitted: false,
    },
  ])(
    "checks the project rule configuration permission (%j)",
    async ({ actions, denies, permitted }) => {
      listUserRolesMock.mockResolvedValue({
        userRoles: [
          {
            policy: {
              statements: [
                { effect: Policy_Effect.ALLOW, actions },
                { effect: Policy_Effect.DENY, actions: denies },
              ],
            },
          },
        ],
      });
      const api = await createApi(completeBaseInfo);
      expect(api.canConfigureMomentCustomFieldRules()).toBe(permitted);
    },
  );

  it("keeps rule configuration unavailable before project permissions load", () => {
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);
  });

  it.each([
    { role: "ORGANIZATION_READER", denied: false, canListExcluded: true },
    { role: "EXTERNAL_USER", denied: false, canListExcluded: false },
    { role: "", denied: false, canListExcluded: false },
    { role: "ORGANIZATION_READER", denied: true, canListExcluded: false },
  ])(
    "applies the organization role and project permissions to the user directory (%j)",
    async ({ role, denied, canListExcluded }) => {
      listUserRolesMock.mockImplementation(({ parent }: { parent: string }) => ({
        userRoles: parent
          ? [
              {
                code: "PROJECT_WRITER",
                policy: {
                  statements: [
                    {
                      effect: Policy_Effect.ALLOW,
                      actions: [Endpoint.ListProjectUsers, Endpoint.ListProjectExcludedUsers],
                    },
                    {
                      effect: Policy_Effect.DENY,
                      actions: denied ? [Endpoint.ListProjectExcludedUsers] : [],
                    },
                  ],
                },
              },
            ]
          : [{ code: role }],
      }));
      const api = await createApi(completeBaseInfo);
      const directory = api.getProjectUserDirectory("warehouses/warehouse-id/projects/project-id");
      expect(directory?.listMembers).toEqual(expect.any(Function));
      expect(Boolean(directory?.listExcluded)).toBe(canListExcluded);
      expect(
        api.getProjectUserDirectory("warehouses/warehouse-id/projects/another-project"),
      ).toBeUndefined();
    },
  );

  it("requests the same first page as record details, shares concurrent loads and retries after failure", async () => {
    listUserRolesMock.mockResolvedValue({
      userRoles: [
        {
          code: "ORGANIZATION_ADMIN",
          policy: {
            statements: [
              {
                effect: Policy_Effect.ALLOW,
                actions: [Endpoint.ListProjectUsers, Endpoint.ListProjectExcludedUsers],
              },
            ],
          },
        },
      ],
    });
    const api = await createApi(completeBaseInfo);
    const parent = "warehouses/warehouse-id/projects/project-id";
    const listProjectUsers = jest.fn().mockResolvedValue({
      projectUsers: [{ name: "member" }],
      nextPageToken: "next-page",
    });
    const listProjectExcludedUsers = jest
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ projectExcludedUsers: [{ name: "excluded" }] });
    mockGetPromiseClient.mockReturnValue({ listProjectUsers, listProjectExcludedUsers } as never);
    const directory = api.getProjectUserDirectory(parent)!;
    const members = directory.listMembers!();
    const concurrentMembers = directory.listMembers!();
    await expect(directory.listExcluded!()).rejects.toThrow("unavailable");
    await expect(members).resolves.toEqual([{ name: "member" }]);
    await expect(concurrentMembers).resolves.toBe(await members);
    await expect(directory.listExcluded!()).resolves.toEqual([{ name: "excluded" }]);
    const firstPage = expect.objectContaining({ parent, pageToken: "", pageSize: 1000 });
    expect(listProjectUsers).toHaveBeenCalledTimes(1);
    expect(listProjectUsers).toHaveBeenCalledWith(firstPage);
    expect(listProjectExcludedUsers).toHaveBeenCalledTimes(2);
    expect(listProjectExcludedUsers).toHaveBeenCalledWith(firstPage);
  });

  it("adds Record-Name to request config when base info is complete", async () => {
    const api = await createApi(completeBaseInfo);

    const { fullConfig } = api.getRequectConfig("/v1/me", {
      headers: { "X-Test": "1" },
    });

    expect(fullConfig.headers).toEqual({
      Authorization: "Bearer test-token",
      "Record-Name": recordName,
      "X-Test": "1",
    });
  });

  it("normalizes Headers and tuple inputs without exposing a Headers instance", async () => {
    const api = await createApi(completeBaseInfo);
    const requestHeaders = new Headers({ "X-Headers-Input": "headers" });

    const fromHeaders = api.getRequectConfig("/v1/me", { headers: requestHeaders }).fullConfig
      .headers;
    const fromTuples = api.getRequectConfig("/v1/me", {
      headers: [["X-Tuple-Input", "tuples"]],
    }).fullConfig.headers;

    expect(fromHeaders).not.toBeInstanceOf(Headers);
    expect(new Headers(fromHeaders).get("X-Headers-Input")).toBe("headers");
    expect(fromTuples).toEqual(
      expect.objectContaining({
        Authorization: "Bearer test-token",
        "Record-Name": recordName,
        "X-Tuple-Input": "tuples",
      }),
    );
  });

  it("omits Record-Name when record id is missing", async () => {
    const api = await createApi({
      warehouseId: "warehouse-id",
      projectId: "project-id",
    });

    const { fullConfig } = api.getRequectConfig("/v1/me");

    expect(fullConfig.headers).toEqual({
      Authorization: "Bearer test-token",
    });
  });

  it("does not commit base info when a selection is cancelled during permission loading", async () => {
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    await api.setApiBaseInfo(completeBaseInfo, { fetchPermissionList: false });

    let resolveRoles: ((value: { userRoles: [] }) => void) | undefined;
    listUserRolesMock
      .mockImplementationOnce(
        async () =>
          await new Promise<{ userRoles: [] }>((resolve) => {
            resolveRoles = resolve;
          }),
      )
      .mockResolvedValue({ userRoles: [] });
    let isCurrent = true;
    const update = api.setApiBaseInfo(
      { warehouseId: "warehouse-id", projectId: "project-id", recordId: "record-b" },
      { isCurrent: () => isCurrent },
    );

    await Promise.resolve();
    expect(api.getApiBaseInfo()).toEqual(completeBaseInfo);

    isCurrent = false;
    resolveRoles?.({ userRoles: [] });
    await update;

    expect(api.getApiBaseInfo()).toEqual(completeBaseInfo);
  });

  it("adds Record-Name to generic REST requests", async () => {
    const api = await createApi(completeBaseInfo);
    fetchMock.mockResolvedValue(
      jsonResponse({
        id: "user-id",
      }),
    );

    await api.me();

    expect(fetchMock).toHaveBeenCalledWith(
      "https://console.example.com/v1/me",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
          "Record-Name": recordName,
        }),
      }),
    );
  });

  it.each([
    ["Asia/Shanghai", "https://viz.volc.coscene.cn"],
    ["Etc/GMT-8", "https://viz.volc.coscene.cn"],
    ["Asia/Singapore", "https://viz-volc.intl.coscene.cn"],
    ["Etc/GMT+8", "https://viz-volc.intl.coscene.cn"],
  ])("routes Volcano getStreams for %s to %s", (timeZone, expectedHost) => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    jest.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      ...options,
      timeZone,
    });
    const api = new CoSceneConsoleApi("https://viz.volc.coscene.cn", "https://bff.example.com", "");
    const path = "/v1/data/getStreams";

    expect(api.getRequectConfig(path).fullUrl).toBe(`${expectedHost}${path}`);
  });

  it("keeps getStreams headers and adds Record-Name", async () => {
    const api = await createApi(completeBaseInfo);
    fetchMock.mockResolvedValue(new Response("stream", { status: 200 }));

    await api.getStreams({
      start: 10,
      end: 20,
      topics: ["/topic"],
      id: "file-id",
      signal: new AbortController().signal,
      projectName: "warehouses/warehouse-id/projects/project-id",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://console.example.com/v1/data/getStreams",
      expect.objectContaining({
        method: "POST",
      }),
    );
    expect(getHeadersFromCall()).toEqual(
      expect.objectContaining({
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
        "Project-Name": "warehouses/warehouse-id/projects/project-id",
        "Topic-Prefix": "false",
        "Relative-Time": "false",
        "Record-Name": recordName,
      }),
    );
  });

  it("adds Record-Name to getFilesStatus requests", async () => {
    const api = await createApi(completeBaseInfo);
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));

    await api.getFilesStatus("file-key");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://console.example.com/v1/data/getFilesStatus/file-key",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
          "Record-Name": recordName,
        }),
      }),
    );
  });

  it("converts metadata schemas from base64 without retaining raw schema strings", async () => {
    const api = await createApi(completeBaseInfo);
    fetchMock.mockResolvedValue(
      jsonResponse({
        startTime: 0,
        endTime: 1,
        topics: [
          {
            topic: "/without-schema",
            encoding: "json",
            schemaName: "example.Empty",
            schemaEncoding: "jsonschema",
            version: "1",
          },
          {
            topic: "/with-schema",
            encoding: "protobuf",
            schemaName: "example.Message",
            schemaEncoding: "protobuf",
            schema: "AQI=",
            version: "1",
          },
        ],
      }),
    );

    const result = await api.topics("file-key");

    expect(result.metaData[0]).not.toHaveProperty("schema");
    expect(Array.from(result.metaData[1]?.schema ?? [])).toEqual([1, 2]);
  });

  it("fetches org and project roles in parallel, deduplicates within one setApiBaseInfo cycle, and refreshes on reopen", async () => {
    let resolveOrgRoles: ((value: { userRoles: [] }) => void) | undefined;
    let resolveProjectRoles: ((value: { userRoles: [] }) => void) | undefined;
    listUserRolesMock.mockImplementation(async ({ parent }: { parent?: string }) => {
      if (!parent) {
        return await new Promise<{ userRoles: [] }>((resolve) => {
          resolveOrgRoles = resolve;
        });
      }
      return await new Promise<{ userRoles: [] }>((resolve) => {
        resolveProjectRoles = resolve;
      });
    });

    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    const setBaseInfoPromise = api.setApiBaseInfo(completeBaseInfo);

    // Both org and project ListUserRoles RPCs should be in flight concurrently.
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);
    expect(resolveOrgRoles).toBeDefined();
    expect(resolveProjectRoles).toBeDefined();

    // Concurrent callers for the same org/project share the in-flight promises.
    const duplicateProjectPromise = api.listUserRoles({
      isProjectRole: true,
      baseInfo: completeBaseInfo,
    });
    const duplicateOrgPromise = api.listUserRoles({
      isProjectRole: false,
      baseInfo: completeBaseInfo,
    });
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);

    resolveOrgRoles?.({ userRoles: [] });
    resolveProjectRoles?.({ userRoles: [] });
    await Promise.all([setBaseInfoPromise, duplicateProjectPromise, duplicateOrgPromise]);

    // Subsequent calls within the same setApiBaseInfo cycle reuse the snapshot (0 extra RPCs).
    await api.listUserRoles({ isProjectRole: true });
    await api.listUserRoles({ isProjectRole: false });
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);

    // Updating the auth header invalidates the role snapshot.
    listUserRolesMock.mockResolvedValue({ userRoles: [] });
    api.setAuthHeader("Bearer next-token");
    await api.listUserRoles({ isProjectRole: false });
    expect(listUserRolesMock).toHaveBeenCalledTimes(3);
  });

  it("refreshes server permissions when reopening the same project after roles change", async () => {
    const allowRuleConfig = {
      userRoles: [
        {
          code: "PROJECT_ADMIN",
          policy: {
            statements: [
              {
                effect: Policy_Effect.ALLOW,
                actions: [EndpointDataplatformV1alph3.SetMomentCustomFieldRules],
              },
            ],
          },
        },
      ],
    };
    const revokedRuleConfig = {
      userRoles: [
        {
          code: "PROJECT_READER",
          policy: {
            statements: [
              {
                effect: Policy_Effect.ALLOW,
                actions: [],
              },
            ],
          },
        },
      ],
    };

    listUserRolesMock.mockResolvedValue(allowRuleConfig);
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    await api.setApiBaseInfo(completeBaseInfo);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(true);
    expect((await api.listUserRoles({ isProjectRole: true })).userRoles[0]?.code).toBe(
      "PROJECT_ADMIN",
    );
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);

    // Simulate server revoking permissions before the user reopens the same project.
    listUserRolesMock.mockResolvedValue(revokedRuleConfig);
    await api.setApiBaseInfo(completeBaseInfo);

    expect(listUserRolesMock).toHaveBeenCalledTimes(4);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);
    expect((await api.listUserRoles({ isProjectRole: true })).userRoles[0]?.code).toBe(
      "PROJECT_READER",
    );
    expect(listUserRolesMock).toHaveBeenCalledTimes(4);
  });

  it("does not indefinitely cache direct listUserRoles calls outside setApiBaseInfo", async () => {
    listUserRolesMock
      .mockResolvedValueOnce({ userRoles: [{ code: "ORGANIZATION_READER" }] })
      .mockResolvedValueOnce({ userRoles: [{ code: "ORGANIZATION_ADMIN" }] });

    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    expect((await api.listUserRoles({ isProjectRole: false })).userRoles[0]?.code).toBe(
      "ORGANIZATION_READER",
    );
    expect((await api.listUserRoles({ isProjectRole: false })).userRoles[0]?.code).toBe(
      "ORGANIZATION_ADMIN",
    );
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);
  });

  it("does not commit base info or permissions when commitAfter rejects", async () => {
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    await api.setApiBaseInfo(completeBaseInfo, { fetchPermissionList: false });

    listUserRolesMock.mockResolvedValue({
      userRoles: [
        {
          policy: {
            statements: [
              {
                effect: Policy_Effect.ALLOW,
                actions: [EndpointDataplatformV1alph3.SetMomentCustomFieldRules],
              },
            ],
          },
        },
      ],
    });

    let rejectCommit!: (error: Error) => void;
    const commitAfter = new Promise<void>((_resolve, reject) => {
      rejectCommit = reject;
    });
    const pending = api.setApiBaseInfo(
      { warehouseId: "warehouse-id", projectId: "project-b", recordId: "record-b" },
      { commitAfter },
    );

    // Permissions resolve first, but base info and permissions must wait for commitAfter.
    await Promise.resolve();
    await Promise.resolve();
    expect(api.getApiBaseInfo()).toEqual(completeBaseInfo);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);

    rejectCommit(new Error("project lookup failed"));
    await expect(pending).rejects.toThrow("project lookup failed");

    expect(api.getApiBaseInfo()).toEqual(completeBaseInfo);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);
  });

  it("prevents a late unguarded setApiBaseInfo call from overwriting a newer project", async () => {
    const projectA: ApiBaseInfo = {
      warehouseId: "warehouse-a",
      projectId: "project-a",
      recordId: "record-a",
    };
    const projectB: ApiBaseInfo = {
      warehouseId: "warehouse-b",
      projectId: "project-b",
      recordId: "record-b",
    };

    let resolveProjectARoles: ((value: unknown) => void) | undefined;
    listUserRolesMock.mockImplementation(async ({ parent }: { parent?: string }) => {
      if (parent === "warehouses/warehouse-a/projects/project-a") {
        return await new Promise((resolve) => {
          resolveProjectARoles = resolve;
        });
      }
      if (parent === "warehouses/warehouse-b/projects/project-b") {
        return {
          userRoles: [
            {
              code: "PROJECT_READER",
              policy: {
                statements: [{ effect: Policy_Effect.ALLOW, actions: [] }],
              },
            },
          ],
        };
      }
      return {
        userRoles: [
          {
            code: "ORGANIZATION_READER",
            policy: {
              statements: [{ effect: Policy_Effect.ALLOW, actions: [] }],
            },
          },
        ],
      };
    });

    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    // Call A starts first without an external isCurrent guard and stays slow.
    const updateA = api.setApiBaseInfo(projectA);
    // Call B starts second (also unguarded) and finishes before A.
    const updateB = api.setApiBaseInfo(projectB);

    await expect(updateB).resolves.toBe(true);
    expect(api.getApiBaseInfo()).toEqual(projectB);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);

    // A resolves late with elevated permissions; it must not overwrite B's base info or permissions.
    resolveProjectARoles?.({
      userRoles: [
        {
          code: "PROJECT_ADMIN",
          policy: {
            statements: [
              {
                effect: Policy_Effect.ALLOW,
                actions: [EndpointDataplatformV1alph3.SetMomentCustomFieldRules],
              },
            ],
          },
        },
      ],
    });
    await expect(updateA).resolves.toBe(false);

    expect(api.getApiBaseInfo()).toEqual(projectB);
    expect(api.canConfigureMomentCustomFieldRules()).toBe(false);
    expect((await api.listUserRoles({ isProjectRole: true })).userRoles[0]?.code).toBe(
      "PROJECT_READER",
    );
  });

  it("evicts failed listUserRoles requests from cache so retries succeed", async () => {
    listUserRolesMock
      .mockRejectedValueOnce(new Error("transient role error"))
      .mockResolvedValueOnce({ userRoles: [] });

    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    await expect(api.listUserRoles({ isProjectRole: false })).rejects.toThrow(
      "transient role error",
    );
    await expect(api.listUserRoles({ isProjectRole: false })).resolves.toEqual({ userRoles: [] });
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);
  });

  it("shares in-flight syncMedia even with force: true and refreshes only after settlement", async () => {
    const api = await createApi(completeBaseInfo);
    const callOrder: string[] = [];
    let resolveSync: ((value: Response) => void) | undefined;

    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/data/sync")) {
        callOrder.push("sync:start");
        return await new Promise<Response>((resolve) => {
          resolveSync = (response) => {
            callOrder.push("sync:end");
            resolve(response);
          };
        });
      }
      if (url.endsWith("/v1/data/getPlaylist")) {
        callOrder.push("playlist:start");
        return jsonResponse({ fileList: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const firstSync = api.syncMedia({ key: "record-key", force: true });
    // A concurrent force: true call while the first sync is still in flight must reuse it
    // instead of firing a second PATCH that could race with a 409 response.
    const concurrentForcedSync = api.syncMedia({ key: "record-key", force: true });
    const sharedSync = api.syncMedia({ key: "record-key" });
    const playlistPromise = api.getPlaylist("record-key");

    // Only one PATCH /v1/data/sync is sent, and getPlaylist has not started yet.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["sync:start"]);

    resolveSync?.(jsonResponse({}));
    const [, , , playlist] = await Promise.all([
      firstSync,
      concurrentForcedSync,
      sharedSync,
      playlistPromise,
    ]);

    expect(playlist).toEqual({ fileList: [] });
    expect(callOrder).toEqual(["sync:start", "sync:end", "playlist:start"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Calling syncMedia again with force: true AFTER settlement triggers a fresh sync request.
    const refreshedSync = api.syncMedia({ key: "record-key", force: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    resolveSync?.(jsonResponse({}));
    await refreshedSync;
  });

  it("evicts failed syncMedia requests from cache so subsequent calls retry", async () => {
    const api = await createApi(completeBaseInfo);
    fetchMock
      .mockRejectedValueOnce(new Error("sync network failure"))
      .mockResolvedValueOnce(jsonResponse({}));

    await expect(api.syncMedia({ key: "record-key" })).rejects.toThrow("sync network failure");
    await expect(api.syncMedia({ key: "record-key" })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("exposes a monotonic apiBaseInfoGeneration across setApiBaseInfo and setAuthHeader changes", async () => {
    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );

    expect(api.getApiBaseInfoGeneration()).toBe(0);

    const firstCommit = api.setApiBaseInfo(completeBaseInfo);
    expect(api.getApiBaseInfoGeneration()).toBe(1);
    await expect(firstCommit).resolves.toBe(true);

    await expect(
      api.setApiBaseInfo(
        { warehouseId: "warehouse-2", projectId: "project-2" },
        { fetchPermissionList: false },
      ),
    ).resolves.toBe(true);
    expect(api.getApiBaseInfoGeneration()).toBe(2);

    api.setAuthHeader("Bearer next-token");
    expect(api.getApiBaseInfoGeneration()).toBe(3);
  });
});

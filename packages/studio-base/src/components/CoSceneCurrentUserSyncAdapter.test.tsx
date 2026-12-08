/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { render, waitFor } from "@testing-library/react";

import { CoSceneCurrentUserSyncAdapter } from "@foxglove/studio-base/components/CoSceneCurrentUserSyncAdapter";
import { useConsoleApi } from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import {
  OrganizationRoleEnum,
  OrganizationRoleWeight,
  ProjectRoleEnum,
  ProjectRoleWeight,
  useCurrentUser,
  type UserStore,
} from "@foxglove/studio-base/context/CoSceneCurrentUserContext";
import { useCoreData, type CoreDataStore } from "@foxglove/studio-base/context/CoreDataContext";
import CoSceneConsoleApi from "@foxglove/studio-base/services/api/CoSceneConsoleApi";
import { getPromiseClient } from "@foxglove/studio-base/util/coscene";

jest.mock("@foxglove/studio-base/context/CoSceneConsoleApiContext", () => ({
  useConsoleApi: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoSceneCurrentUserContext", () => ({
  ...jest.requireActual("@foxglove/studio-base/context/CoSceneCurrentUserContext"),
  useCurrentUser: jest.fn(),
}));
jest.mock("@foxglove/studio-base/context/CoreDataContext", () => ({
  useCoreData: jest.fn(),
}));
jest.mock("@foxglove/studio-base/util/coscene", () => ({
  ...jest.requireActual("@foxglove/studio-base/util/coscene"),
  getPromiseClient: jest.fn(),
}));

const mockGetPromiseClient = getPromiseClient as jest.MockedFunction<typeof getPromiseClient>;

describe("CoSceneCurrentUserSyncAdapter", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("reuses deduplicated parallel ListUserRoles calls from setApiBaseInfo without extra RPCs", async () => {
    const listUserRolesMock = jest.fn(async ({ parent }: { parent?: string }) => ({
      userRoles: [
        {
          code: parent ? ProjectRoleEnum.PROJECT_ADMIN : OrganizationRoleEnum.ORGANIZATION_ADMIN,
        },
      ],
    }));
    mockGetPromiseClient.mockReturnValue({
      listUserRoles: listUserRolesMock,
    } as never);

    const api = new CoSceneConsoleApi(
      "https://console.example.com",
      "https://bff.example.com",
      "Bearer test-token",
    );
    const externalInitConfig = {
      warehouseId: "warehouse-1",
      projectId: "project-1",
      recordId: "record-1",
    };

    // Simulate CoreDataSyncAdapter calling setApiBaseInfo first (2 parallel RPCs: org + project).
    await api.setApiBaseInfo(externalInitConfig);
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);

    const setRole = jest.fn();
    const setUser = jest.fn();
    const userStore = {
      loginStatus: "notLogin",
      user: { userId: "user-1" },
      setRole,
      setUser,
    } as unknown as UserStore;

    jest.mocked(useConsoleApi).mockReturnValue(api);
    jest.mocked(useCurrentUser).mockImplementation((selector) => selector(userStore));
    jest
      .mocked(useCoreData)
      .mockImplementation((selector) => selector({ externalInitConfig } as CoreDataStore));

    render(<CoSceneCurrentUserSyncAdapter />);

    await waitFor(() => {
      expect(setRole).toHaveBeenCalledWith(
        OrganizationRoleWeight[OrganizationRoleEnum.ORGANIZATION_ADMIN],
        ProjectRoleWeight[ProjectRoleEnum.PROJECT_ADMIN],
      );
    });

    // Total ListUserRoles RPCs across setApiBaseInfo + CoSceneCurrentUserSyncAdapter remains 2.
    expect(listUserRolesMock).toHaveBeenCalledTimes(2);
  });

  it("ignores late role responses from a previous project after switching to a newer project", async () => {
    let resolveProjectA: ((value: unknown) => void) | undefined;
    const listUserRoles = jest.fn(
      async ({
        isProjectRole,
        baseInfo,
      }: {
        isProjectRole: boolean;
        baseInfo?: { projectId?: string };
      }) => {
        if (baseInfo?.projectId === "project-a") {
          return await new Promise((resolve) => {
            if (isProjectRole) {
              resolveProjectA = resolve;
            } else {
              resolve({ userRoles: [{ code: OrganizationRoleEnum.ORGANIZATION_ADMIN }] });
            }
          });
        }
        return {
          userRoles: [
            {
              code: isProjectRole
                ? ProjectRoleEnum.PROJECT_READER
                : OrganizationRoleEnum.ORGANIZATION_READER,
            },
          ],
        };
      },
    );

    const setRole = jest.fn();
    const setUser = jest.fn();
    const userStore = {
      loginStatus: "notLogin",
      user: { userId: "user-1" },
      setRole,
      setUser,
    } as unknown as UserStore;

    let externalInitConfig = {
      warehouseId: "warehouse-1",
      projectId: "project-a",
      recordId: "record-a",
    };

    jest.mocked(useConsoleApi).mockReturnValue({ listUserRoles } as unknown as CoSceneConsoleApi);
    jest.mocked(useCurrentUser).mockImplementation((selector) => selector(userStore));
    jest
      .mocked(useCoreData)
      .mockImplementation((selector) => selector({ externalInitConfig } as CoreDataStore));

    const { rerender } = render(<CoSceneCurrentUserSyncAdapter />);
    await waitFor(() => {
      expect(resolveProjectA).toBeDefined();
    });
    expect(setRole).not.toHaveBeenCalled();

    // Switch to project B before project A resolves; project B finishes first.
    externalInitConfig = {
      warehouseId: "warehouse-1",
      projectId: "project-b",
      recordId: "record-b",
    };
    rerender(<CoSceneCurrentUserSyncAdapter />);

    await waitFor(() => {
      expect(setRole).toHaveBeenCalledTimes(1);
    });
    expect(setRole).toHaveBeenLastCalledWith(
      OrganizationRoleWeight[OrganizationRoleEnum.ORGANIZATION_READER],
      ProjectRoleWeight[ProjectRoleEnum.PROJECT_READER],
    );

    // Late resolution from project A must not overwrite project B's role weights.
    resolveProjectA?.({ userRoles: [{ code: ProjectRoleEnum.PROJECT_ADMIN }] });
    await Promise.resolve();
    await Promise.resolve();

    expect(setRole).toHaveBeenCalledTimes(1);
    expect(setRole).toHaveBeenLastCalledWith(
      OrganizationRoleWeight[OrganizationRoleEnum.ORGANIZATION_READER],
      ProjectRoleWeight[ProjectRoleEnum.PROJECT_READER],
    );
  });
});

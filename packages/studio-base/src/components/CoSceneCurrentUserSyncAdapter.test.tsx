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
});

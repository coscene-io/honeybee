/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import { UserSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha1/resources/user_pb";
import {
  CustomFieldValueSchema,
  UserValueSchema,
} from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha3/common/custom_field_pb";
import { act, render, screen, waitFor } from "@testing-library/react";

import CoSceneConsoleApiContext from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import {
  ConvertCustomFieldValue,
  createFieldUserCache,
  FieldUserCacheContext,
} from "./convertCustomFieldValue";

function UserFieldPreview({
  consoleApi,
  ids,
  cache,
}: {
  consoleApi: React.ContextType<typeof CoSceneConsoleApiContext>;
  ids: string[];
  cache?: ReturnType<typeof createFieldUserCache>;
}): React.JSX.Element {
  const customFieldValue = create(CustomFieldValueSchema, {
    value: {
      case: "user",
      value: create(UserValueSchema, { ids }),
    },
  });
  return (
    <ThemeProvider isDark>
      <CoSceneConsoleApiContext.Provider value={consoleApi}>
        <div data-testid="field-root">
          <FieldUserCacheContext.Provider value={cache}>
            <ConvertCustomFieldValue customFieldValue={customFieldValue} />
          </FieldUserCacheContext.Provider>
        </div>
      </CoSceneConsoleApiContext.Provider>
    </ThemeProvider>
  );
}

describe("ConvertCustomFieldValue", () => {
  it("reserves avatar height before load and renders cached users synchronously on remount", async () => {
    const batchGetUsers = jest.fn().mockResolvedValue({
      users: [create(UserSchema, { name: "users/amy", nickname: "Amy" })],
    });
    const consoleApi = { batchGetUsers } as unknown as React.ContextType<
      typeof CoSceneConsoleApiContext
    >;

    const cache = createFieldUserCache();
    const { unmount } = render(
      <UserFieldPreview consoleApi={consoleApi} cache={cache} ids={["amy"]} />,
    );
    const container = screen.getByTestId("field-root").firstElementChild as HTMLElement;
    expect(container.style.minHeight).toBe("24px");

    await waitFor(() => {
      expect(screen.getByText("Amy")).toBeTruthy();
    });
    expect(batchGetUsers).toHaveBeenCalledTimes(1);
    expect(batchGetUsers).toHaveBeenCalledWith(["users/amy"]);

    unmount();

    render(<UserFieldPreview consoleApi={consoleApi} cache={cache} ids={["amy"]} />);
    expect(screen.getByText("Amy")).toBeTruthy();
    expect(batchGetUsers).toHaveBeenCalledTimes(1);
  });
  it("retries an omitted user on remount and refreshes names in a new dataset", async () => {
    const user = (nickname: string) => create(UserSchema, { name: "users/amy", nickname });
    const batchGetUsers = jest
      .fn()
      .mockResolvedValueOnce({ users: [] })
      .mockResolvedValueOnce({ users: [user("Amy")] })
      .mockResolvedValueOnce({ users: [user("Amy Updated")] });
    const consoleApi = { batchGetUsers } as unknown as React.ContextType<
      typeof CoSceneConsoleApiContext
    >;
    const cache = createFieldUserCache();
    const field = <UserFieldPreview consoleApi={consoleApi} cache={cache} ids={["amy"]} />;
    const first = render(field);
    await act(async () => {});
    first.unmount();
    const { rerender } = render(field);
    expect(await screen.findByText("Amy")).toBeTruthy();
    rerender(
      <UserFieldPreview consoleApi={consoleApi} cache={createFieldUserCache()} ids={["amy"]} />,
    );
    expect(screen.queryByText("Amy")).toBeNull();
    expect(await screen.findByText("Amy Updated")).toBeTruthy();
    expect(batchGetUsers).toHaveBeenCalledTimes(3);
  });
});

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
import { render, screen, waitFor } from "@testing-library/react";

import CoSceneConsoleApiContext from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import { ConvertCustomFieldValue } from "./convertCustomFieldValue";

function UserFieldPreview({
  consoleApi,
  ids,
}: {
  consoleApi: React.ContextType<typeof CoSceneConsoleApiContext>;
  ids: string[];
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
          <ConvertCustomFieldValue customFieldValue={customFieldValue} />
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

    const { unmount } = render(<UserFieldPreview consoleApi={consoleApi} ids={["amy"]} />);
    const container = screen.getByTestId("field-root").firstElementChild as HTMLElement;
    expect(container.style.minHeight).toBe("24px");

    await waitFor(() => {
      expect(screen.getByText("Amy")).toBeTruthy();
    });
    expect(batchGetUsers).toHaveBeenCalledTimes(1);
    expect(batchGetUsers).toHaveBeenCalledWith(["users/amy"]);

    unmount();

    render(<UserFieldPreview consoleApi={consoleApi} ids={["amy"]} />);
    expect(screen.getByText("Amy")).toBeTruthy();
    expect(batchGetUsers).toHaveBeenCalledTimes(1);
  });
});

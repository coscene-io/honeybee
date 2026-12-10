/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";

import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import { useCoreData } from "@foxglove/studio-base/context/CoreDataContext";
import PlayerSelectionContext from "@foxglove/studio-base/context/PlayerSelectionContext";
import CoreDataProvider from "@foxglove/studio-base/providers/CoreDataProvider";
import { makeMockAppConfiguration } from "@foxglove/studio-base/util/makeMockAppConfiguration";

import { ReadAheadDuration } from "./settings";

function LegacyRemoteSource({ id }: { id: string }): ReactNull {
  const setDataSource = useCoreData((state) => state.setDataSource);
  useLayoutEffect(() => {
    setDataSource({ id, type: "connection" });
  }, [id, setDataSource]);
  return ReactNull;
}

it.each(["mcap-remote-file", "ros1-remote-bagfile"])(
  "uses the remote default and supports reloading the legacy %s source",
  async (id) => {
    const reload = jest.fn(async () => {});
    render(
      <AppConfigurationContext.Provider value={makeMockAppConfiguration()}>
        <PlayerSelectionContext.Provider
          value={{
            selectedSource: {
              id: "remote-file",
              displayName: "Remote",
              type: "connection",
              initialize: jest.fn(),
            },
            availableSources: [],
            recentSources: [],
            selectSource: jest.fn(),
            selectRecent: jest.fn(),
            reloadCurrentSource: reload,
          }}
        >
          <CoreDataProvider>
            <LegacyRemoteSource id={id} />
            <ReadAheadDuration />
          </CoreDataProvider>
        </PlayerSelectionContext.Provider>
      </AppConfigurationContext.Provider>,
    );
    const input = screen.getByRole("spinbutton");
    expect(input.getAttribute("placeholder")).toBe("10");
    fireEvent.change(input, { target: { value: "4" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Refresh now"));
    });
    expect(reload).toHaveBeenCalledTimes(1);
  },
);

/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { useForm } from "react-hook-form";

import MockMessagePipelineProvider from "@foxglove/studio-base/components/MessagePipeline/MockMessagePipelineProvider";
import AppConfigurationContext from "@foxglove/studio-base/context/AppConfigurationContext";
import { usePlaylist } from "@foxglove/studio-base/context/CoScenePlaylistContext";
import { useEvents } from "@foxglove/studio-base/context/EventsContext";
import CoScenePlaylistProvider from "@foxglove/studio-base/providers/CoScenePlaylistProvider";
import EventsProvider from "@foxglove/studio-base/providers/EventsProvider";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";
import { makeMockAppConfiguration } from "@foxglove/studio-base/util/makeMockAppConfiguration";

import { EventForm } from "./EventForm";
import { useDefaultEventForm } from "../hooks";

function Form() {
  const form = useForm({ defaultValues: useDefaultEventForm() });
  return <EventForm form={form} />;
}

function CreateForm({ records }: { records: string[] }) {
  const setBagFiles = usePlaylist((store) => store.setBagFiles);
  const setEventMarks = useEvents((store) => store.setEventMarks);
  const hasMark = useEvents((store) => store.eventMarks.length > 0);
  useEffect(() => {
    const time = { sec: 1, nsec: 0 };
    setBagFiles({
      loading: false,
      value: records.map((recordDisplayName, index) => ({
        name: `${recordDisplayName}/files/${index}`,
        displayName: `File ${index}`,
        recordDisplayName,
        mediaStatues: "OK",
        startTime: time,
        endTime: time,
      })),
    });
    setEventMarks([{ time, key: "start", position: 0 }]);
  }, [records, setBagFiles, setEventMarks]);
  return hasMark ? <Form /> : ReactNull;
}

function renderForm(records: string[]) {
  render(
    <ThemeProvider isDark={false}>
      <AppConfigurationContext.Provider value={makeMockAppConfiguration()}>
        <MockMessagePipelineProvider>
          <EventsProvider>
            <CoScenePlaylistProvider>
              <CreateForm records={records} />
            </CoScenePlaylistProvider>
          </EventsProvider>
        </MockMessagePipelineProvider>
      </AppConfigurationContext.Provider>
    </ThemeProvider>,
  );
}

it.each([{ records: [] }, { records: ["A"] }, { records: ["A", "A"] }])(
  "hides the record field when the matching files belong to at most one record ($records)",
  ({ records }) => {
    renderForm(records);
    expect(screen.getByRole("textbox", { name: /Name/ })).toBeTruthy();
    expect(screen.queryByText("Record")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  },
);

it("allows switching between matching records", () => {
  renderForm(["A", "B"]);
  expect(screen.getByText("Record")).toBeTruthy();
  const selector = screen.getByRole("combobox");
  expect(selector.textContent).toBe("A");
  fireEvent.mouseDown(selector);
  fireEvent.click(screen.getByRole("option", { name: "B" }));
  expect(selector.textContent).toBe("B");
});

/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  return render(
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

it("adds, replaces and removes an image below the description", async () => {
  const { container } = renderForm([]);
  const description = screen.getByRole<HTMLInputElement>("textbox", { name: "Description" });
  const addImage = screen.getByRole("button", { name: "Add image" });
  expect(
    description.compareDocumentPosition(addImage) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.queryByText("Photo")).toBeNull();
  fireEvent.change(description, { target: { value: "Moment details" } });

  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const openPicker = jest.spyOn(input, "click");
  fireEvent.click(addImage);
  expect(openPicker).toHaveBeenCalledTimes(1);
  fireEvent.change(input, {
    target: { files: [new File(["one"], "one.png", { type: "image/png" })] },
  });
  const preview = await screen.findByRole("img", { name: "Photo" });
  const firstImage = preview.getAttribute("src");
  expect(firstImage).toMatch(/^data:image\/png;base64,/);

  fireEvent.click(screen.getByRole("button", { name: "Replace image" }));
  expect(openPicker).toHaveBeenCalledTimes(2);
  fireEvent.change(input, {
    target: { files: [new File(["two"], "two.png", { type: "image/png" })] },
  });
  await waitFor(() => {
    expect(preview.getAttribute("src")).not.toBe(firstImage);
  });
  fireEvent.click(screen.getByRole("button", { name: "Remove image" }));
  expect(screen.queryByRole("img", { name: "Photo" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add image" })).toBeTruthy();
  expect(description.value).toBe("Moment details");
});

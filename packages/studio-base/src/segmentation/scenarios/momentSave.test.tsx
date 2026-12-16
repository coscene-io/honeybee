/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { create } from "@bufbuild/protobuf";
import type { Event } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/event_pb";
import { RecordSchema } from "@coscene-io/cosceneapis-es-v2/coscene/dataplatform/v1alpha2/resources/record_pb";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useContext, useEffect } from "react";
import { toast } from "react-hot-toast";

import { CreateEventContainer } from "@foxglove/studio-base/components/Events/CreateEventContainer";
import MockMessagePipelineProvider from "@foxglove/studio-base/components/MessagePipeline/MockMessagePipelineProvider";
import CoSceneConsoleApiContext from "@foxglove/studio-base/context/CoSceneConsoleApiContext";
import { CoreDataContext } from "@foxglove/studio-base/context/CoreDataContext";
import { useEvents } from "@foxglove/studio-base/context/EventsContext";
import { useWorkspaceSlot } from "@foxglove/studio-base/context/WorkspaceSlots";
import CoScenePlaylistProvider from "@foxglove/studio-base/providers/CoScenePlaylistProvider";
import CoreDataProvider from "@foxglove/studio-base/providers/CoreDataProvider";
import EventsProvider from "@foxglove/studio-base/providers/EventsProvider";
import ThemeProvider from "@foxglove/studio-base/theme/ThemeProvider";

import { fixture } from "./fixtures/canvas";
import { ActiveMomentReference } from "../components/ActiveMomentReference";
import { encodeSpatialReference, parseSpatialReference } from "../components/MomentReferencePicker";
import { MomentReferenceSaveDialog } from "../components/MomentReferenceSaveDialog";
import { momentReferenceIssues } from "../momentReferences";
import { installSegmentationTestHost, render, testHost } from "../testing/host";
import { createMockSegmentationRuntime } from "../testing/mockRuntime";
import { setMockControls } from "../testing/mockService";
import { allowSlowRunner } from "../testing/slowRunner";

allowSlowRunner();

installSegmentationTestHost();

const RECORD = "record-1";
const UNSUBMITTED = "The referenced target is not submitted yet";

const createEvent = jest.fn(async ({ event }: { event: Event }) => event);
const api = {
  createEvent,
  createTask: Object.assign(jest.fn(), { permission: () => false }),
  getBaseUrl: () => "https://api.test",
} as unknown as NonNullable<React.ContextType<typeof CoSceneConsoleApiContext>>;
const onClose = jest.fn();

function MomentForm(): React.JSX.Element | undefined {
  const core = useContext(CoreDataContext)!;
  const setEventMarks = useEvents((store) => store.setEventMarks);
  const hasMark = useEvents((store) => store.eventMarks.length > 0);
  useWorkspaceSlot("momentValueAdornments", "segmentation", ActiveMomentReference);
  useEffect(() => {
    core.getState().setRecord({ loading: false, value: create(RecordSchema, { name: RECORD }) });
    setEventMarks([{ key: "start", time: { sec: 1, nsec: 0 }, position: 0 }]);
  }, [core, setEventMarks]);
  return hasMark ? <CreateEventContainer onClose={onClose} /> : undefined;
}

async function setup() {
  const runtime = createMockSegmentationRuntime(fixture());
  setMockControls(runtime.service, { delayMs: 0 });
  await runtime.initialize();
  testHost().session.setState({ runtime, open: true });
  const store = runtime.store.getState();
  const classId = store.addClass("New class");
  const instanceId = store.addInstance(classId, "New instance");
  render(
    <ThemeProvider isDark={false}>
      <MockMessagePipelineProvider>
        <CoSceneConsoleApiContext.Provider value={api}>
          <CoreDataProvider>
            <EventsProvider>
              <CoScenePlaylistProvider>
                <MomentForm />
                <MomentReferenceSaveDialog slotId="segmentation" />
              </CoScenePlaylistProvider>
            </EventsProvider>
          </CoreDataProvider>
        </CoSceneConsoleApiContext.Provider>
      </MockMessagePipelineProvider>
    </ThemeProvider>,
  );
  fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), {
    target: { value: "My moment" },
  });
  fireEvent.change(screen.getByPlaceholderText("Attribute Key"), { target: { value: "target" } });
  return { runtime, instanceId };
}

function pick(option: string) {
  fireEvent.click(screen.getByRole("button", { name: "Reference a spatial class or instance" }));
  const select = screen.getByRole("combobox", { name: "Choose a class or instance" });
  const { value } = within(select).getByRole<HTMLOptionElement>("option", { name: option });
  fireEvent.change(select, { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Insert reference" }));
}

const saveMoment = async () => {
  await act(async () => {
    fireEvent.click(document.getElementById("create-moment")!);
  });
};

const attributeValue = () =>
  screen.getAllByPlaceholderText<HTMLInputElement>("Attribute Value")[0]!.value;

beforeEach(() => {
  createEvent.mockClear();
  onClose.mockClear();
  jest.spyOn(toast, "success").mockImplementation(() => "success");
  jest.spyOn(toast, "error").mockImplementation(() => "error");
});

describe("saving a moment that references unsubmitted annotations", () => {
  it("submits the annotations, then saves the moment", async () => {
    const { runtime, instanceId } = await setup();
    pick("New class New instance (not submitted)");
    await saveMoment();
    expect(await screen.findByText(UNSUBMITTED)).toBeTruthy();
    expect(createEvent).not.toHaveBeenCalled();

    const order: string[] = [];
    const submit = runtime.service.submit.bind(runtime.service);
    jest.spyOn(runtime.service, "submit").mockImplementation(async (request) => {
      const result = await submit(request);
      order.push("annotations");
      return result;
    });
    createEvent.mockImplementationOnce(async ({ event }) => {
      order.push("moment");
      return event;
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit and save" }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(order).toEqual(["annotations", "moment"]);
    const saved = createEvent.mock.calls[0]![0].event.customizedFields.target!;
    expect(parseSpatialReference(saved)?.targetId).toBe(instanceId);
    expect(
      runtime.store.getState().persistedTargets?.instances.some((item) => item.id === instanceId),
    ).toBe(true);
    runtime.dispose();
  });

  it("keeps the form and saves no moment when submitting fails; a retry completes it", async () => {
    const { runtime } = await setup();
    pick("New class (not submitted)");
    const reference = attributeValue();
    await saveMoment();
    setMockControls(runtime.service, { failNext: true });
    fireEvent.click(await screen.findByRole("button", { name: "Submit and save" }));
    const alert = await screen.findByRole("alert");
    const reason = runtime.store.getState().submissionQueue[0]!.error!;
    expect(reason.length).toBeGreaterThan(0);
    expect(alert.textContent).toContain(reason);
    expect(createEvent).not.toHaveBeenCalled();

    // Back to the form: nothing typed is lost, and saving again asks again.
    fireEvent.click(
      within(screen.getByRole("dialog", { name: UNSUBMITTED })).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => {
      expect(document.getElementById("create-moment")).toHaveProperty("disabled", false);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /Name/ }).value).toBe("My moment");
    expect(attributeValue()).toBe(reference);
    await saveMoment();
    fireEvent.click(await screen.findByRole("button", { name: "Submit and save" }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(createEvent).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it("refuses a reference whose target was discarded before it was submitted", async () => {
    const { runtime } = await setup();
    pick("New class (not submitted)");
    act(() => {
      runtime.store.getState().revertStaging();
    });
    await saveMoment();
    expect(await screen.findByText("The referenced target no longer exists")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Submit and save" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back to moment" }));
    });
    expect(createEvent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it("saves at once when the target is already on the server", async () => {
    const { runtime } = await setup();
    pick("Person");
    await saveMoment();
    await waitFor(() => {
      expect(createEvent).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(UNSUBMITTED)).toBeNull();
    // Other staged work is the user's to submit.
    expect(runtime.store.getState().stagedOperations.length).toBeGreaterThan(0);
    runtime.dispose();
  });

  it("leaves references the moment already has alone, and does not trust a lost unsubmitted one", async () => {
    const runtime = createMockSegmentationRuntime(fixture());
    setMockControls(runtime.service, { delayMs: 0 });
    await runtime.initialize();
    testHost().session.setState({ runtime });
    const gone = encodeSpatialReference(RECORD, "class", "deleted-long-ago");
    const none = { unsubmitted: [], missing: [] };
    expect(momentReferenceIssues(testHost(), [gone, "plain"], [gone])).toEqual(none);
    expect(momentReferenceIssues(testHost(), [gone], [])).toEqual({ ...none, missing: [gone] });

    const elsewhere = encodeSpatialReference("record-2", "class", "some-class");
    expect(momentReferenceIssues(testHost(), [elsewhere], [])).toEqual(none);
    testHost().session.setState({ unsubmittedReferences: new Set([elsewhere]) });
    expect(momentReferenceIssues(testHost(), [elsewhere], [])).toEqual({
      ...none,
      missing: [elsewhere],
    });
    runtime.dispose();
  });
});

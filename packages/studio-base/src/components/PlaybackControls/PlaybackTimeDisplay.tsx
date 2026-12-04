// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
//
// This file incorporates work covered by the following copyright and
// permission notice:
//
//   Copyright 2018-2021 Cruise LLC
//
//   This source code is licensed under the Apache License, Version 2.0,
//   found at http://www.apache.org/licenses/LICENSE-2.0
//   You may not use this file except in compliance with the License.

import { useCallback } from "react";

import { Time } from "@foxglove/rostime";
import { AppSetting } from "@foxglove/studio-base/AppSetting";
import {
  MessagePipelineContext,
  useMessagePipeline,
  useMessagePipelineGetter,
  useMessagePipelineSubscribe,
} from "@foxglove/studio-base/components/MessagePipeline";
import { usePlaybackTimeFormat } from "@foxglove/studio-base/hooks";
import { useAppConfigurationValue } from "@foxglove/studio-base/hooks/useAppConfigurationValue";

import { UnconnectedPlaybackTimeDisplay } from "./UnconnectedPlaybackTimeDisplay";

type Props = {
  compact?: boolean;
  onSeek: (seekTo: Time) => void;
  onPause: () => void;
};

const selectIsPlaying = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.isPlaying;
const selectStartTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.startTime;
const selectEndTime = (ctx: MessagePipelineContext) => ctx.playerState.activeData?.endTime;
const selectHasCurrentTime = (ctx: MessagePipelineContext) =>
  ctx.playerState.activeData?.currentTime != undefined;
const selectPlayerId = (ctx: MessagePipelineContext) => ctx.playerState.playerId;

function PlaybackTimeDisplay(props: Props): React.JSX.Element {
  const [timezone] = useAppConfigurationValue<string>(AppSetting.TIMEZONE);

  const isPlaying = useMessagePipeline(selectIsPlaying);
  const startTime = useMessagePipeline(selectStartTime);
  const endTime = useMessagePipeline(selectEndTime);
  const hasCurrentTime = useMessagePipeline(selectHasCurrentTime);
  const playerId = useMessagePipeline(selectPlayerId);
  const getMessagePipeline = useMessagePipelineGetter();
  const subscribeMessagePipeline = useMessagePipelineSubscribe();
  const appTimeFormat = usePlaybackTimeFormat();

  const getCurrentTime = useCallback(
    () => getMessagePipeline().playerState.activeData?.currentTime,
    [getMessagePipeline],
  );

  const subscribeCurrentTime = useCallback(
    (listener: (time: Time | undefined) => void) => {
      let lastTime = getMessagePipeline().playerState.activeData?.currentTime;
      return subscribeMessagePipeline((ctx) => {
        const nextTime = ctx.playerState.activeData?.currentTime;
        if (nextTime !== lastTime) {
          lastTime = nextTime;
          listener(nextTime);
        }
      });
    },
    [getMessagePipeline, subscribeMessagePipeline],
  );

  return (
    <UnconnectedPlaybackTimeDisplay
      key={playerId}
      compact={props.compact}
      appTimeFormat={appTimeFormat}
      hasCurrentTime={hasCurrentTime}
      getCurrentTime={getCurrentTime}
      subscribeCurrentTime={subscribeCurrentTime}
      startTime={startTime}
      endTime={endTime}
      onSeek={props.onSeek}
      onPause={props.onPause}
      isPlaying={isPlaying ?? false}
      timezone={timezone}
    />
  );
}

export default React.memo(PlaybackTimeDisplay);

// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TypeOptions } from "i18next";

export const keybindings: Partial<TypeOptions["resources"]["keybindings"]> = {
  numpadKey: "小键盘 {{digit}}",

  playPause: "播放 / 暂停",
  stepBackward: "后退一步",
  stepForward: "前进一步",
  seekToStart: "跳到开头",
  speedDown: "减慢播放速度",
  speedUp: "加快播放速度",
  createMoment: "标记一刻",
  selectPreviousMoment: "选中上一个一刻",
  selectNextMoment: "选中下一个一刻",
  seekToMoment: "跳到选中的一刻",
  setMomentStart: "把一刻的开始设到播放头",
  setMomentEnd: "把一刻的结束设到播放头",
  deleteMoment: "删除选中的一刻",
  timelineZoomIn: "放大时间轴",
  timelineZoomOut: "缩小时间轴",
  timelineZoomFit: "时间轴适应全长",
  toggleLeftSidebar: "显示 / 隐藏左侧栏",
  toggleRightSidebar: "显示 / 隐藏右侧栏",
  openFile: "打开本地文件",
  openConnection: "打开连接",
  openRemoteFile: "打开远程文件",
  selectAllPanels: "选中全部面板",
  panelQuickActions: "面板快捷操作（按住）",
  clearPanelSelection: "取消面板多选",
  exitFullscreen: "退出全屏",
  plotZoomY: "Plot：只缩放 Y 轴（按住）",
  plotZoomXY: "Plot：同时缩放两个轴（按住）",
  togglePerspective: "3D：切换透视",
};

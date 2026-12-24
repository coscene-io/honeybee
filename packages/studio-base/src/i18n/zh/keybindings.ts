// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import type { TypeOptions } from "i18next";

export const keybindings: Partial<TypeOptions["resources"]["keybindings"]> = {
  numpadKey: "小键盘 {{digit}}",

  settingsDescription: "修改空间标注快捷键的按键。改动只保存在这个浏览器里，不会写进布局。",
  searchShortcuts: "按名称或按键搜索",
  resetAll: "全部恢复默认",
  readOnlyCategory: "仅供查看，这一版还不能修改这些快捷键。",
  noShortcuts: "未设置",
  noMatches: "没有匹配的快捷键。",
  modified: "已修改",
  addKey: "添加按键",
  pressKeys: "请按下新的按键…（Esc 取消）",
  removeKey: "移除 {{key}}",
  clearKeys: "移除全部按键",
  resetCommand: "恢复默认",
  ignoredEntries_one: "有 {{count}} 条已保存的快捷键改动无法识别，已忽略。",
  ignoredEntries_other: "有 {{count}} 条已保存的快捷键改动无法识别，已忽略。",
  reservedKey: "{{key}} 属于应用菜单，不能在这里使用。",
  conflictBlocking: "{{key}} 已被「{{other}}」在同一场景使用。请先在那里移除，或换一个按键。",
  conflictWins: "{{key}} 也绑定了「{{other}}」；在这里「{{command}}」优先。",
  conflictLoses: "{{key}} 也绑定了「{{other}}」，两者都适用时由它优先。",
  conflictMarker: "与「{{other}}」冲突",
  customize: "自定义…",
  noEditableShortcuts: "这条记录可以标注时，空间标注的快捷键会出现在这里。",
  categorySegmentation: "空间标注",
  categoryPlayback: "播放",
  categoryMoments: "一刻",
  categoryTimeline: "时间轴",
  categoryLayout: "布局与文件",
  categoryPanels: "面板",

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

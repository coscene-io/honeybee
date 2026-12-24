// SPDX-FileCopyrightText: Copyright (C) 2022-2024 Shanghai coScene Information Technology Co., Ltd.<hi@coscene.io>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { TypeOptions } from "i18next";

export const appSettings: Partial<TypeOptions["resources"]["appSettings"]> = {
  about: "关于",
  advanced: "高级",
  askEachTime: "每次询问",
  colorScheme: "配色方案",
  dark: "暗色",
  debugModeDescription: "启用调试 coScene 的面板和功能",
  desktopApp: "桌面应用",
  displayTimestampsIn: "显示时间戳在",
  experimentalFeatures: "实验性功能",
  experimentalFeaturesDescription: "这些功能不稳定，不建议日常使用。",
  extensions: "扩展",
  followSystem: "跟随系统",
  general: "通用",
  keyboardShortcuts: "快捷键",
  language: "语言",
  layoutDebugging: "布局调试",
  layoutDebuggingDescription: "显示用于开发和调试布局存储的额外控件。",
  light: "亮色",
  newAppMenu: "启用统一导航",
  newAppMenuDescription: "显示新的菜单和导航。",
  noExperimentalFeatures: "目前没有实验性的功能。",
  openLinksIn: "打开链接",
  privacy: "隐私",
  privacyDescription: "更改将在下次启动 CoScene Studio 时生效。",
  ros: "ROS",
  sendAnonymizedCrashReports: "发送匿名崩溃报告",
  sendAnonymizedUsageData: "发送匿名使用数据以帮助我们改进 CoScene Studio",
  settings: "设置",
  dateTime: "日期时间",
  unixTime: "Unix 时间戳",
  relativeTime: "相对时间（从回放起点）",
  timestampFormat: "时间戳格式",
  webApp: "网页应用",
  contact: "联系我们",
  legal: "法律",
  licenseTerms: "许可证条款",
  privacyPolicy: "隐私政策",
  termsOfService: "服务条款",
  security: "安全",
  updates: "自动更新",
  automaticallyInstallUpdates: "自动安装更新",
  tfCompatibilityMode: "TF 兼容模式",
  on: "开",
  off: "关",
  tfCompatibilityModeHelp:
    "启用此模式后，坐标系名称将删除 '/' 前缀，以兼容 tf2 的坐标系名称。 <Link>详细信息</Link>",
  inactivityTimeout: "实时可视化自动断连时长",
  inactivityTimeoutDescription: "设置实时可视化在页面无操作后的自动断连时长",
  seconds: "秒",
  minutes: "分钟",
  neverDisconnect: "永不断连",
  retentionWindowMs: "实时可视化缓存时长",
  noCache: "不缓存",
  retentionWindowNextEffectiveNotice: "设置已更新，将在下次连接时生效 <Link>立即重连</Link>",
  retentionWindowDescription: "缓存指定时间长度的数据，用于回放已播的实时数据",
  requestWindow: "数据平台单次请求时长（秒）",
  requestWindowDescription:
    "控制每次从数据平台拉取的时间范围。值越大请求更少但跳转响应更慢，值越小相反。",
  requestWindowNextEffectiveNotice: "设置已更新，将在下一次可视化时生效 <Link>立即刷新</Link>",
  readAheadDuration: "预读缓存时长（秒）",
  readAheadDurationDescription:
    "设置播放器在当前播放位置前预加载的时长。值越大播放更平滑但占用更多内存，值越小则更省内存。",
  readAheadDurationNextEffectiveNotice: "设置已更新，将在下一次可视化时生效 <Link>立即刷新</Link>",
  playbackSpillCache: "回放磁盘缓存",
  playbackSpillCacheDescription:
    "将超出内存缓存的回放消息存储在本机，以减少重复下载。此功能会加大数据的缓存量，但是可能占用较多浏览器存储空间，设置将在下一次可视化时生效。",
  playbackSpillCacheNextEffectiveNotice: "设置已更新，将在下一次可视化时生效。",
  playbackSpillCacheApplyImmediately: "立即生效",
  manifestStorageSource: "Manifest 和 MCAP 请求地址",
  manifestStorageSourceDescription:
    "选择数据平台回放时拉取 manifest 文件以及相对路径 MCAP 分片文件的地址。",
  manifestStorageSourceDefaultTag: "默认",
  manifestStorageSourceChecking: "正在检查该地址是否可播放当前文件。",
  manifestStorageSourceUnavailable: "该地址不可播放当前文件。",
  manifestStorageSourceNextEffectiveNotice:
    "设置已更新，将在下一次可视化时生效 <Link>立即刷新</Link>",
  autoConnectToLan: "实时可视化自动连接局域网",
  autoConnectToLanDescription: "检测到与设备处于同一局域网时，自动连接局域网地址，无需手动确认",
  isRenderAllTabs: "渲染所有选项卡",
  isRenderAllTabsDescription:
    "是否渲染所有选项卡，包括未打开的选项卡, 开启后会提升选项卡页打开速度，但是会占用更多内存",
};

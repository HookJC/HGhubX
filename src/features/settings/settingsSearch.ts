import { getKnownLocaleLabels, N_, tr } from "../../shared/i18n";
import { PLAYBACK_BUTTONS } from "../../shared/model/playbackControls";

export const SETTING_GROUP_TITLES = {
  general: N_("通用"),
  playback: N_("播放"),
  controls: N_("播放控件"),
  content: N_("内容偏好"),
  sources: N_("视频源与连接"),
  storage: N_("存储与缓存"),
  diagnostics: N_("诊断与日志"),
  about: N_("更新与关于"),
} as const;

export type SettingGroup = keyof typeof SETTING_GROUP_TITLES;

export const SETTING_GROUPS: readonly SettingGroup[] = [
  "general",
  "playback",
  "controls",
  "content",
  "sources",
  "storage",
  "diagnostics",
  "about",
];

export type SettingsSearchEnv = {
  isMobile: boolean;
  hasLines: boolean;
  hasPictureEnhance: boolean;
  hasAmbientGlow: boolean;
  hasBalanceVolume: boolean;
};

type KeywordSpec = {
  localized: readonly string[];
  raw?: readonly string[];
};

const BASE_KEYWORDS: Record<SettingGroup, KeywordSpec> = {
  general: {
    localized: [
      N_("通用"),
      N_("外观模式"),
      N_("主题"),
      N_("跟随"),
      N_("浅色"),
      N_("深色"),
      N_("语言"),
      N_("界面语言"),
      N_("语言包"),
      N_("启动时打开的页面"),
    ],
  },
  playback: {
    localized: [
      N_("播放"),
      N_("启动时静音"),
      N_("静音"),
      N_("优先高清"),
      N_("跳过片头"),
      N_("跳过片尾"),
      N_("智能跳过广告"),
      N_("广告"),
      N_("超时配置"),
      N_("连接超时"),
      N_("下载超时"),
      N_("超时"),
      N_("缓存时长"),
      N_("暂停缓存"),
      N_("OLED 防烧屏"),
      N_("闲置时自动隐藏控件"),
      N_("淡化透明度"),
    ],
    raw: ["HEVC", "OLED"],
  },
  controls: {
    localized: [
      N_("播放控件"),
      N_("画面按钮"),
      N_("极简画面"),
      N_("恢复画面按钮"),
      ...PLAYBACK_BUTTONS.map((button) => button.label),
    ],
  },
  content: {
    localized: [
      N_("内容偏好"),
      N_("内容屏蔽"),
      N_("隐藏无标签视频"),
      N_("添加屏蔽标签"),
      N_("屏蔽标签"),
      N_("已屏蔽标签"),
    ],
  },
  sources: {
    localized: [
      N_("视频源与连接"),
      N_("视频源"),
      N_("代理访问"),
      N_("代理模式"),
      N_("代理地址"),
      N_("自定义代理"),
      N_("直连"),
      N_("严格安全模式"),
    ],
    raw: ["HTTP", "HTTPS", "SOCKS"],
  },
  storage: {
    localized: [
      N_("存储与缓存"),
      N_("本地片库"),
      N_("缓存上限"),
      N_("清理缓存"),
      N_("无上限"),
    ],
  },
  diagnostics: {
    localized: [
      N_("诊断与日志"),
      N_("网络诊断"),
      N_("播放诊断日志"),
      N_("导出诊断日志"),
      N_("日志上限"),
      N_("清理日志"),
      N_("查看日志保存位置"),
    ],
    raw: ["DNS", "HTTP"],
  },
  about: {
    localized: [
      N_("更新与关于"),
      N_("版本更新"),
      N_("检查更新"),
      N_("关于 HGhubX"),
      N_("使用条款与免责声明"),
    ],
    raw: ["HGhubX"],
  },
};

export function availableSettingGroups(env: Pick<SettingsSearchEnv, "isMobile">): SettingGroup[] {
  return SETTING_GROUPS.filter((group) => group !== "controls" || env.isMobile);
}

function groupHaystack(group: SettingGroup, env: SettingsSearchEnv, summary?: string): string {
  const spec = BASE_KEYWORDS[group];
  const parts: string[] = [
    ...spec.localized.map((key) => tr(key)),
    ...(spec.raw ?? []),
  ];
  if (group === "general") {
    parts.push(...getKnownLocaleLabels());
    if (env.isMobile) parts.push(tr(N_("按键震动反馈")));
  }
  if (group === "playback") {
    if (env.hasPictureEnhance) {
      parts.push(tr(N_("画面增强")), tr(N_("增强强度")));
    }
    if (env.hasAmbientGlow) {
      parts.push(tr(N_("微光效果")));
    }
    if (env.hasBalanceVolume) {
      parts.push(tr(N_("平衡音量")));
    }
  }
  if (group === "sources") {
    if (env.isMobile) {
      parts.push(tr(N_("连接 TV")), "TV", "QR");
    }
    if (env.hasLines) {
      parts.push(tr(N_("播放线路")), tr(N_("自动选择线路")));
    }
  }
  if (summary) parts.push(summary);
  return parts.join("\n").toLowerCase();
}

export function matchSettingGroups(
  query: string,
  env: SettingsSearchEnv,
  summaries?: Partial<Record<SettingGroup, string>>,
): SettingGroup[] {
  const groups = availableSettingGroups(env);
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return groups;
  return groups.filter((group) => {
    const haystack = groupHaystack(group, env, summaries?.[group]);
    return tokens.every((token) => haystack.includes(token));
  });
}

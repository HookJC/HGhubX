export const UPDATE_DISMISSED_KEY = "hghubx_update_dismissed_v1";

export const STORAGE_KEYS = {
  app: "hghubx_app_v1",
  swipeEp: "hghubx_swipe_ep_v2",
  theme: "hghubx_theme",
  autoLine: "hghubx_auto_line",
  locale: "hghubx_locale",
  haptic: "hghubx_haptic_v1",
  homePages: "hghubx_home_pages_v1",
  tagsCache: "hghubx_tags_cache_v1",
  sourceLibrary: "hghubx_source_library_v1",
  sourceOrganization: "hghubx_source_organization_v1",
  sourceChecks: "hghubx_source_checks_v1",
  favoriteDetails: "hghubx_favorite_details_v1",
  updateDismissed: UPDATE_DISMISSED_KEY,
  localeBarDismissed: "hghubx_locale_bar_dismissed_v1",
} as const;

type StorageKey = typeof STORAGE_KEYS[keyof typeof STORAGE_KEYS];

// 旧名称仅用于升级迁移，运行期始终向 HGhubX 的键写入。
const LEGACY_KEYS: Partial<Record<StorageKey, string>> = {
  hghubx_app_v1: "hghub_app_v1",
  hghubx_swipe_ep_v2: "hghub_swipe_ep_v2",
  hghubx_theme: "hghub_theme",
  hghubx_auto_line: "hg.autoLine",
};

/** 新键优先；确认旧数据已写入新键后才删除旧键。存储写入失败仍可读取旧数据。 */
export function readStorage(key: StorageKey): string | null {
  try {
    const legacyKey = LEGACY_KEYS[key];
    const current = localStorage.getItem(key);
    if (!legacyKey) return current;
    if (current !== null) {
      try { localStorage.removeItem(legacyKey); } catch { /* 下次启动重试清理 */ }
      return current;
    }
    const legacy = localStorage.getItem(legacyKey);
    if (legacy === null) return null;
    try {
      localStorage.setItem(key, legacy);
      if (localStorage.getItem(key) === legacy) localStorage.removeItem(legacyKey);
    } catch { /* 配额不足或禁止写入时保留旧数据，下次启动重试 */ }
    return legacy;
  } catch {
    return null;
  }
}

/** 读取用户已选择「此版忽略」的应用更新版本标识；存储不可用时安全返回空串。 */
export function readDismissedUpdateTag(): string {
  try {
    return (localStorage.getItem(UPDATE_DISMISSED_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

/** 写入已忽略的应用更新版本标识（空串时清除）；存储异常时静默忽略。 */
export function writeDismissedUpdateTag(tag: string): void {
  const normalized = tag.trim();
  try {
    if (normalized) localStorage.setItem(UPDATE_DISMISSED_KEY, normalized);
    else localStorage.removeItem(UPDATE_DISMISSED_KEY);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取底部语言快捷条收起状态；存储不可用时安全返回 false。 */
export function readLocaleBarDismissed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.localeBarDismissed) === "1";
  } catch {
    return false;
  }
}

/** 写入底部语言快捷条收起状态；存储异常时静默忽略。 */
export function writeLocaleBarDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(STORAGE_KEYS.localeBarDismissed, "1");
    else localStorage.removeItem(STORAGE_KEYS.localeBarDismissed);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 播放页 / 解析页的输入草稿：侧栏切走再回来（以及重启）都保留用户填过的内容。 */
export const PLAY_DRAFT_KEY = "hghubx:playurl:draft";
export const PARSE_DRAFT_KEY = "hghubx:parse:draft";

export type PlayDraft = { url: string; dir: string; name: string };
export type ParseDraft = {
  url: string;
  start: string;
  end: string;
  dir: string;
  script: string;
  result: unknown | null;
  runInfo: unknown | null;
};

export const EMPTY_PLAY_DRAFT: PlayDraft = { url: "", dir: "", name: "" };
export const EMPTY_PARSE_DRAFT: ParseDraft = {
  url: "", start: "1", end: "10", dir: "", script: "", result: null, runInfo: null,
};

/** 读草稿：缺字段用默认值补齐，坏数据静默回退，避免旧内容让页面崩掉。 */
export function readDraft<T extends object>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    return { ...fallback, ...(parsed as Partial<T>) } as T;
  } catch {
    return fallback;
  }
}

export function writeDraft(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存储不可用只影响草稿保持 */ }
}

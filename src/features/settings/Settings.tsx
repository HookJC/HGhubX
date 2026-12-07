import { Button, SegmentedControl, TextArea } from "../../shared/ui/ios/controls";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, APP_VERSION, hostOf, isMobile, isPictureEnhanceSupported, logLine, platform, type CacheStatsReport } from "../../shared/api/api";
import { useStore } from "../../shared/model/store";
import { clearFavoriteSnapshots } from "../../shared/model/favoriteDetailCache";
import { Empty, Modal, Toggle } from "../../shared/ui/ui";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import LinePicker from "./LinePicker";
import ProxySettings from "./ProxySettings";
import SourceManager from "./SourceManager";
import TvQrSyncModal from "./TvQrSyncModal";
import ContentPreferencesSettings from "./ContentPreferencesSettings";
import SettingsSection from "./SettingsSection";
import SettingsDisclosure from "./SettingsDisclosure";
import AppUpdateSettings from "./AppUpdateSettings";
import AboutView from "./AboutView";
import { useAppUpdate } from "../../shared/model/appUpdater";
import { UsageAgreementText } from "../../shared/ui/UsageAgreement";
import { USAGE_AGREEMENT_VERSION } from "../../shared/storage/usageAgreement";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { clearPlaybackLog, exportPlaybackLog, formatLogSize, initPlaybackLog, LOG_LIMIT_TIERS, refreshPlaybackLogStatus, setPlaybackLog, setPlaybackLogLimit, tracePlayback, usePlaybackLog } from "../../shared/diagnostics/playbackDiagnostics";
import { formatNetDiag, shortVerdict } from "../../shared/diagnostics/netDiagReport";
import { copyText } from "../../shared/lib/clipboard";
import { HAPTIC_LEVELS, setHapticLevel, triggerHaptic, useHapticLevel, type HapticLevel } from "../../shared/lib/haptics";
import { isAmbientGlowSupported } from "../playback/AmbientGlow";
import { isBalanceVolumeSupported } from "../playback/balanceVolume";
import { PictureEnhanceSetting } from "../playback/PictureEnhanceSetting";
import SkipIntroOutroSetting from "./SkipIntroOutroSetting";
import SkipAdSetting from "./SkipAdSetting";
import DownloadLinkSetting from "./DownloadLinkSetting";
import TimeoutSetting from "./TimeoutSetting";
import PauseBufferSetting from "./PauseBufferSetting";
import IdleControlsSetting from "./IdleControlsSetting";
import PlaybackControlSettings from "./PlaybackControlSettings";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { IBack, IBoltF, IBroom, IChevR, ICompress, IClose, IFileText, IFilm, IFilter, IGlobe, IHeart, IHome, IInfo, ILink, ILockF, IMoon, IRefresh, IScan, ISearch, ISettings, IShare, ISpark, ISquare, ISun, IVol, IVolMute } from "../../shared/ui/icons";
import { tr, useLocaleCatalog } from "../../shared/i18n";
import LanguageSettings from "./LanguageSettings";
import { matchSettingGroups, SETTING_GROUP_TITLES, type SettingGroup } from "./settingsSearch";

const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;

/* 独立设置页：由桌面侧栏或移动端「我的」进入。 */
export default function Settings({ onBack, wide, initialSection }: { onBack: () => void; wide: boolean; initialSection?: "内容偏好" }) {
  const localeCatalog = useLocaleCatalog();
  const locale = localeCatalog.locale;
  const hapticLevel = useHapticLevel();
  const { theme, themePreference, setTheme, favs, history, muteOnStartup, setMuteOnStartup, preferHevc, setPreferHevc, balanceVolume, setBalanceVolume, startupTab, setStartupTab, ambientGlow, setAmbientGlow, skipIntroSecs, skipOutroSecs, hiddenPlaybackButtons, oledGuard, setOledGuard, strictSecurity, strictSecurityReady, securityPending, setStrictSecurity, toast, capabilities, activeSource, stack, closeToTray, setCloseToTray, updateEnabled, setUpdateEnabled, autoCheckUpdate, setAutoCheckUpdate } = useStore();
  const { preferences: contentPrefs } = useContentPreferences();
  const [scrolled, setScrolled] = useState(false);
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const startupTabs = ([
    ...(capabilities.home ? [["home", tr("首页")] as const] : []),
    ...(capabilities.search ? [["search", tr("搜索")] as const] : []),
    ...(canCategory ? [["category", tr("分类")] as const] : []),
    ["profile", tr("我的")] as const,
  ]);
  const [about, setAbout] = useState(false);
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [lineOpen, setLineOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [pairedCount, setPairedCount] = useState(0);
  const [sourceHint, setSourceHint] = useState("");
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);
  const clearBusy = useRef(false);
  const [clearError, setClearError] = useState("");
  const [cacheInfo, setCacheInfo] = useState<CacheStatsReport | null>(null);
  const [cacheSavingLimit, setCacheSavingLimit] = useState(false);
  const [lineError, setLineError] = useState("");
  const [clearing, setClearing] = useState(false);
  const appUpdate = useAppUpdate();
  const playbackLog = usePlaybackLog();
  const [exportingLog, setExportingLog] = useState(false);
  const [logSavingLimit, setLogSavingLimit] = useState(false);
  const [clearLogOpen, setClearLogOpen] = useState(false);
  const [clearingLog, setClearingLog] = useState(false);
  const [clearLogError, setClearLogError] = useState("");
  const clearLogBusy = useRef(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagReport, setDiagReport] = useState<string | null>(null);
  const [copyingReport, setCopyingReport] = useState(false);
  const initialGroup: SettingGroup | undefined = initialSection === "内容偏好" ? "content" : undefined;
  const [openGroups, setOpenGroups] = useState(() => new Set<SettingGroup>(initialGroup ? [initialGroup] : []));
  const [activeGroup, setActiveGroup] = useState<SettingGroup>(initialGroup ?? "general");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCollapsed, setSearchCollapsed] = useState(() => new Set<SettingGroup>());
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railJumpUntil = useRef(0);
  const normalizedSearch = searchQuery.trim();
  const searchActive = normalizedSearch.length > 0;
  useEffect(() => {
    setSearchCollapsed(new Set());
  }, [normalizedSearch]);
  useEffect(() => {
    if (!initialGroup) return;
    setActiveGroup(initialGroup);
    const frame = requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${initialGroup}`);
      target?.scrollIntoView({ block: "start", behavior: "instant" });
      target?.querySelector<HTMLElement>(".ios-settings-trigger")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialGroup]);

  useEffect(() => { void initPlaybackLog(); }, []);

  const readLine = () => { api.lineState().then((state) => { setLineBase(state.base); setLineError(""); setLineLoaded(true); }).catch(() => setLineError(tr("线路读取失败，点击重新选择"))); };
  const readSource = () => {
    api.sourceState().then((s) => {
      const active = s.sources.find((x) => x.active);
      setSourceHint(active ? `${active.name} v${active.version}` : tr("未设置"));
    }).catch(() => setSourceHint(""));
  };
  const refreshPeers = () => {
    if (!isMobile) return;
    void api.tvPeerList().then((list) => setPairedCount(list.length)).catch(() => {});
  };
  const readCache = () =>
    api.cacheStats().then((s) => { if (s && typeof s.usedBytes === "number") setCacheInfo(s); }).catch(() => {});
  const formatCacheBytes = (bytes: number) => {
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 1 : 2).replace(/\.0+$/, "")} GB`;
    }
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return bytes > 0 ? "< 1 KB" : "0 KB";
  };
  const formatCacheLimitLabel = (mb: number) =>
    mb === 0 ? tr("无上限") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
  const cacheLimitMb = cacheInfo
    ? (cacheInfo.unlimited || cacheInfo.limitMb === 0 ? 0 : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024))))
    : 128;
  const cacheUnlimited = cacheLimitMb === 0;
  useEffect(() => {
    const sync = () => { if (capabilities.lines) readLine(); readSource(); refreshPeers(); void readCache(); setAutoLineOn(autoLineEnabled()); };
    sync();
    window.addEventListener("hg:line-changed", sync);
    window.addEventListener("hg:auto-line-changed", sync);
    window.addEventListener("hg:source-changed", sync);
    return () => {
      window.removeEventListener("hg:line-changed", sync);
      window.removeEventListener("hg:auto-line-changed", sync);
      window.removeEventListener("hg:source-changed", sync);
    };
  }, [capabilities.lines]);

  const showBack = isMobile || stack.length > 1;
  const themeSummary = themePreference === "system" ? tr("跟随") : theme === "dark" ? tr("深色") : tr("浅色");
  const localeSummary = localeCatalog.activeMeta.label;
  const playbackSummary = [
    preferHevc && tr("优先高清"),
    skipIntroSecs > 0 && tr("片头 {0}秒", skipIntroSecs),
    skipOutroSecs > 0 && tr("片尾 {0}秒", skipOutroSecs),
  ].filter(Boolean).join(" · ");
  const contentSummary = contentPrefs.paused
    ? tr("屏蔽已暂停")
    : contentPrefs.blockedTags.length > 0
      ? tr("已屏蔽 {0} 个标签", contentPrefs.blockedTags.length)
      : tr("未设置屏蔽");
  const dataSummary = cacheInfo
    ? `${formatCacheBytes(cacheInfo.usedBytes)} / ${formatCacheLimitLabel(cacheLimitMb)}`
    : tr("{0} 部收藏 · {1} 条观看记录", favs.length, history.length);
  const sourceSummary = sourceHint || (lineBase ? hostOf(lineBase) : tr("未设置"));
  const logLimitMb = playbackLog.unlimited || playbackLog.limitMb === 0 ? 0 : playbackLog.limitMb;
  const logUnlimited = logLimitMb === 0;
  const diagSummary = playbackLog.ready && playbackLog.usedBytes > 0
    ? `${playbackLog.enabled ? tr("详细日志已开启") : tr("仅基础日志")} · ${formatLogSize(playbackLog.usedBytes)}`
    : (playbackLog.enabled ? tr("详细日志已开启") : tr("仅基础日志"));
  const aboutSummary = updateEnabled && appUpdate?.has_update ? tr("发现新版本 v{0}", appUpdate.latest) : `v${APP_VERSION}`;
  const generalSummary = `${themeSummary} · ${localeSummary}`;
  const controlsSummary = hiddenPlaybackButtons.length > 0 ? tr("已隐藏 {0} 个", hiddenPlaybackButtons.length) : tr("全部显示");

  const hasPictureEnhance = isPictureEnhanceSupported();
  const hasAmbientGlow = isAmbientGlowSupported();
  const hasBalanceVolume = isBalanceVolumeSupported();
  const visibleGroups = useMemo(
    () => matchSettingGroups(
      normalizedSearch,
      { isMobile, hasLines: capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume },
      {
        general: generalSummary,
        playback: playbackSummary,
        controls: controlsSummary,
        content: contentSummary,
        sources: sourceSummary,
        storage: dataSummary,
        diagnostics: diagSummary,
        about: aboutSummary,
      },
    ),
    // locale/catalog triggers recomputation when switching language or refreshing pack names
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      normalizedSearch, locale, localeCatalog.installed, localeCatalog.registry, capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume,
      generalSummary, playbackSummary, controlsSummary, contentSummary, sourceSummary, dataSummary, diagSummary, aboutSummary,
    ],
  );
  const visibleGroupSet = useMemo(() => new Set(visibleGroups), [visibleGroups]);
  /**
   * 搜索命中的行数。
   *
   * 只按「配置名」匹配，不看描述：描述里顺带出现的词（比如某个开关的说明里提到“下载”）
   * 不该把整行搜出来。配置名取的是行内第一个带文字的元素——行的结构统一是
   * 「图标 → 标题 → 描述 → 右侧控件」，所以第一个有文字的就是标题，右侧控件里的
   * 按钮、开关、步进器一律跳过。分组名命中也算命中（搜“存储”能整组出现）。
   */
  const [searchHits, setSearchHits] = useState(0);
  useLayoutEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const tokens = normalizedSearch.toLowerCase().split(/\s+/).filter(Boolean);

    /** 行内第一个「直接含文字」的元素，即配置名。 */
    const titleOf = (element: HTMLElement): string => {
      for (const node of Array.from(element.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = (node.textContent ?? "").trim();
          if (text) return text;
        }
      }
      for (const child of Array.from(element.children) as HTMLElement[]) {
        if (child.classList.contains("ios-setting-icon")) continue;
        if (child.matches("button, input, select, textarea")) continue;
        const text = titleOf(child);
        if (text) return text;
      }
      return "";
    };

    let hits = 0;
    root.querySelectorAll<HTMLElement>('section[id^="settings-"]').forEach((sectionEl) => {
      const fields = sectionEl.querySelector<HTMLElement>(".ios-settings-fields");
      if (!fields) return;
      const groupTitle = (sectionEl.querySelector(".ios-settings-trigger .ios-settings-title")?.textContent ?? "")
        .trim()
        .toLowerCase();
      const groupMatched = tokens.length > 0 && tokens.every((token) => groupTitle.includes(token));
      let sectionHits = 0;
      for (const child of Array.from(fields.children) as HTMLElement[]) {
        if (tokens.length === 0) {
          child.hidden = false;
          continue;
        }
        const title = titleOf(child).toLowerCase();
        const matched = groupMatched || tokens.every((token) => title.includes(token));
        child.hidden = !matched;
        if (matched) sectionHits += 1;
      }
      sectionEl.hidden = tokens.length > 0 && sectionHits === 0;
      hits += sectionHits;
    });
    setSearchHits((previous) => (previous === hits ? previous : hits));
  });
  useEffect(() => {
    if (searchActive && visibleGroupSet.has("diagnostics")) void refreshPlaybackLogStatus();
  }, [searchActive, visibleGroupSet]);

  const wideDesktop = wide && !isMobile;
  const showRail = wideDesktop && !searchActive;
  const groupIcons: Record<SettingGroup, ReactNode> = {
    general: <ISpark size={16} />,
    playback: <IFilm size={16} />,
    controls: <ISettings size={16} />,
    content: <IFilter size={16} />,
    sources: <IGlobe size={16} />,
    storage: <IBroom size={16} />,
    diagnostics: <IFileText size={16} />,
    about: <IInfo size={16} />,
  };

  const jumpToGroup = (group: SettingGroup) => {
    setActiveGroup(group);
    if (group === "diagnostics") void refreshPlaybackLogStatus();
    setOpenGroups((previous) => (previous.has(group) ? previous : new Set(previous).add(group)));
    railJumpUntil.current = Date.now() + 450;
    requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      target?.scrollIntoView({ block: "start", behavior: reduced ? "instant" : "smooth" });
    });
  };

  const handleScroll = (scroller: HTMLDivElement) => {
    setScrolled(scroller.scrollTop > 4);
    if (!showRail || Date.now() < railJumpUntil.current) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    let current: SettingGroup = visibleGroups[0] ?? "general";
    if (scroller.scrollTop > 4) {
      for (const group of visibleGroups) {
        const el = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
        if (el && el.getBoundingClientRect().top - scrollerTop <= 64) current = group;
      }
    }
    setActiveGroup((previous) => (previous === current ? previous : current));
  };

  const section = (group: SettingGroup, summary: string | undefined, children: ReactNode) => {
    // 搜索时不再按「分组关键词」整组屏蔽：分组关键词漏一个词就整组消失，看起来像搜索没反应。
    // 现在所有分组都渲染，具体哪些行命中由上面的逐行过滤决定。
    const isOpen = searchActive ? !searchCollapsed.has(group) : openGroups.has(group);
    return <SettingsSection
      key={group} group={group} title={SETTING_GROUP_TITLES[group]} icon={groupIcons[group]} summary={summary}
      open={isOpen} onToggle={() => {
        const opening = !isOpen;
        if (opening && group === "diagnostics") void refreshPlaybackLogStatus();
        if (searchActive) {
          setSearchCollapsed((previous) => {
            const next = new Set(previous);
            if (next.has(group)) next.delete(group); else next.add(group);
            return next;
          });
        } else {
          if (opening) setActiveGroup(group);
          setOpenGroups((previous) => {
            const next = new Set(previous);
            if (next.has(group)) next.delete(group); else next.add(group);
            return next;
          });
        }
      }}>{children}</SettingsSection>;
  };

  const columnClass = wideDesktop ? "ios-settings-column is-wide-rail" : "ios-settings-column";

  return (
    <div className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div data-settings-header className="ios-subpage-header shrink-0" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
          <div className={`ios-subpage-bar ${columnClass}`}>
            <Button onClick={onBack} aria-label={tr("返回")} className="ios-nav-btn"><IBack size={20} /></Button>
            <h1 className="text-[17px] font-bold text-on">{tr("设置")}</h1>
          </div>
        </div>
      ) : (
        <div data-settings-header className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className={columnClass}>
            <h1 className="ios-page-title text-on">{tr("设置")}</h1>
          </div>
        </div>
      )}
      <div ref={scrollRef} data-settings-scroll className="ios-page-body flex-1 min-h-0 scroll-y pt-3" onScroll={(e) => handleScroll(e.currentTarget)}>
        <div ref={contentRef} className={`${columnClass} ios-settings-content`}>
          <div className="ios-settings-search">
            <LocalSearchInput
              ref={searchInputRef}
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={tr("搜索设置…")}
              ariaLabel={tr("搜索设置")}
              clearLabel={tr("清空搜索")}
              data-settings-search=""
            />
          </div>
          <div className={`ios-settings-layout ${showRail ? "has-rail" : ""}`}>
            {showRail && (
              <nav aria-label={tr("设置分组")} data-settings-rail="" className="ios-settings-rail">
                {visibleGroups.map((group) => (
                  <Button
                    key={group}
                    type="button"
                    data-settings-rail-item={group}
                    aria-current={activeGroup === group ? "location" : undefined}
                    onClick={() => jumpToGroup(group)}
                    className="ios-settings-rail-item"
                  >
                    <span className="shrink-0 flex items-center" aria-hidden="true">{groupIcons[group]}</span>
                    <span className="ios-settings-rail-label">{tr(SETTING_GROUP_TITLES[group])}</span>
                    {group === "about" && updateEnabled && appUpdate?.has_update && <span aria-hidden="true" className="ios-settings-rail-dot" />}
                  </Button>
                ))}
              </nav>
            )}
            <div className="ios-settings-sections">
              {/* 分组始终渲染：命中判定要看渲染后的文本，先挂载再逐行过滤，否则「无匹配」会把列表一起卸载掉。 */}
              <>
          {section("general", generalSummary, <>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon">{themePreference === "system" ? <IRefresh size={16} /> : theme === "dark" ? <IMoon size={16} /> : <ISun size={16} />}</span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("外观模式")}</div>
                {themePreference === "system" && (
                  <div className="text-[12px] text-mut">{tr("跟随系统（当前{0}）", theme === "dark" ? tr("深色") : tr("浅色"))}</div>
                )}
              </div>
              <SegmentedControl className="ios-appearance-picker" aria-label={tr("外观模式")} activeIndex={(["system", "light", "dark"] as const).indexOf(themePreference)}>
                {([['system', tr("跟随")], ['light', tr("浅色")], ['dark', tr("深色")]] as const).map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={themePreference === value}
                    onClick={() => setTheme(value)}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <LanguageSettings open={searchActive ? (visibleGroupSet.has("general") && !searchCollapsed.has("general")) : openGroups.has("general")} />
            {isMobile && <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("按键震动反馈")}</div>
                <div className="text-[12px] text-mut">{tr("点击按键与手势操作时的触感反馈强度")}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("按键震动反馈")} activeIndex={HAPTIC_LEVELS.indexOf(hapticLevel)}>
                {([["off", tr("关")], ["light", tr("轻")], ["medium", tr("中")], ["strong", tr("强")]] as readonly [HapticLevel, string][]).map(([level, label]) => (
                  <Button key={level} type="button" data-no-haptic aria-pressed={hapticLevel === level}
                    onClick={() => {
                      setHapticLevel(level);
                      if (level !== "off") triggerHaptic("tap", level);
                    }}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>}
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IHome size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("启动时打开的页面")}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("启动时打开的页面")} activeIndex={Math.max(0, startupTabs.findIndex(([value]) => value === startupTab))}>
                {startupTabs.map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={startupTab === value} onClick={() => setStartupTab(value)}>{label}</Button>
                ))}
              </SegmentedControl>
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><ISquare size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("关闭时隐藏到托盘")}</div>
                <div className="text-[12px] text-mut">{tr("点关闭只收进托盘，下载和播放继续跑；真正退出请用托盘菜单「退出」。最小化照常缩到任务栏。")}</div>
              </div>
              <Toggle desktop on={closeToTray} onChange={setCloseToTray} label={tr("关闭时隐藏到托盘")} />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IRefresh size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("自动检查更新")}</div>
                <div className="text-[12px] text-mut">{tr("关掉后启动和后台都不再查更新，设置里的「检查更新」仍可手动点")}</div>
              </div>
              <Toggle desktop on={autoCheckUpdate} onChange={setAutoCheckUpdate} label={tr("自动检查更新")} />
            </div>
          </>)}

          {section("playback", playbackSummary, <>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVolMute size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("启动时静音")}</div>
                <div className="text-[12px] text-mut">{tr("默认开启，每次启动均静音；关闭后记住上次静音状态。下次启动生效。")}</div>
              </div>
              <Toggle desktop on={muteOnStartup} onChange={setMuteOnStartup} label={tr("启动时静音")} />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("优先高清")}</div>
                <div className="text-[12px] text-mut">{tr("有高清就用 HEVC，播不了会自动切回标准")}</div>
              </div>
              <Toggle desktop on={preferHevc} onChange={setPreferHevc} label={tr("优先高清")} />
            </div>
            {isPictureEnhanceSupported() && <PictureEnhanceSetting />}
            {isAmbientGlowSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><ISun size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("微光效果")}</div>
                <div className="text-[12px] text-mut">{tr("画面颜色会轻微扩散到黑边，关闭可省电")}</div>
              </div>
              <Toggle desktop on={ambientGlow} onChange={setAmbientGlow} label={tr("微光效果")} />
            </div>}
            {isBalanceVolumeSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVol size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("平衡音量")}</div>
                <div className="text-[12px] text-mut">{tr("自动压低突然变大的音效，让台词更稳；音乐和现场内容可能被轻微压缩")}</div>
              </div>
              <Toggle desktop on={balanceVolume} onChange={setBalanceVolume} label={tr("平衡音量")} />
            </div>}
            <SkipIntroOutroSetting />
            <SkipAdSetting />
            <DownloadLinkSetting />
            <TimeoutSetting />
            <PauseBufferSetting />
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IMoon size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("OLED 防烧屏")}</div>
              </div>
              <Toggle desktop on={oledGuard} onChange={setOledGuard} label={tr("OLED 防烧屏")} />
            </div>
            <IdleControlsSetting />
          </>)}

          {isMobile && section("controls", controlsSummary, <PlaybackControlSettings />)}

          {section("content", contentSummary, <ContentPreferencesSettings />)}

          {section("sources", sourceSummary, <>
            <Button onClick={() => setSourceOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("视频源")}</div>
                <div className="text-[12px] text-mut truncate">{sourceHint || tr("未设置")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {isMobile && (
              <Button onClick={() => setQrOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IScan size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("连接 TV")}</div>
                  {pairedCount > 0 && <div className="text-[12px] text-mut">{tr("已配对 {0} 台", pairedCount)}</div>}
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {capabilities.lines && (
              <Button onClick={() => setLineOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IBoltF size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("播放线路")}</div>
                  <div className="text-[12px] text-mut truncate">{lineError || (lineBase ? hostOf(lineBase) : lineLoaded ? tr("未设置") : tr("读取中…"))}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {capabilities.lines && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IRefresh size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("自动选择线路")}</div>
                  <div className="text-[12px] text-mut">{tr("默认线路不可用时检测备选线路；关闭后保留手动选择")}</div>
                </div>
                <Toggle desktop label={tr("自动选择线路")} on={autoLineOn} onChange={(on) => {
                  void setAutoLine(on).catch(() => toast(tr("自动选线暂停失败，请重试"), "info"));
                  setAutoLineOn(on);
                  toast(on ? tr("已开启自动选择线路") : tr("已关闭自动选线，可手动选择播放线路"), "info");
                }} />
              </div>
            )}
            <ProxySettings />
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><ILockF size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("严格安全模式")}</div>
                <div className="text-[12px] text-mut">
                  {strictSecurityReady && !strictSecurity
                    ? tr("当前为兼容模式，可重新开启保护")
                    : tr("为外部内容和网络请求提供额外保护")}
                </div>
              </div>
              <Toggle desktop
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? tr("已开启严格安全模式") : tr("已切换为兼容模式"), "info");
                  }).catch(() => toast(tr("安全设置保存失败，已保持原模式"), "info"));
                }}
                label={tr("严格安全模式")}
              />
            </div>
          </>)}

          {section("storage", dataSummary, <>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IHeart size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("本地片库")}</div>
                <div className="text-[12px] text-mut">{tr("{0} 部收藏 · {1} 条观看记录", favs.length, history.length)}</div>
              </div>
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("缓存上限")}</div>
                <div className="text-[12px] text-mut">{cacheUnlimited
                  ? tr("当前不限制缓存大小，建议空间充足时使用")
                  : tr("超出 {0} 后自动淘汰较早缓存", formatCacheLimitLabel(cacheLimitMb))}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("缓存上限")}
                activeIndex={CACHE_LIMIT_TIERS.indexOf(cacheLimitMb as typeof CACHE_LIMIT_TIERS[number])}>
                {CACHE_LIMIT_TIERS.map((mb) => (
                  <Button key={mb} type="button" disabled={cacheSavingLimit} aria-pressed={cacheLimitMb === mb}
                    onClick={() => {
                      if (cacheSavingLimit || cacheLimitMb === mb) return;
                      setCacheSavingLimit(true);
                      void api.setCacheLimit(mb)
                        .then((next) => {
                          setCacheInfo(next);
                          toast(mb === 0
                            ? tr("缓存上限已设为无上限")
                            : tr("缓存上限已设为 {0}", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(e instanceof Error ? e.message : tr("保存失败，请重试"), "info"))
                        .finally(() => setCacheSavingLimit(false));
                    }}>
                    {formatCacheLimitLabel(mb)}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <Button onClick={() => { setClearError(""); void readCache(); setClearOpen(true); }} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("清理缓存")}</div>
                <div className="text-[12px] text-mut">{cacheInfo && cacheInfo.usedBytes > 0
                  ? (cacheUnlimited
                      ? tr("当前已占用 {0} · 无上限", formatCacheBytes(cacheInfo.usedBytes))
                      : tr("当前已占用 {0} / {1}", formatCacheBytes(cacheInfo.usedBytes), formatCacheLimitLabel(cacheLimitMb)))
                  : (cacheUnlimited
                      ? tr("当前无缓存占用 · 上限无上限")
                      : tr("当前无缓存占用 · 上限 {0}", formatCacheLimitLabel(cacheLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>)}

          {section("diagnostics", diagSummary, <>
            {/* 打不开时先点这里：把 DNS / 代理 / HTTP 结果复制给维护者 */}
            <Button disabled={diagnosing} onClick={async () => {
              setDiagnosing(true);
              try {
                const diag = await api.netDiag();
                // 落盘走原始 JSON（便于脚本统计），复制给对方的是分段可读报告。
                logLine(`[net_diag] ${JSON.stringify(diag)}`);
                const http = (diag.http ?? {}) as { ms?: number; status?: number };
                const dns = (diag.dns ?? {}) as { count?: number; has_fake_ip?: boolean };
                const env = (diag.env ?? {}) as Record<string, unknown>;
                tracePlayback("net.diag", {
                  verdict: String(diag.verdict ?? ""),
                  host: hostOf(String(diag.host ?? "")), http_status: http.status ?? null, http_ms: http.ms ?? null,
                  dns_count: dns.count ?? null, fake_ip: dns.has_fake_ip ?? null,
                  proxy: Object.values(env).some(Boolean), strict: strictSecurity,
                });
                const report = formatNetDiag(diag);
                try {
                  await copyText(report);
                  toast(tr("诊断已复制 · {0}", shortVerdict(diag)), "ok");
                } catch {
                  setDiagReport(report);
                  toast(tr("诊断已完成，复制失败，可在报告中重试"), "info");
                }
              } catch (e) {
                const detail = e instanceof Error ? e.message : typeof e === "string" ? e : tr("请稍后重试");
                toast(tr("网络诊断失败：{0}", detail), "info");
              } finally {
                setDiagnosing(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{diagnosing ? tr("正在诊断…") : tr("网络诊断")}</div>
                <div className="text-[12px] text-mut">{tr("检查连接并复制诊断报告")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("播放诊断日志")}</div>
                <div className="text-[12px] text-mut">{tr("版本、平台、当前线路和播放失败原因始终记录；开关只额外记录拖动与缓冲细节")}</div>
                {playbackLog.error && <div role="alert" className="text-[12px] text-danger">{playbackLog.error}</div>}
              </div>
              <Toggle desktop label={tr("播放诊断日志")} on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? tr("已开启播放诊断，请复现问题") : tr("已关闭播放诊断，已有日志保留"), "ok")).catch(() => toast(tr("日志设置保存失败，请重试"), "info")); }} />
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || exportingLog} onClick={async () => {
              setExportingLog(true);
              try {
                const res = await exportPlaybackLog({ title: tr("HGhubX 诊断日志"), isMobile, platform });
                if (res.method === "cancelled") return;
                const size = formatLogSize(res.bytes);
                if (res.method === "share") toast(tr("已调起分享（{0}）", size), "ok");
                else if (res.method === "reveal") toast(tr("诊断日志已保存并打开位置（{0}）", size), "ok");
                else if (res.path && !isMobile) toast(tr("诊断日志已保存（{0}）：{1}", size, res.path), "ok");
                else toast(tr("诊断日志已导出（{0}）", size), "ok");
              } catch (e) {
                toast((e as Error).message ? tr((e as Error).message) : tr("导出日志失败"), "info");
              } finally {
                setExportingLog(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IShare size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{exportingLog ? tr("正在导出…") : tr("导出诊断日志")}</div>
                <div className="text-[12px] text-mut">{(isMobile || platform === "harmony") ? tr("导出完整日志（含轮转与错误记录），直接调起系统分享") : tr("导出完整日志到下载目录并打开位置")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("日志上限")}</div>
                <div className="text-[12px] text-mut">{logUnlimited
                  ? tr("当前不限制日志大小，建议空间充足时使用")
                  : tr("超出 {0} 后自动轮转旧日志", formatCacheLimitLabel(logLimitMb))}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("日志上限")}
                activeIndex={LOG_LIMIT_TIERS.indexOf(logLimitMb as typeof LOG_LIMIT_TIERS[number])}>
                {LOG_LIMIT_TIERS.map((mb) => (
                  <Button key={mb} type="button" disabled={!playbackLog.ready || playbackLog.pending || logSavingLimit} aria-pressed={logLimitMb === mb}
                    onClick={() => {
                      if (!playbackLog.ready || playbackLog.pending || logSavingLimit || logLimitMb === mb) return;
                      setLogSavingLimit(true);
                      void setPlaybackLogLimit(mb)
                        .then(() => {
                          toast(mb === 0
                            ? tr("日志上限已设为无上限")
                            : tr("日志上限已设为 {0}", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(e instanceof Error && e.message ? tr(e.message) : tr("保存失败，请重试"), "info"))
                        .finally(() => setLogSavingLimit(false));
                    }}>
                    {formatCacheLimitLabel(mb)}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || clearingLog}
              onClick={() => { setClearLogError(""); void refreshPlaybackLogStatus(); setClearLogOpen(true); }}
              className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("清理日志")}</div>
                <div className="text-[12px] text-mut">{playbackLog.usedBytes > 0
                  ? (logUnlimited
                      ? tr("当前已占用 {0} · 无上限", formatLogSize(playbackLog.usedBytes))
                      : tr("当前已占用 {0} / {1}", formatLogSize(playbackLog.usedBytes), formatCacheLimitLabel(logLimitMb)))
                  : (logUnlimited
                      ? tr("当前无日志占用 · 上限无上限")
                      : tr("当前无日志占用 · 上限 {0}", formatCacheLimitLabel(logLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {playbackLog.path && <SettingsDisclosure title={tr("查看日志保存位置")} icon={<IFileText size={16} />}>
              {playbackLog.path}
            </SettingsDisclosure>}
          </>)}
          {section("about", aboutSummary, <>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IRefresh size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("版本更新")}</div>
                <div className="text-[12px] text-mut">{tr("关闭后不再检查更新，包括手动检查")}</div>
              </div>
              <Toggle desktop on={updateEnabled} onChange={setUpdateEnabled} label={tr("版本更新")} />
            </div>
            <AppUpdateSettings available={appUpdate} enabled={updateEnabled} />
            <Button onClick={() => setAbout(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("关于 HGhubX")}</div>
                <div className="text-[12px] text-mut">{tr("版本 {0} · 仅限非商业使用", APP_VERSION)}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setAgreementOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILockF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("使用条款与免责声明")}</div>
                <div className="text-[12px] text-mut">{tr("查看完整协议与中国大陆下载传播限制")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>)}
              </>
              {searchActive && searchHits === 0 && (
                <Empty
                  icon={<ISearch size={24} />}
                  title={tr("未找到匹配的设置项")}
                  action={tr("清空搜索")}
                  onAction={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}
                />
              )}
            </div>
          </div>

          {isMobile && <div className="text-center text-[12px] text-dim mt-5">{tr("HGhubX {0} · {1} 客户端", APP_VERSION, platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "harmony" ? "HarmonyOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows")}</div>}
        </div>
      </div>
      <ScrollEdgeButtons
        target={scrollRef}
        inset="page"
        active={!about && !agreementOpen && !clearOpen && !clearLogOpen && !lineOpen && !sourceOpen && !qrOpen && diagReport === null}
      />

      {capabilities.lines && <LinePicker open={lineOpen} onClose={() => { setLineOpen(false); readLine(); }} />}
      <SourceManager open={sourceOpen} onClose={() => { setSourceOpen(false); readSource(); }} />
      {isMobile && <TvQrSyncModal open={qrOpen} initialView={pairedCount > 0 ? "hub" : "scan"} onClose={() => { setQrOpen(false); readSource(); refreshPeers(); }} onSuccess={() => { readSource(); refreshPeers(); }} />}

      <Modal label={tr("使用条款与免责声明")} open={agreementOpen} onClose={() => setAgreementOpen(false)} width={680}>
        <div className="flex flex-col min-h-0 max-h-[78dvh]">
          <div className="shrink-0 flex items-center justify-between gap-3 p-4 border-b border-s3">
            <h2 className="text-[17px] font-bold text-on">{tr("使用条款与免责声明")}</h2>
            <Button className="ios-icon-button" aria-label={tr("关闭")} onClick={() => setAgreementOpen(false)}><IClose size={18} /></Button>
          </div>
          <div className="flex-1 min-h-0 scroll-y p-4 select-text" tabIndex={0} aria-label={tr("协议正文")}>
            <p className="text-[12px] text-mut mb-4">{tr("协议版本 {0} · 查看协议不会更改本机确认记录", USAGE_AGREEMENT_VERSION)}</p>
            <UsageAgreementText />
          </div>
        </div>
      </Modal>

      <Modal label={tr("网络诊断报告")} open={diagReport !== null} onClose={() => setDiagReport(null)} width={520}>
        <div className="p-5">
          <h2 className="text-[15px] font-bold text-on">{tr("网络诊断报告")}</h2>
          <p className="text-[13px] text-mut mt-2">{tr("诊断已完成，自动复制未成功。可以重试复制，或在下方选择报告文字。")}</p>
          <TextArea readOnly aria-label={tr("网络诊断报告")} value={diagReport ?? ""}
            className="w-full h-64 mt-3 p-3 rounded-(--r-sm) bg-s3 text-[12px] text-on resize-none" />
          <div className="flex gap-2 mt-4">
            <Button variant="secondary" onClick={() => setDiagReport(null)} className="flex-1 min-h-11">{tr("关闭")}</Button>
            <Button variant="primary" disabled={copyingReport} onClick={async () => {
              if (diagReport === null) return;
              setCopyingReport(true);
              try { await copyText(diagReport); toast(tr("网络诊断报告已复制"), "ok"); setDiagReport(null); }
              catch { toast(tr("复制失败，请选择报告文字手动复制"), "info"); }
              finally { setCopyingReport(false); }
            }} className="flex-1 min-h-11">{copyingReport ? tr("正在复制…") : tr("复制报告")}</Button>
          </div>
        </div>
      </Modal>

      <AboutView
        open={about}
        onClose={() => setAbout(false)}
        onOpenAgreement={() => setAgreementOpen(true)}
        wide={wide}
      />

      <Modal label={tr("清理缓存")} open={clearOpen} onClose={() => { if (!clearBusy.current) setClearOpen(false); }} width={330}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">{tr("清理缓存")}</div>
          <p className="text-[13px] text-mut leading-relaxed mt-2">
            {cacheUnlimited
              ? tr("将彻底清理已缓存的图片、视频缓冲与网页媒体文件，释放占用空间。当前上限为无上限；登录状态、收藏、观看记录与设置均会保留。")
              : tr("将彻底清理已缓存的图片、视频缓冲与网页媒体文件，释放占用空间。超出 {0} 时也会自动淘汰较早缓存；登录状态、收藏、观看记录与设置均会保留。", formatCacheLimitLabel(cacheLimitMb))}
          </p>
          {clearError && <p role="alert" className="text-[13px] text-danger mt-3">{clearError}</p>}
          <div className="flex gap-2 mt-5">
            <Button variant="secondary" disabled={clearing} onClick={() => setClearOpen(false)} className="flex-1 min-h-11">{tr("取消")}</Button>
            <Button variant="primary" disabled={clearing} onClick={async () => {
              if (clearBusy.current) return;
              clearBusy.current = true;
              setClearing(true); setClearError("");
              try {
                const res = await api.clearCache();
                clearFavoriteSnapshots();
                await readCache();
                setClearOpen(false);
                toast(
                  res.freedBytes && res.freedBytes > 0
                    ? tr("缓存已清理，释放 {0}", formatCacheBytes(res.freedBytes))
                    : tr("缓存已清理"),
                  "ok",
                );
              } catch (error) {
                setClearError(error instanceof Error ? error.message : String(error || tr("清理失败，请重试")));
              } finally { clearBusy.current = false; setClearing(false); }
            }} className="flex-1 min-h-11 font-semibold">
              {clearing ? tr("清理中…") : tr("确定清理")}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal label={tr("清理日志")} open={clearLogOpen} onClose={() => { if (!clearLogBusy.current) setClearLogOpen(false); }} width={330}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">{tr("清理日志")}</div>
          <p className="text-[13px] text-mut leading-relaxed mt-2">
            {logUnlimited
              ? tr("将清理本机保存的播放诊断日志、基础错误日志及临时导出文件，释放占用空间。当前上限为无上限；诊断开关、上限设置与账号数据均会保留。")
              : tr("将清理本机保存的播放诊断日志、基础错误日志及临时导出文件，释放占用空间。超出 {0} 时也会自动轮转旧日志；诊断开关、上限设置与账号数据均会保留。", formatCacheLimitLabel(logLimitMb))}
          </p>
          {clearLogError && <p role="alert" className="text-[13px] text-danger mt-3">{clearLogError}</p>}
          <div className="flex gap-2 mt-5">
            <Button variant="secondary" disabled={clearingLog} onClick={() => setClearLogOpen(false)} className="flex-1 min-h-11">{tr("取消")}</Button>
            <Button variant="primary" disabled={clearingLog} onClick={async () => {
              if (clearLogBusy.current) return;
              clearLogBusy.current = true;
              setClearingLog(true); setClearLogError("");
              try {
                const res = await clearPlaybackLog();
                setClearLogOpen(false);
                toast(
                  res.freedBytes > 0
                    ? tr("日志已清理，释放 {0}", formatLogSize(res.freedBytes))
                    : tr("日志已清理"),
                  "ok",
                );
              } catch (error) {
                setClearLogError(error instanceof Error ? error.message : String(error || tr("清理失败，请重试")));
              } finally { clearLogBusy.current = false; setClearingLog(false); }
            }} className="flex-1 min-h-11 font-semibold">
              {clearingLog ? tr("清理中…") : tr("确定清理")}
            </Button>
          </div>
        </div>
      </Modal>

    </div>
  );
}

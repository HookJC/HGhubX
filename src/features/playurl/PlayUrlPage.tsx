import { lazy, Suspense, useState } from "react";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IBack, ILink, IPlayF, ITrash } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { useStore } from "../../shared/model/store";
import { Loader } from "../../shared/ui/ios/effects";

const Player = lazy(() => import("../playback/Player"));

const RECENT_KEY = "hghubx:playurl:recent";
const RECENT_MAX = 8;

function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function writeRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); } catch { /* 存不下就只影响历史列表 */ }
}

/** 只接受 http(s) 直链，顺手去掉首尾空白与误粘贴的引号。 */
function normalizeUrl(raw: string): string {
  return raw.trim().replace(/^[<"']+|[>"']+$/g, "").trim();
}

function isPlayableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.host;
  } catch {
    return false;
  }
}

/**
 * 设置页同款页面：左侧栏「播放」→ 右侧填 m3u8/mp4 直链 → 转到首页全屏播放。
 * 直链交给首页的 CustomPlayView，由它用正式播放器（hls.js + 本地代理）放，
 * 所以防盗链/分片请求都跟站内视频走同一条链路。
 */
export default function PlayUrlPage({ onBack, wide = false }: { onBack: () => void; wide?: boolean }) {
  const { setCustomPlay, setTab, toast } = useStore();
  const [url, setUrl] = useState("");
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [error, setError] = useState("");

  const play = (raw: string) => {
    const next = normalizeUrl(raw);
    if (!next) { setError(tr("请先填入播放地址")); return; }
    if (!isPlayableUrl(next)) { setError(tr("地址需要以 http:// 或 https:// 开头，且指向 m3u8 / mp4 直链")); return; }
    setError("");
    const list = [next, ...recent.filter(item => item !== next)].slice(0, RECENT_MAX);
    setRecent(list);
    writeRecent(list);
    setCustomPlay({ url: next });
    setTab("home");
  };

  const removeRecent = (target: string) => {
    const list = recent.filter(item => item !== target);
    setRecent(list);
    writeRecent(list);
  };

  const twoColumn = wide;
  return <div className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0">
      <div className="ios-subpage-bar">
        <Button onClick={onBack} aria-label={tr("返回")} className="ios-nav-btn"><IBack size={20} /></Button>
        <h1 className="text-[17px] font-bold text-on">{tr("播放")}</h1>
      </div>
    </div>
    <div className="ios-page-body flex-1 min-h-0 scroll-y pt-3 pb-10">
      <div className={`grid items-start gap-3 ${twoColumn ? "min-[1020px]:grid-cols-[minmax(0,1.12fr)_minmax(0,1fr)]" : ""}`}>
        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><ILink size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("播放地址")}</div>
                <div className="text-[12px] text-mut">{tr("填 m3u8（或 mp4）直链，回车或点按钮转到首页全屏播放")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row flex-wrap" style={{ gap: 10 }}>
                  <Input
                    value={url}
                    onChange={(e) => { setUrl(e.target.value); if (error) setError(""); }}
                    placeholder="https://example.com/hls/index.m3u8"
                    aria-label={tr("播放地址")}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="w-full"
                    onKeyDown={(e) => { if (e.key === "Enter") play(url); }}
                    data-playurl-input=""
                  />
                  <div className="flex w-full flex-wrap items-center gap-2">
                    <Button variant="primary"
                      className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-(--r-ctl) px-5 text-[14px] font-semibold"
                      onClick={() => play(url)}>
                      <IPlayF size={15} />{tr("在首页播放")}
                    </Button>
                    <Button variant="secondary"
                      className="inline-flex h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-(--r-ctl) px-5 text-[13px]"
                      onClick={() => { setUrl(""); setError(""); }} disabled={!url && !error}>
                      {tr("清空")}
                    </Button>
                  </div>
                  {error && <div role="alert" className="w-full text-[12px] text-red-400">{error}</div>}
                </div>
              </div>
            </div>
          </div>
          <p className="mt-2 px-1 text-[12px] leading-relaxed text-mut">
            {tr("地址只在本机播放，不会上传；播放走和站内视频相同的链路（本地代理、缓存时长、超时配置都生效），首页左上角「返回」可退回推荐。")}
          </p>
        </section>

        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IPlayF size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("最近播放")}</div>
                <div className="text-[12px] text-mut">{tr("点一行填回输入框，最多留 {0} 条", String(RECENT_MAX))}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                {recent.length === 0 && <div className="ios-settings-row">
                  <div className="text-[13px] text-mut">{tr("还没有记录，播放过的地址会留在这里")}</div>
                </div>}
                {recent.map(item => <div key={item} className="ios-settings-row" data-playurl-recent="">
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => { setUrl(item); setError(""); }}>
                    <div className="truncate text-[13px] text-on">{item}</div>
                  </button>
                  <Button aria-label={tr("删除这条记录")} className="ios-icon-button shrink-0" onClick={() => removeRecent(item)}>
                    <ITrash size={15} />
                  </Button>
                </div>)}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>;
}

/** 首页的自定义播放：占满首页内容区，正式播放器 + 一条返回栏。 */
export function CustomPlayView({ url, onClose }: { url: string; onClose: () => void }) {
  const { muted, volume, ambientGlow, balanceVolume } = useStore();
  return <div className="absolute inset-0 bg-black flex flex-col" data-custom-play="">
    <div className="flex shrink-0 items-center gap-3 px-4 py-2.5" style={{ paddingTop: "max(10px, var(--sat, 10px))" }}>
      <Button onClick={onClose} className="ios-nav-btn shrink-0" aria-label={tr("返回推荐")}><IBack size={20} /></Button>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold leading-tight text-on">{tr("自定义播放")}</div>
        <div className="truncate text-[11px] leading-tight text-mut">{url}</div>
      </div>
    </div>
    <div className="relative flex-1 min-h-0">
      <Suspense fallback={<div className="absolute inset-0 flex items-center justify-center"><Loader className="w-9 h-9 spinner" /></div>}>
        <Player src={url} autoPlay active controls muted={muted} volume={volume}
          ambientGlow={ambientGlow} balanceVolume={balanceVolume} className="w-full h-full"
          diagnosticContext={{ view: "custom_play" }} />
      </Suspense>
    </div>
  </div>;
}
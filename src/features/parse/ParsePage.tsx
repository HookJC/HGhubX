import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { copyText } from "../../shared/lib/clipboard";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IBack, IFolder, ILink, IList, IPlayF, IRefresh, IScan } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { useStore } from "../../shared/model/store";
import {
  EMPTY_PARSE_DRAFT, PARSE_DRAFT_KEY, PLAY_DRAFT_KEY,
  readDraft, writeDraft, type ParseDraft, type PlayDraft,
} from "../../shared/storage/storage";

type ParseEpisode = { name?: string; addr?: string };
type ParseData = {
  name?: string;
  desc?: string;
  director?: string;
  actor?: string;
  class?: string;
  area?: string;
  year?: string;
  rating?: string;
  list?: ParseEpisode[];
};
type ParseRunResult = {
  data: ParseData;
  stderr: string;
  stdout: string;
  command: string;
  output: string;
  cached: boolean;
  cacheFile: string;
  parsedCount: number;
  reusedCount: number;
};
type RunInfo = {
  command: string;
  output: string;
  stderr: string;
  cached: boolean;
  cacheFile: string;
  parsedCount: number;
  reusedCount: number;
};

const errText = (err: unknown) =>
  typeof err === "string" ? err : (err as { message?: string } | null)?.message || String(err);

/** 草稿里的执行信息逐字段补齐，避免旧结构渲染出 undefined。 */
function normalizeRunInfo(value: unknown): RunInfo | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<RunInfo>;
  return {
    command: typeof v.command === "string" ? v.command : "",
    output: typeof v.output === "string" ? v.output : "",
    stderr: typeof v.stderr === "string" ? v.stderr : "",
    cached: v.cached === true,
    cacheFile: typeof v.cacheFile === "string" ? v.cacheFile : "",
    parsedCount: Number(v.parsedCount) || 0,
    reusedCount: Number(v.reusedCount) || 0,
  };
}

function normalizeResult(value: unknown): ParseData | null {
  return value && typeof value === "object" ? (value as ParseData) : null;
}

/** 拼脚本绝对路径：Windows 同时接受 / 与 \，统一用 / 避免转义。 */
function scriptPath(dir: string, script: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${script}`;
}

/** 左侧栏「解析」：调用本机 Python 脚本提取影视列表，并把 JSON 展示成页面元素。 */
export default function ParsePage({ onBack }: { onBack: () => void }) {
  const { setCustomPlay, setTab, openRootPage, toast } = useStore();
  // 切到别的页面再回来（以及重启）都保留填写内容与上次解析结果。
  const [initial] = useState<ParseDraft>(() => readDraft(PARSE_DRAFT_KEY, EMPTY_PARSE_DRAFT));
  const [url, setUrl] = useState(initial.url);
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [dir, setDir] = useState(initial.dir);
  const [scripts, setScripts] = useState<string[]>([]);
  const [script, setScript] = useState(initial.script);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ParseData | null>(normalizeResult(initial.result));
  const [runInfo, setRunInfo] = useState<RunInfo | null>(normalizeRunInfo(initial.runInfo));

  useEffect(() => {
    writeDraft(PARSE_DRAFT_KEY, { url, start, end, dir, script, result, runInfo });
  }, [url, start, end, dir, script, result, runInfo]);

  const loadScripts = async (target: string) => {
    try {
      const list = await invoke<string[]>("parse_list_scripts", { dir: target });
      setScripts(list);
      setScript((current) => (list.includes(current) ? current : list[0] ?? ""));
      return list;
    } catch {
      setScripts([]);
      setScript("");
      return [];
    }
  };

  useEffect(() => {
    let alive = true;
    void invoke<string>("parse_scripts_dir")
      .then((detected) => {
        if (!alive) return;
        // 已保存的脚本目录优先，避免切回来时把用户填的目录覆盖成自动探测值。
        const saved = initial.dir.trim();
        if (!saved) setDir(detected);
        return loadScripts(saved || detected);
      })
      .catch(() => { /* 目录探测失败时保留输入框，用户可手动选择 */ });
    return () => { alive = false; };
    // 只在挂载时探测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickDir = async () => {
    try {
      const picked = await invoke<string | null>("parse_pick_dir", { current: dir });
      if (picked) {
        setDir(picked);
        await loadScripts(picked);
      }
    } catch (err) {
      toast(errText(err), "info");
    }
  };

  /** force=true 时忽略缓存、整段重新解析；正常运行时已缓存的剧集会自动跳过。 */
  const run = async (force = false) => {
    const target = url.trim();
    if (!target) { setError(tr("请先填入待解析页面地址")); return; }
    if (!script) { setError(tr("请先选择解析脚本")); return; }
    const s = Number(start);
    const e = Number(end);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s) {
      setError(tr("起始与结束需要是正整数，且结束不小于起始"));
      return;
    }
    const max = e - s + 1;
    setError("");
    setBusy(true);
    try {
      const res = await invoke<ParseRunResult>("parse_run", {
        script: scriptPath(dir, script),
        url: target,
        start: s,
        max,
        force,
      });
      setResult(res.data);
      setRunInfo({
        command: res.command,
        output: res.output,
        stderr: res.stderr || res.stdout,
        cached: res.cached,
        cacheFile: res.cacheFile,
        parsedCount: res.parsedCount,
        reusedCount: res.reusedCount,
      });
      toast(res.cached ? tr("已使用缓存，跳过重复解析") : tr("解析完成"), "ok");
    } catch (err) {
      setError(`${tr("解析失败")}：${errText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const episodeName = (ep: ParseEpisode, index: number) =>
    ep.name || tr("第 {0} 集", String(index + 1));

  /** 剧集名按钮：直接首页播放，并把影视名 / 剧集名带到下载参数。 */
  const playEpisode = (ep: ParseEpisode, index: number) => {
    const addr = ep.addr || "";
    if (!addr) return;
    setCustomPlay({
      url: addr,
      dir: (result?.name || "").trim(),
      name: episodeName(ep, index),
    });
    setTab("home");
  };

  /** 「播放」按钮：把链接填入播放页（地址 / 目录=影视名 / 名称=剧集名）并切过去。 */
  const fillPlayPage = (ep: ParseEpisode, index: number) => {
    const addr = ep.addr || "";
    if (!addr) return;
    const draft: PlayDraft = {
      url: addr,
      dir: (result?.name || "").trim(),
      name: episodeName(ep, index),
    };
    writeDraft(PLAY_DRAFT_KEY, draft);
    openRootPage({ kind: "playurl" });
    toast(tr("已填入播放页地址"), "ok");
  };
  const copyAddr = (addr: string) => {
    if (!addr) return;
    void copyText(addr).then(
      () => toast(tr("已复制视频地址"), "ok"),
      () => toast(tr("复制失败，请重试"), "info"),
    );
  };

  const episodes = Array.isArray(result?.list) ? result!.list! : [];
  const infoRows: [string, string][] = [
    [tr("导演"), result?.director ?? ""],
    [tr("主演"), result?.actor ?? ""],
    [tr("分类"), result?.class ?? ""],
    [tr("地区"), result?.area ?? ""],
    [tr("年份"), result?.year ?? ""],
    [tr("评分"), result?.rating ?? ""],
  ];

  return <div className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0">
      <div className="ios-subpage-bar">
        <Button onClick={onBack} aria-label={tr("返回")} className="ios-nav-btn"><IBack size={20} /></Button>
        <h1 className="text-[17px] font-bold text-on">{tr("解析")}</h1>
      </div>
    </div>
    <div className="ios-page-body flex-1 min-h-0 scroll-y pt-3 pb-10">
      <div className="flex flex-col gap-3">
        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><ILink size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("待解析页面")}</div>
                <div className="text-[12px] text-mut">{tr("填入影片播放页或详情页地址")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row flex-wrap" style={{ gap: 10 }}>
                  <Input value={url} onChange={(e) => { setUrl(e.target.value); if (error) setError(""); }}
                    placeholder="https://apkuanghong.com/play/230-1-1.html"
                    aria-label={tr("待解析页面")} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                    className="w-full" onKeyDown={(e) => { if (e.key === "Enter" && !busy) void run(); }}
                    data-parse-url="" />
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IList size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("剧集范围")}</div>
                <div className="text-[12px] text-mut">{tr("结束减起始加一即为脚本的最大数量")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", alignItems: "start", gap: "14px 16px" }}>
                  <div className="flex min-w-0 w-full items-center gap-2">
                    <div className="shrink-0 text-[13px] text-on">{tr("起始")}</div>
                    <Input type="number" min={1} value={start} onChange={(e) => setStart(e.target.value)}
                      aria-label={tr("起始")} className="min-w-0 flex-1" data-parse-start="" />
                  </div>
                  <div className="flex min-w-0 w-full items-center gap-2">
                    <div className="shrink-0 text-[13px] text-on">{tr("结束")}</div>
                    <Input type="number" min={1} value={end} onChange={(e) => setEnd(e.target.value)}
                      aria-label={tr("结束")} className="min-w-0 flex-1" data-parse-end="" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IFolder size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("解析脚本")}</div>
                <div className="text-[12px] text-mut">{tr("脚本目录里的 .py 文件，点选后运行")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row flex-wrap" style={{ gap: 8 }}>
                  <Input value={dir} onChange={(e) => setDir(e.target.value)}
                    onBlur={() => { void loadScripts(dir); }}
                    placeholder={tr("脚本目录")} aria-label={tr("脚本目录")}
                    spellCheck={false} autoCapitalize="off" autoCorrect="off"
                    className="min-w-0 flex-1" data-parse-dir="" />
                  <Button variant="secondary" className="shrink-0" onClick={() => void pickDir()}>
                    {tr("浏览")}
                  </Button>
                  <Button variant="secondary" className="shrink-0" aria-label={tr("刷新")} onClick={() => void loadScripts(dir)}>
                    <IRefresh size={15} />
                  </Button>
                </div>
                {/* 脚本按钮按列自适应等宽铺开：行内左右有内边距，按钮之间留间隙 */}
                <div className="ios-settings-row"
                  style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
                  {scripts.length === 0 && <div className="text-[12px] text-mut">{tr("该目录下没有 .py 脚本")}</div>}
                  {scripts.map((item) => <Button key={item}
                    variant={item === script ? "primary" : "secondary"}
                    className="min-w-0 w-full" style={{ paddingInline: 14 }}
                    onClick={() => setScript(item)}>
                    <span className="truncate">{item}</span>
                  </Button>)}
                </div>
              </div>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
            <Button variant="primary" disabled={busy} onClick={() => void run()}
              className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-(--r-ctl) px-5 text-[14px] font-semibold">
              {busy ? <Loader className="h-4 w-4 spinner" /> : <IScan size={16} />}
              {busy ? tr("解析中…") : tr("运行")}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => void run(true)}
              className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-(--r-ctl) px-4 text-[13px] font-semibold">
              <IRefresh size={15} />
              {tr("忽略缓存重新解析")}
            </Button>
            {error && <div role="alert" className="text-[12px] text-red-400">{error}</div>}
          </div>
          <p className="mt-2 px-1 text-[12px] leading-relaxed text-mut">
            {tr("运行命令")}: python {script || "脚本.py"} {url || "地址"} --start {start} --max {Math.max(0, Number(end) - Number(start) + 1) || 1} -o {tr("输出文件")}
          </p>
        </section>

        {result && <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IScan size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{result.name || tr("解析结果")}</div>
                <div className="text-[12px] text-mut">{tr("影片信息")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "8px 16px" }}>
                  {infoRows.filter(([, value]) => value).map(([label, value]) => <div key={label} className="flex min-w-0 items-start gap-2">
                    <span className="shrink-0 text-[12px] text-mut">{label}</span>
                    <span className="min-w-0 break-words text-[12px] text-on">{value}</span>
                  </div>)}
                </div>
                {result.desc && <div className="ios-settings-row">
                  <div className="min-w-0">
                    <div className="mb-1 text-[12px] text-mut">{tr("简介")}</div>
                    <div className="text-[13px] leading-relaxed text-on">{result.desc}</div>
                  </div>
                </div>}
              </div>
            </div>
          </div>
        </section>}

        {result && <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IPlayF size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("剧集列表")}</div>
                <div className="text-[12px] text-mut">{tr("共 {0} 集", String(episodes.length))}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                {episodes.length === 0 && <div className="ios-settings-row">
                  <div className="text-[13px] text-mut">{tr("暂无解析结果")}</div>
                </div>}
                {episodes.map((ep, index) => {
                  const addr = ep.addr || "";
                  return <div key={`${ep.name}-${index}`} className="ios-settings-row" data-parse-episode="">
                    <Button variant="secondary" className="shrink-0" disabled={!addr}
                      onClick={() => playEpisode(ep, index)}>
                      {episodeName(ep, index)}
                    </Button>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11px] text-mut">{addr || tr("无地址")}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button variant="secondary" disabled={!addr}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px]"
                        aria-label={tr("播放")} onClick={() => fillPlayPage(ep, index)}>
                        <IPlayF size={13} />{tr("播放")}
                      </Button>
                      <Button aria-label={tr("复制地址")} className="ios-icon-button shrink-0"
                        disabled={!addr} onClick={() => copyAddr(addr)}>
                        <ILink size={15} />
                      </Button>
                    </div>
                  </div>;
                })}
              </div>
            </div>
          </div>
        </section>}

        {runInfo && <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IRefresh size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("执行信息")}</div>
                <div className="text-[12px] text-mut">{tr("便于核对脚本调用参数")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                {/* ios.css 的 .ios-settings-row 会在列布局下把子项居中，这里用内联样式强制拉伸 + 左对齐 */}
                <div className="ios-settings-row flex-col items-stretch"
                  style={{ gap: 6, alignItems: "stretch", textAlign: "left" }}>
                  <div className="text-[11px] text-mut">{tr("缓存状态")}</div>
                  <div className="break-all text-[11px] text-on">
                    {runInfo.cached
                      ? tr("缓存命中，未运行脚本")
                      : tr("已解析 {0} 集，复用缓存 {1} 集", String(runInfo.parsedCount), String(runInfo.reusedCount))}
                  </div>
                  {runInfo.command && <>
                    <div className="mt-1 text-[11px] text-mut">{tr("命令")}</div>
                    <div className="whitespace-pre-wrap break-all text-[11px] text-on">{runInfo.command}</div>
                  </>}
                  {runInfo.output && <>
                    <div className="mt-1 text-[11px] text-mut">{tr("输出文件")}</div>
                    <div className="whitespace-pre-wrap break-all text-[11px] text-on">{runInfo.output}</div>
                  </>}
                  <div className="mt-1 text-[11px] text-mut">{tr("缓存文件")}</div>
                  <div className="break-all text-[11px] text-on">{runInfo.cacheFile}</div>
                  {runInfo.stderr && <>
                    <div className="mt-1 text-[11px] text-mut">{tr("脚本输出")}</div>
                    <div className="whitespace-pre-wrap break-all text-[11px] text-on">{runInfo.stderr}</div>
                  </>}
                </div>
              </div>
            </div>
          </div>
        </section>}
      </div>
    </div>
  </div>;
}

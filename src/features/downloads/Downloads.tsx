import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Empty } from "../../shared/ui/ui";
import { IBack, ICheck, IDownload, IFolder, IPauseF, IPlayF, IRefresh, ITrash } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { useStore } from "../../shared/model/store";
import {
  bulkDownload, getDownloadPrefs, getDownloadTasks, openDownload, refreshDownloadTasks,
  revealDownload, subscribeDownloadPrefs, subscribeDownloadTasks,
} from "../../shared/lib/localDownload";
import type { LocalDownloadBulkAction, LocalDownloadTask } from "../../shared/api/api";

type Tab = "active" | "done";

/** 一次渲染多少条；已完成的历史可能有上百条，全量渲染会拖慢每 800ms 的轮询。 */
const PAGE_SIZE = 40;

const fmtSize = (bytes: number) => {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

const fmtElapsed = (ms: number) => {
  if (!ms) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}m`;
};

const clock = (ms: number) => {
  if (!ms) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** 今天开始的只写时分，省一点横向空间。 */
const clockShort = (ms: number) => {
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? clock(ms).slice(-5) : clock(ms);
};

const fmtSpeed = (bps: number) => (bps > 0 ? `${fmtSize(bps)}/s` : "");

function TaskCard({ task, selectMode, selected, confirming, onToggle, onAct, onClearFile, onPlay, onOpen }: {
  task: LocalDownloadTask;
  selectMode: boolean;
  selected: boolean;
  /** 有确认条挂着：本项的删除入口先收起。 */
  confirming: boolean;
  onToggle: () => void;
  onAct: (action: LocalDownloadBulkAction) => void;
  onClearFile: () => void;
  onPlay: () => void;
  onOpen: () => void;
}) {
  const active = !task.finished;
  const paused = task.paused || task.phase === "paused";
  const percent = Math.max(0, Math.min(100, task.percent ?? 0));
  const queued = task.phase === "queued" || task.phase === "paused";
  const indeterminate = active && !queued && task.percent === null;
  const barTone = queued || task.phase === "error" || task.phase === "canceled" ? "is-idle" : "";
  const pct = task.percent === null ? "" : ` ${task.percent}%`;
  const status = paused ? `${tr("已暂停")}${pct}`
    : task.phase === "done" ? tr("已完成")
    : task.phase === "canceled" ? tr("已取消")
    : task.phase === "error" ? tr("失败")
    : task.phase === "preparing" ? tr("解析地址…")
    : task.phase === "remuxing" ? tr("转封装中…")
    : queued ? tr("排队中")
    : `${tr("下载中")}${pct}`;
  const speed = active ? fmtSpeed(task.bytesPerSec) : "";
  const segments = task.totalSegments > 0 ? `${task.segments}/${task.totalSegments} ${tr("片")}` : "";

  /* 一条任务压成「时间 · 标题 · 速度 · 状态 · 体积 · 按钮」一行，按钮贴右，下面只留一根细进度条。 */
  return (
    <Surface className={`ios-dl-card is-compact rounded-[14px] bg-s1${selected ? " is-selected" : ""}`}
      onClick={selectMode ? onToggle : undefined}>
      <div className="flex items-center gap-2 min-w-0">
        {selectMode && (
          <span className={`ios-dl-check shrink-0${selected ? " is-on" : ""}`} aria-hidden="true">
            {selected && <ICheck size={12} strokeWidth={3} />}
          </span>
        )}
        {task.startedMs > 0 && (
          <span className="shrink-0 text-[11.5px] text-dim tabular-nums" title={clock(task.startedMs)}>
            {clockShort(task.startedMs)}
          </span>
        )}
        <span className="flex-1 min-w-0 text-[13.5px] font-semibold text-on truncate" title={task.title}>
          {task.title || tr("未命名任务")}
        </span>
        {speed && <span className="shrink-0 text-[11.5px] tabular-nums" style={{ color: "var(--p-accent)" }}>{speed}</span>}
        <span className={`shrink-0 text-[11.5px] tabular-nums ${active && paused ? "text-[#ffd666]" : "text-mut"}`}
          title={task.error ?? undefined}>{status}</span>
        {task.phase === "error" && task.error && (
          <span className="hidden min-[700px]:block shrink min-w-0 max-w-[280px] truncate text-[11px] text-dim"
            title={task.error}>{task.error}</span>
        )}
        <span className="shrink-0 text-[11.5px] text-dim tabular-nums">
          {fmtSize(task.downloaded)}
          {(segments || (!active && task.elapsedMs > 1500)) && (
            <span className="hidden min-[860px]:inline">
              {segments && ` · ${segments}`}
              {!active && task.elapsedMs > 1500 && ` · ${fmtElapsed(task.elapsedMs)}`}
            </span>
          )}
        </span>
        {!selectMode && (active ? (
          <div className="flex items-center gap-1.5 shrink-0">
            {paused ? (
              <Button className="ios-dl-action ios-dl-action-sm" onClick={() => onAct("resume")}>
                <IPlayF size={11} />{tr("继续")}
              </Button>
            ) : (
              <Button className="ios-dl-action ios-dl-action-sm" onClick={() => onAct("pause")}>
                <IPauseF size={11} />{tr("暂停")}
              </Button>
            )}
            <Button className="ios-dl-action ios-dl-action-quiet ios-dl-action-sm" onClick={() => onAct("remove")}>
              <ITrash size={12} />{tr("删除")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 shrink-0">
            {task.phase === "done" && task.path && (
              <>
                <Button className="ios-dl-action ios-dl-action-sm" onClick={onPlay}>
                  <IPlayF size={11} />{tr("播放")}
                </Button>
                <Button className="ios-dl-action ios-dl-action-sm" onClick={onOpen}>
                  <IFolder size={12} />{tr("打开")}
                </Button>
              </>
            )}
            {/* 确认条打开时把两个删除入口藏起来，避免连点或同时冒出两条确认 */}
            {!confirming && (
              <Button className="ios-dl-action ios-dl-action-quiet ios-dl-action-sm" onClick={() => onAct("remove")}>
                <ITrash size={12} />{tr("删除记录")}
              </Button>
            )}
            {!confirming && task.path && (
              <Button className="ios-dl-action ios-dl-action-danger ios-dl-action-sm" onClick={onClearFile}>
                <ITrash size={12} />{tr("删除并清文件")}
              </Button>
            )}
          </div>
        ))}
      </div>
      {active && (
        <div className={`ios-dl-bar is-thin mt-1.5 ${indeterminate ? "is-indeterminate" : ""} ${barTone}`}
          role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span style={{ width: `${indeterminate ? 12 : percent}%` }} />
        </div>
      )}
    </Surface>
  );
}

export default function Downloads({ onBack }: { onBack: () => void }) {
  const tasks = useSyncExternalStore(subscribeDownloadTasks, getDownloadTasks, getDownloadTasks);
  const prefs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs);
  const { downloadDir, toast } = useStore();
  const [tab, setTab] = useState<Tab>("active");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmIds, setConfirmIds] = useState<string[] | null>(null);
  const [shownCount, setShownCount] = useState(PAGE_SIZE);

  const activeTasks = tasks.filter((task) => !task.finished);
  const doneTasks = tasks.filter((task) => task.finished);
  const visible = tab === "active" ? activeTasks : doneTasks;
  const visibleKey = visible.map((task) => task.id).join("|");
  const shown = visible.slice(0, shownCount);
  const running = activeTasks.length;
  const dir = downloadDir.trim();

  const picked = visible.filter((task) => selected.includes(task.id));
  const pickedPaused = picked.filter((task) => task.paused || task.phase === "paused");
  const pickedRunning = picked.filter((task) => !(task.paused || task.phase === "paused"));

  const toggleSelect = (id: string) => {
    setSelected((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]);
  };

  const exitSelect = () => {
    setSelectMode(false);
    setSelected([]);
    setConfirmIds(null);
  };

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    setTab(next);
    setShownCount(PAGE_SIZE);
    exitSelect();
  };

  // 任务从「下载中」跑到「已完成」时，把已经不在当前分页里的选中项摘掉。
  useEffect(() => {
    setSelected((prev) => {
      const keep = visibleKey ? visibleKey.split("|") : [];
      const next = prev.filter((id) => keep.includes(id));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleKey]);

  useEffect(() => {
    if (visible.length === 0 && selectMode) exitSelect();
  }, [visible.length, selectMode]);

  const act = async (action: LocalDownloadBulkAction, ids: string[]) => {
    if (ids.length === 0) {
      toast(tr("先选几个任务"), "info");
      return;
    }
    const affected = await bulkDownload(action, ids);
    const text = action === "pause" ? tr("已暂停 {0} 个任务", affected)
      : action === "resume" ? tr("已继续 {0} 个任务", affected)
      : action === "removeWithFile" ? tr("已删除 {0} 个任务，文件一并清除", affected)
      : tr("已删除 {0} 个任务", affected);
    toast(text, "info");
    setConfirmIds(null);
    // 暂停/继续之后保留勾选，方便接着点另一个动作；删除后才把选中项摘掉。
    if (action === "remove" || action === "removeWithFile") {
      setSelected((prev) => prev.filter((id) => !ids.includes(id)));
    }
  };

  /** 打开完成文件：`play` 交给系统播放器，`reveal` 在资源管理器里选中它。 */
  const openFile = async (id: string, how: "play" | "reveal") => {
    const error = how === "play" ? await openDownload(id) : await revealDownload(id);
    if (error) toast(error, "info");
  };

  const allSelected = visible.length > 0 && picked.length === visible.length;
  const doneWithFile = picked.filter((task) => !!task.path).length;
  /** 确认条挂在哪一条上面；-1 表示要删的条目不在当前渲染范围内。 */
  const confirmAt = confirmIds ? shown.findIndex((task) => confirmIds.includes(task.id)) : -1;
  const confirmBar = confirmIds ? (
    <div className="ios-dl-confirm">
      {/* 按钮放左端：卡片上的「删除并清文件」在右端，点完手还在右边，按钮挪到左边就不会误点 */}
      <Button className="ios-dl-action" onClick={() => setConfirmIds(null)}>{tr("取消")}</Button>
      <Button className="ios-dl-action ios-dl-action-danger" onClick={() => void act("removeWithFile", confirmIds)}>
        {tr("删除文件")}
      </Button>
      <span className="flex-1 min-w-0 text-[12.5px] text-on">
        {tr("将删除 {0} 个任务记录并清除文件，无法恢复。", confirmIds.length)}
      </span>
    </div>
  ) : null;

  return <div className="ios-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
      <div className="ios-subpage-bar">
        <Button aria-label={tr("返回")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
        <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IDownload size={18} /></span>
        <div className="flex-1 min-w-0">
          <h1 className="text-[17px] font-bold text-on leading-tight">{tr("下载")}</h1>
          <div className="text-[12px] text-mut leading-tight mt-0.5 tabular-nums truncate">
            {tasks.length === 0
              ? (dir || tr("还没有配置下载目录"))
              : tr("{0} 个任务 · {1} 个进行中", tasks.length, running)}
          </div>
        </div>
        {visible.length > 0 && (
          <Button className="ios-dl-action" onClick={() => { if (selectMode) exitSelect(); else setSelectMode(true); }}>
            {selectMode ? tr("完成") : tr("选择")}
          </Button>
        )}
        <Button aria-label={tr("刷新")} onClick={() => void refreshDownloadTasks()} className="ios-nav-btn"><IRefresh size={18} /></Button>
      </div>
      <div className="pb-2.5" style={{
        marginLeft: "calc(var(--ios-page-inset, 18px) + var(--sal, 0px))",
        marginRight: "calc(var(--ios-page-inset, 18px) + var(--sar, 0px))",
      }}>
        <SegmentedControl aria-label={tr("下载任务分页")} activeIndex={tab === "active" ? 0 : 1}>
          {([["active", tr("下载中"), activeTasks.length], ["done", tr("已完成"), doneTasks.length]] as const).map(([key, label, count]) => (
            <Button key={key} aria-pressed={tab === key} onClick={() => switchTab(key)}>
              {label}<span className="ml-1 opacity-70 tabular-nums">{count}</span>
            </Button>
          ))}
        </SegmentedControl>
      </div>
      {selectMode && visible.length > 0 && (
        <div className="ios-dl-toolbar">
          <Button className="ios-dl-action" onClick={() => setSelected(allSelected ? [] : visible.map((task) => task.id))}>
            {allSelected ? tr("全不选") : tr("全选")}
          </Button>
          <span className="text-[12px] text-mut tabular-nums">{tr("已选 {0}", picked.length)}</span>
          {tab === "active" && pickedRunning.length > 0 && (
            <Button className="ios-dl-action" onClick={() => void act("pause", pickedRunning.map((task) => task.id))}>
              <IPauseF size={12} />{tr("暂停")}
            </Button>
          )}
          {tab === "active" && pickedPaused.length > 0 && (
            <Button className="ios-dl-action" onClick={() => void act("resume", pickedPaused.map((task) => task.id))}>
              <IPlayF size={12} />{tr("继续")}
            </Button>
          )}
          {picked.length > 0 && !confirmIds && (
            <Button className="ios-dl-action ios-dl-action-quiet" onClick={() => void act("remove", picked.map((task) => task.id))}>
              <ITrash size={14} />{tab === "active" ? tr("删除") : tr("删除记录")}
            </Button>
          )}
          {tab === "done" && doneWithFile > 0 && !confirmIds && (
            <Button className="ios-dl-action ios-dl-action-danger"
              onClick={() => setConfirmIds(picked.filter((task) => !!task.path).map((task) => task.id))}>
              <ITrash size={14} />{tr("删除并清文件")}
            </Button>
          )}
        </div>
      )}
    </div>
    <div className="flex-1 scroll-y pt-3.5 pb-8">
      {visible.length === 0 ? (
        tab === "active" ? (
          <Empty icon={<IDownload size={26} />} title={tasks.length === 0 ? tr("还没有下载任务") : tr("没有正在下载的任务")}
            sub={tasks.length === 0
              ? (dir
                ? tr("在播放页点下载按钮，任务会出现在这里；同时最多跑 {0} 个，其余排队。", prefs.limit)
                : tr("本地下载需要在「设置 → 播放 → 下载按钮」里配置本机目录。"))
              : tr("已完成的任务都在「已完成」里。")} />
        ) : (
          <Empty icon={<IDownload size={26} />} title={tr("还没有已完成的任务")}
            sub={tr("下载完成后会归档到这里，可单独删除记录或连同文件一起清除。")} />
        )
      ) : (
        <div className="flex flex-col gap-2.5 w-full">
          {tab === "active" && running > 0 && (
            <div className="text-[12px] text-mut px-1">
              {tr("同时最多 {0} 个任务并行，其余排队；可在「设置 → 下载按钮」里调整。", prefs.limit)}
            </div>
          )}
          {shown.map((task, index) => (
            <Fragment key={task.id}>
              {/* 确认条贴着本项显示：列表长了也不用滚回顶部 */}
              {index === confirmAt && confirmBar}
              <TaskCard task={task} selectMode={selectMode}
                selected={selected.includes(task.id)}
                confirming={!!confirmIds}
                onToggle={() => toggleSelect(task.id)}
                onAct={(action) => void act(action, [task.id])}
                onClearFile={() => setConfirmIds([task.id])}
                onPlay={() => void openFile(task.id, "play")}
                onOpen={() => void openFile(task.id, "reveal")} />
            </Fragment>
          ))}
          {/* 兜底：要删的那条被分页挡在外面时，确认条回到列表顶部 */}
          {confirmIds && confirmAt < 0 && confirmBar}
          {visible.length > shown.length && (
            <Button className="ios-dl-action self-center mt-1"
              onClick={() => setShownCount((count) => count + PAGE_SIZE)}>
              {tr("显示更多（还有 {0} 条）", visible.length - shown.length)}
            </Button>
          )}
        </div>
      )}
    </div>
  </div>;
}

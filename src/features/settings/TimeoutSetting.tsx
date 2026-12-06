import { useState, useSyncExternalStore } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { IRefresh } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { getDownloadPrefs, setTimeouts, subscribeDownloadPrefs } from "../../shared/lib/localDownload";

const DEFAULT_CONNECT = 5;
const DEFAULT_IDLE = 30;
const DEFAULT_WALL = 60;

/**
 * 设置 → 播放 → 超时配置。
 *
 * 三个值都直接决定「一个分片请求多久判死」，所以放在 Rust 侧、由后端每次请求现读：
 * - 连接时间：DNS + 建连 + 等首字节，超了立刻换线路重试（默认 5 秒）。
 * - 中断时间：正文连续这么久没有新字节才判超时，慢但在推进的连接不打断（默认 30 秒）。
 * - 完成时间：一个分片从发起到收完的总预算，含重试（默认 60 秒）。
 *   没有它，1 B/s 这种「一直有数据」的连接永远不会触发中断时间，会无限占着并发槽。
 */
export default function TimeoutSetting() {
  const [open, setOpen] = useState(false);
  const prefs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs);

  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

  const apply = (connect: number, idle: number, wall: number) => {
    void setTimeouts(connect, idle, wall);
  };
  const stepConnect = (delta: number) => {
    const next = clamp(prefs.connectTimeout + delta, prefs.minConnectTimeout, prefs.maxConnectTimeout);
    if (next !== prefs.connectTimeout) apply(next, prefs.idleTimeout, prefs.wallTimeout);
  };
  const stepIdle = (delta: number) => {
    const next = clamp(prefs.idleTimeout + delta, prefs.minIdleTimeout, prefs.maxIdleTimeout);
    if (next !== prefs.idleTimeout) apply(prefs.connectTimeout, next, prefs.wallTimeout);
  };
  const stepWall = (delta: number) => {
    const next = clamp(prefs.wallTimeout + delta, prefs.minWallTimeout, prefs.maxWallTimeout);
    if (next !== prefs.wallTimeout) apply(prefs.connectTimeout, prefs.idleTimeout, next);
  };
  const reset = () => apply(DEFAULT_CONNECT, DEFAULT_IDLE, DEFAULT_WALL);

  const isDefault = prefs.connectTimeout === DEFAULT_CONNECT
    && prefs.idleTimeout === DEFAULT_IDLE
    && prefs.wallTimeout === DEFAULT_WALL;

  const stepper = (
    label: string,
    hint: string,
    value: number,
    min: number,
    max: number,
    step: number,
    onChange: (delta: number) => void,
  ) => <div className="flex items-center justify-between gap-3 mt-4">
    <div className="min-w-0">
      <div className="text-[13px] text-on">{label}</div>
      <div className="text-[12px] text-mut">{hint}</div>
    </div>
    <div className="flex items-center gap-2 shrink-0">
      <Button aria-label={tr("减少")} className="ios-icon-button text-[16px]" disabled={value <= min}
        onClick={() => onChange(-step)}>−</Button>
      <span className="w-12 text-center text-[14px] font-semibold text-on tabular-nums">{value}s</span>
      <Button aria-label={tr("增加")} className="ios-icon-button text-[16px]" disabled={value >= max}
        onClick={() => onChange(step)}>+</Button>
    </div>
  </div>;

  return <div className={`ios-settings-row ios-download-row${open ? " is-open" : ""}`}>
    <span className="ios-setting-icon" aria-hidden="true"><IRefresh size={16} /></span>
    <div className="min-w-0">
      <div className="text-[14px] text-on">{tr("超时配置")}</div>
      <div className="text-[12px] text-mut truncate">
        {tr("连接 {0} · 中断 {1} · 完成 {2}", `${prefs.connectTimeout}s`, `${prefs.idleTimeout}s`, `${prefs.wallTimeout}s`)}
      </div>
    </div>
    <Button className="ios-icon-button text-[13px] text-primary shrink-0" aria-expanded={open}
      onClick={() => setOpen(v => !v)}>{open ? tr("收起") : tr("配置")}</Button>
    {open && <div className="ios-download-editor">
      <section className="ios-download-block">
        <div className="ios-download-block-head">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("超时配置")}</div>
            <div className="text-[12px] text-mut">{tr("播放缓冲和下载共用这三个值，改完立即生效")}</div>
          </div>
        </div>

        {stepper(
          tr("连接时间"),
          tr("DNS + 建连 + 等首字节，超过就换线路重试"),
          prefs.connectTimeout, prefs.minConnectTimeout, prefs.maxConnectTimeout, 1, stepConnect,
        )}
        {stepper(
          tr("中断时间"),
          tr("正文连续这么久没有新数据才判超时"),
          prefs.idleTimeout, prefs.minIdleTimeout, prefs.maxIdleTimeout, 5, stepIdle,
        )}
        {stepper(
          tr("完成时间"),
          tr("一个分片从发起到收完的总预算（含重试），1 字节/秒也会被它掐断"),
          prefs.wallTimeout, prefs.minWallTimeout, prefs.maxWallTimeout, 5, stepWall,
        )}

        <p className="mt-3 text-[12px] text-mut leading-relaxed">
          {tr("默认 {0}s / {1}s / {2}s。连接时间调大能给慢站更多建连时间；中断时间管「假死」，完成时间管「慢到没意义」——后两个都要比实际分片耗时留余量，否则会误杀正在下的分片。", String(DEFAULT_CONNECT), String(DEFAULT_IDLE), String(DEFAULT_WALL))}
        </p>
        <div className="ios-download-actions">
          <Button variant="secondary" className="min-h-10 px-4 text-[13px]" disabled={isDefault}
            onClick={reset}>{tr("恢复默认")}</Button>
        </div>
      </section>
    </div>}
  </div>;
}
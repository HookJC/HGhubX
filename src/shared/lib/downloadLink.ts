/**
 * 播放页「下载」按钮的地址拼装。
 * 模板来自 设置 → 播放 → 下载按钮，示例：
 * http://192.168.100.10:31080/task2.html?name={name}&addr={addr}&dir={dir}
 * - {name} 替换为「片名 第N集」（已 encodeURIComponent，可直接放进 query）
 * - {addr} 替换为当前播放的原始流地址（同样编码），兼容旧写法 {url}
 * - {dir}  多集时为剧集名称，单集（电影/单个视频）时为当前资源站名称（如「爱奇艺」）
 * - 模板里没写流地址占位符时，自动追加 ?addr= / &addr=，避免下载脚本拿不到地址
 */

export const DOWNLOAD_NAME_TOKEN = "{name}";
export const DOWNLOAD_ADDR_TOKEN = "{addr}";
export const DOWNLOAD_DIR_TOKEN = "{dir}";
const LEGACY_ADDR_TOKEN = "{url}";

/**
 * 归一化成可安全做文件夹名的字符串：控制字符去掉，Windows 非法字符与 emoji 等符号
 * 统一转换为下划线（不再替换成空格，避免目录名出现空格）；合并多余空白，截断到 60 字；
 * 结果为空时用 fallback。连字符与下划线本身合法，特意保留。
 */
export function sanitizeFolderName(raw: string | undefined | null, fallback: string): string {
  const cleaned = (raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[^\p{L}\p{N}\s:·：\-_]/gu, "_")
    .replace(/_{2,}/g, "_")
    .replace(/[\s]+/g, " ")
    .trim()
    .replace(/^[.\s_]+|[.\s_]+$/g, "");
  const clipped = Array.from(cleaned).slice(0, 60).join("").trim();
  return clipped || fallback;
}

export type DownloadParams = {
  /** 片名，多集时带「第N集」 */
  name: string;
  /** 下载目录名：多集为剧集名称，单集为应用名 */
  dir: string;
  /** 当前播放的原始流地址 */
  streamUrl: string;
};

/** 模板是否可用：非空且是 http/https。 */
export function isUsableDownloadTemplate(template: string | undefined | null): boolean {
  return typeof template === "string" && /^https?:\/\//i.test(template.trim());
}

/**
 * 生成最终要交给系统浏览器的地址；模板为空/不可用或没有流地址时返回 null（调用方据此隐藏按钮）。
 */
export function buildDownloadUrl(template: string | undefined | null, params: DownloadParams): string | null {
  const { name, dir, streamUrl } = params;
  if (!isUsableDownloadTemplate(template) || !streamUrl) return null;
  let target = (template as string).trim();
  if (!target.includes(DOWNLOAD_ADDR_TOKEN) && !target.includes(LEGACY_ADDR_TOKEN)) {
    target += `${target.includes("?") ? "&" : "?"}addr=${DOWNLOAD_ADDR_TOKEN}`;
  }
  return target
    .split(DOWNLOAD_NAME_TOKEN).join(encodeURIComponent(name))
    .split(DOWNLOAD_ADDR_TOKEN).join(encodeURIComponent(streamUrl))
    .split(LEGACY_ADDR_TOKEN).join(encodeURIComponent(streamUrl))
    .split(DOWNLOAD_DIR_TOKEN).join(encodeURIComponent(dir));
}
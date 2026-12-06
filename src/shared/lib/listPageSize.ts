/** 列表分页条数：窗口越大（尤其是最大化）一屏能放的卡片越多，就一次多要一些，
 *  避免大窗口下只铺两行、下面一大片空白。小窗口仍保持原来的 20 条。
 *
 *  列宽按 `.ios-page > .scroll-y` 的真实内容宽度算：任何尺寸都铺满，
 *  只减去左侧导航（约 240px）和页面内边距（约 56px）；卡片最小 164px + 间距
 *  （见 ios.css 的 .ios-media-grid.is-wide）。 */
export function listPageSize(base = 20, max = 120): number {
  if (typeof window === "undefined") return base;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return base;
  const contentWidth = Math.max(320, width - 300);
  const columns = Math.max(2, Math.min(14, Math.floor(contentWidth / 182)));
  // 封面 3:4 + 标题，单行按 300px 估。
  const rows = Math.max(3, Math.ceil(height / 300));
  const size = columns * rows;
  return Math.min(max, Math.max(base, size));
}
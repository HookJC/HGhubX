# HGhubX 功能更新说明（WorkBuddy 本地构建）

> 本文记录 WorkBuddy 在本机对 HGhubX 的一系列定制改动，基于版本 3.5.2（Windows x86_64）。
> 这些改动为本地构建，未使用维护者签名密钥，请勿按官方渠道分发。

## 一、构建产物统一到 build 目录

- 前端产物：`build/dist/`
- Rust 中间文件与 NSIS bundle：`build/target/`
- 最终安装包与便携版：`build/artifacts/`
- 一键构建脚本：`node build/build-windows.mjs`（自动补齐 MSVC / cargo 的 PATH）
- 未改动 CI 依赖的 tracked 配置（`vite.config.ts`、`tauri.conf.json`、发版工作流），直接运行 `pnpm build` / `pnpm tauri build` 仍走仓库默认路径。

## 二、更新与关于

### 版本更新总开关
- 在「设置 → 更新与关于」分组顶部新增「版本更新」总开关（默认开）。
- 关闭后：
  - 启动与后台轮询都停止检查更新；
  - 设置页、关于页的「检查更新」入口隐藏；
  - 侧栏「更新与关于」及各处（桌面侧栏、启动引导、个人页等共用组件）的更新红点不再显示；
  - 分组摘要里的「发现新版本」不再出现。
- 原有「自动检查更新」开关保留，只控制后台轮询，形成「总开关 / 自动开关」两层语义。
- 新增配置键 `updateEnabled`，补齐中 / 英 / 繁三语文案。

### 设置页宽屏自适应
- `.ios-settings-column.is-wide-rail` 的 `max-width: 904px` 改为 `none`，窗口最大化时内容随窗口铺开，减少两侧留白。

## 三、播放页（左侧栏「播放」）

### 下载参数
- 新增「目录」「名称」两个编辑输入框，随播放地址一起带到首页播放。
- 留空时：目录 = 当天日期（`YYYYMMDD`，如 `20261207`），名称 = 发起下载时的本地时间（`HHmmss`）；输入框分别提示「留空则使用当前日期，如 20261207」与「留空则使用下载时间，如 165811」。
- 布局：一行两列各占一半，标签在左、输入框在右自适应拉伸。
- 本地下载路径：播放页填绝对路径则直接用；填相对目录（含缺省日期）则作为设置里下载目录的子文件夹。
- **非法字符统一转下划线**：`sanitizeFolderName()` 把 Windows 非法字符（斜杠、冒号、星号、问号、引号、尖括号、竖线）及 emoji 等符号统一转换为 `_`（不再是空格），连字符与下划线保留，连续下划线合并、首尾清理；播放页下载目录再去掉残留空白，确保目录名不含空格。
- 此前该函数会把连字符替换成空格，曾导致 `2026-12-07` 落盘为 `2026 12 07`（如 `C:\tools\HGhubX\2026 12 07\180753.ts`）；缺省日期改回紧凑纯数字 `20261207` 后不再出现该问题。

### 首页自定义播放
- 顶部标题栏只保留下载按钮；下载面板支持浏览器下载、下载到本机、复制视频地址，使用播放页填写的目录 / 名称（`{name}`、`{dir}`、`{addr}` 按模板替换）。
- 音量控制统一到播放器底部控制条：
  - 静音按钮与音量滑块紧挨成一组；
  - 点喇叭静音时滑块进度归 0，再点取消静音恢复原音量；
  - 静音状态下仍可拖动滑块调节，一拖即自动取消静音并写入新音量；
  - 音量值存入设置并持久化，对所有播放页（自定义播放、帖子详情）生效。

## 四、便携版

- `build/artifacts/HGhubX_3.5.2_x64_portable/` 为已解压目录，可直接双击 `HGhubX.exe` 测试，无需手动解压。
- 压缩包：`build/artifacts/HGhubX_3.5.2_x64_portable.zip`；安装包：`build/artifacts/HGhubX_3.5.2_x64-setup.exe`。

## 五、验证记录

- 三份 TypeScript 类型检查（`tsconfig.json` / `tsconfig.node.json` / `tsconfig.tests.json`）全部通过。
- `check-i18n`：新增文案均有中 / 英 / 繁翻译，0 硬错误；版本同步、文档链接、shell purity 校验通过。
- 完整构建 `pnpm tauri build --target x86_64-pc-windows-msvc` 成功，应用主体 PE machine `0x8664`（x86_64）。
- 测试直链 `https://sf1-cdn-tos.huoshanstatic.com/obj/media-fe/xgplayer_doc_video/hls/xgplayer-demo.m3u8` 可达（HTTP 200）。

# HGhubX 功能更新说明（WorkBuddy 本地构建）

> 本文记录 WorkBuddy 在本机对 HGhubX 的一系列定制改动，基于版本 3.5.3（Windows x86_64）。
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
- 播放页的「地址 / 目录 / 名称」写入 `hghubx:playurl:draft`，切到别的页面再回来（含重启）自动恢复，不再丢失填写内容。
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

- `build/artifacts/HGhubX_3.5.3_x64_portable/` 为已解压目录，可直接双击 `HGhubX.exe` 测试，无需手动解压。
- 压缩包：`build/artifacts/HGhubX_3.5.3_x64_portable.zip`；安装包：`build/artifacts/HGhubX_3.5.3_x64-setup.exe`。
- 便携版压缩包内已内置 `pythons/` 解析脚本目录（构建脚本从仓库 `pythons/` 复制），应用会自动探测 exe 同级的该目录。

## 五、解析（左侧栏「解析」）

- 新增独立页面：左侧栏「解析」→ 右侧填入待解析页面地址、剧集范围「起始 / 结束」、选择脚本目录里的 `.py` 脚本，点击「运行」。
- 运行命令：`python 脚本.py 地址 --start 起始 --max 最大数量 -o 输出文件`；其中 `--max = 结束 - 起始 + 1`，输出文件落在系统临时目录（唯一文件名，不覆盖已有文件）。
- Rust 侧新增 `src-tauri/src/parse.rs`，提供 4 个命令：脚本目录探测、列出 `.py`、选择目录对话框、运行脚本并返回 JSON。参数经 `std::process::Command` 逐个传入，不经过 shell；校验地址协议、集数范围与脚本扩展名。
- 结果展示为页面元素：影片名与简介，导演 / 主演 / 分类 / 地区 / 年份 / 评分信息网格，剧集列表（每集可点击播放、复制 m3u8 地址），以及执行信息（缓存状态、命令、输出文件、缓存文件、脚本输出）。
- 测试脚本：`pythons/extract_vod.py`（仅依赖 Python 标准库）；测试地址 `https://apkuanghong.com/play/230-1-1.html`。

### 执行信息：乱码修复与左对齐
- 乱码根因：Windows 下 Python 按系统 ANSI 代码页（GBK）打印中文日志（`已写入 …（10 集）`），Rust 侧 `String::from_utf8_lossy` 按 UTF-8 解码后变成一串替换字符。
- 修复：子进程强制 `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1`；Rust 侧新增 `decode_console()`，UTF-8 解码失败时用 Windows `MultiByteToWideChar(CP_ACP)` 兜底，脚本写出的 JSON 也走同一解码（依赖已有的 `windows-sys`，不新增外部下载）。
- 左对齐：`.ios-settings-row` 在列布局下的 `align-items:center` 会覆盖 Tailwind 的 `items-stretch`，导致标签与内容水平居中；改用内联 `align-items:stretch` + `text-align:left`，多行命令与输出用 `whitespace-pre-wrap` 保留换行。

### 解析数据缓存
- **文件标识**：`域名_影视名.json`（非法字符统一转下划线，如 `apkuanghong.com_片名.json`）。缓存目录优先取 exe 同级 `parse_cache/`（便携版可直接看到文件），不可写时回退 `app_data_dir()/parse_cache/`，最后回退系统临时目录。
- **命中规则**：按「域名 + 影片编号」生成影片标识（`/play/230-1-1.html` 与 `/play/230-1-8.html` 归为同一部），并要求脚本文件名一致；标识写在缓存内容里，缓存文件改名不影响命中。
- **剧集级增量**：缓存按绝对集号累积全部剧集。请求范围里已缓存的集数不再运行脚本，只补缺失的连续区间（最多 8 段，过碎则整段重解析）；全部命中时完全不启动 Python，返回 `cached=true`。
- 每次解析用最新脚本结果刷新影片信息与缓存文件，同集号覆盖；「忽略缓存重新解析」按钮强制整段重跑，但仍保留范围外的其他缓存集数。
- 前端：执行信息新增「缓存状态 / 缓存文件」，缓存命中提示「已使用缓存，跳过重复解析」，并显示本次解析集数与复用缓存集数；补齐中 / 英 / 繁 6 条文案。

### 页面状态保持与剧集联动
- 脚本按钮改为 `repeat(auto-fit, minmax(160px, 1fr))` 网格：按钮自适应等宽铺满一行、随窗口收放换行，按钮左右有内边距、彼此留 10px 间隙，长文件名截断显示。
- 解析页 / 播放页的输入草稿落到 localStorage（`hghubx:parse:draft` / `hghubx:playurl:draft`）：侧栏切走再回来（以及重启）都恢复填写内容与上次解析结果；解析页回来时自动探测脚本目录会优先保留已保存的目录，不再被覆盖。
- 剧集列表新增「播放」按钮：点击把该集直链写入播放页草稿（地址 = 直链，目录 = 影视名，名称 = 剧集名）并切到播放页；剧集名按钮直接首页播放时也带上目录 / 名称作为下载参数。
- 新增 1 条中 / 英 / 繁文案「已填入播放页地址」（累计 1736 键）。

## 六、验证记录

- 三份 TypeScript 类型检查（`tsconfig.json` / `tsconfig.node.json` / `tsconfig.tests.json`）全部通过。
- `check-i18n`：新增文案均有中 / 英 / 繁翻译，0 硬错误；版本同步、文档链接、shell purity 校验通过。
- 完整构建 `pnpm tauri build --target x86_64-pc-windows-msvc` 成功，应用主体 PE machine `0x8664`（x86_64）。
- 测试直链 `https://sf1-cdn-tos.huoshanstatic.com/obj/media-fe/xgplayer_doc_video/hls/xgplayer-demo.m3u8` 可达（HTTP 200）。
- 解析链路实测：`python pythons/extract_vod.py https://apkuanghong.com/play/230-1-1.html --start 1 --max 3 -o <临时文件>` 成功，输出 JSON 字段齐全、3 集 m3u8 地址有效；4 个 Rust 命令均已编入 exe，前端 `ParsePage` chunk 存在，便携版 PE machine `0x8664`。
- 构建脚本修正：NSIS 目录残留旧版本安装包时按当前版本号取包；便携版压缩包内置 `pythons/`，并自动同步出已解压目录，无需手动解压。
- 本轮（乱码修复 + 解析缓存）：三份 `tsc`、`check-i18n`（1735 键，新增 6 条中 / 英 / 繁文案）、`check-i18n-packs`、`cargo check --target x86_64-pc-windows-msvc` 全部通过；完整构建 `BUILD_EXIT=0`，重新生成 `HGhubX_3.5.3_x64-setup.exe`、`HGhubX_3.5.3_x64_portable.zip` 与已解压目录，便携版 PE machine `0x8664`。
- 编码实测：同一句中文日志默认输出为 GBK 字节 `d2 d1 d0 b4 c8 eb…`，设置 `PYTHONIOENCODING=utf-8` 后为 UTF-8 字节 `e5 b7 b2 e5 86 99 e5 85 a5…`，与 Rust 侧解码一致；前端 `ParsePage` chunk 已包含「缓存状态 / 忽略缓存重新解析 / 已使用缓存，跳过重复解析」新文案。
- 本轮（脚本按钮自适应 + 双页草稿保持 + 剧集播放联动）：三份 `tsc`、`check-i18n`（1736 键）、`check-i18n-packs` 全部通过；完整构建 `BUILD_EXIT=0`（4m31s），3.5.3 三份产物重生成，便携版 PE machine `0x8664`，启动 PID 9756。
- 缓存实测：便携版目录 `parse_cache/apkuanghong.com_牧神记.json` 已由实际解析生成，内容含 `host=apkuanghong.com`、`name=牧神记`、`keys=["apkuanghong.com|230-1"]`、`script=extract_vod.py` 与 11 集，命名与命中规则符合预期；重新构建不会清除该目录。
- 新代码确认打包：`ParsePage` chunk 含网格布局 `repeat(auto-fit, minmax(160px, 1fr))` 与「已填入播放页地址」，主 chunk 含 `hghubx:parse:draft` / `hghubx:playurl:draft` 两个草稿键。

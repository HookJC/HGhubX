#!/usr/bin/env node
// Windows x64 local build. All intermediates and outputs are placed under build/.
// Repository-tracked configs (vite.config.ts / tauri.conf.json / CI) stay untouched.

import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const buildDir = join(root, "build");
const outDir = join(buildDir, "dist");
const targetDir = join(buildDir, "target");
const artifactDir = join(buildDir, "artifacts");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

for (const dir of [outDir, targetDir, artifactDir]) mkdirSync(dir, { recursive: true });

// Rust needs cl.exe / link.exe on PATH; pick the newest installed MSVC x64 toolset.
function addMsvcToPath() {
  const bases = [
    "C:\\Program Files (x86)\\Microsoft Visual Studio",
    "C:\\Program Files\\Microsoft Visual Studio",
  ];
  const bins = [];
  try {
    for (const base of bases) {
      if (!existsSync(base)) continue;
      for (const year of readdirSync(base)) {
        const yearDir = join(base, year);
        for (const edition of readdirSync(yearDir)) {
          const msvcRoot = join(yearDir, edition, "VC", "Tools", "MSVC");
          if (!existsSync(msvcRoot)) continue;
          for (const toolset of readdirSync(msvcRoot)) {
            const bin = join(msvcRoot, toolset, "bin", "Hostx64", "x64");
            if (existsSync(bin)) bins.push(bin);
          }
        }
      }
    }
  } catch {
    // Fall through to whatever PATH the caller already has.
  }
  const chosen = bins.sort().at(-1);
  if (chosen && !process.env.PATH.toLowerCase().includes(chosen.toLowerCase())) {
    process.env.PATH = `${chosen};${process.env.PATH}`;
    console.log(`MSVC  : ${chosen}`);
  }
}

function addCargoToPath() {
  const cargoBin = join(process.env.USERPROFILE || "", ".cargo", "bin");
  if (existsSync(cargoBin) && !process.env.PATH.toLowerCase().includes(cargoBin.toLowerCase())) {
    process.env.PATH = `${cargoBin};${process.env.PATH}`;
    console.log(`Cargo : ${cargoBin}`);
  }
}

function run(cmd, args, { shell = process.platform === "win32", env = {} } = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    cwd: root,
    stdio: "inherit",
    shell,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, ...env },
  });
  if (res.status !== 0) {
    console.error(`失败: ${cmd} 退出码 ${res.status}`);
    process.exit(res.status ?? 1);
  }
}

addMsvcToPath();
addCargoToPath();

// 1) frontend -> build/dist
run("pnpm", ["exec", "tsc", "--noEmit"]);
run("pnpm", ["exec", "tsc", "--project", "tsconfig.node.json"]);
run("pnpm", ["exec", "tsc", "--project", "tsconfig.tests.json"]);
run("pnpm", ["exec", "vite", "build", "--outDir", "build/dist", "--emptyOutDir"]);

// 2) Rust + NSIS bundle -> build/target
run("pnpm", [
  "tauri", "build",
  "--target", "x86_64-pc-windows-msvc",
  "--config", join(buildDir, "tauri.local.json"),
]);

// 3) deliverables -> build/artifacts
const releaseDir = join(targetDir, "x86_64-pc-windows-msvc", "release");
const nsisDir = join(releaseDir, "bundle", "nsis");
// NSIS 目录可能残留旧版本安装包，优先取与当前版本一致的那份，避免把旧包复制到 artifacts。
const setups = readdirSync(nsisDir).filter((f) => /^HGhubX_.*_x64-setup\.exe$/.test(f));
const setup = setups.find((f) => f.includes(`_${version}_`)) ?? setups.sort().at(-1);
if (!setup) throw new Error(`未在 ${nsisDir} 找到 NSIS 安装包`);
copyFileSync(join(nsisDir, setup), join(artifactDir, setup));

const tmpDir = join(buildDir, ".tmp");
mkdirSync(tmpDir, { recursive: true });
const stageDir = join(tmpDir, "portable");
mkdirSync(stageDir, { recursive: true });
copyFileSync(join(releaseDir, "hghubx.exe"), join(stageDir, "HGhubX.exe"));
// 便携版内置解析脚本：Rust 侧 parse_scripts_dir() 会优先探测 exe 同级的 pythons/。
const scriptsSrc = join(root, "pythons");
if (existsSync(scriptsSrc)) {
  cpSync(scriptsSrc, join(stageDir, "pythons"), { recursive: true });
  console.log("便携版已内置 pythons/ 解析脚本");
}
const zip = join(artifactDir, `HGhubX_${version}_x64_portable.zip`);
run("powershell", [
  "-NoProfile", "-Command",
  `Compress-Archive -Path '${join(stageDir, "*")}' -DestinationPath '${zip}' -Force`,
], { shell: false });

// 同时产出「已解压」目录，直接双击 HGhubX.exe 即可测试，无需手动解压。
const portableDir = join(artifactDir, `HGhubX_${version}_x64_portable`);
try {
  cpSync(stageDir, portableDir, { recursive: true, force: true });
  console.log(`便携版已解压到 ${portableDir}`);
} catch (err) {
  // exe 正在运行时会占用文件；压缩包已生成，不阻断构建。
  console.warn(`便携版目录同步失败（可直接解压 ${zip}）：${err.message}`);
}

console.log(`\n完成，产物位于 ${artifactDir}`);

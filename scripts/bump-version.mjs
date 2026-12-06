#!/usr/bin/env node
/**
 * 按「每改一次低位 +1，满 10 进 1」自增版本号，然后复用 set-version.mjs 同步所有文件。
 *
 *   node scripts/bump-version.mjs
 *   3.4.1 -> 3.4.2 -> ... -> 3.4.9 -> 3.5.0 -> ... -> 3.9.9 -> 4.0.0
 *
 * 多个文件（package.json / tauri.conf.json / Cargo.toml / Cargo.lock）由
 * set-version.mjs 统一写，顺带把 Android versionCode 算对，避免「关于页和更新检查版本不一致」。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.cwd());
const pkgPath = path.join(root, "package.json");
const current = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;

const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current);
if (!m) {
  console.error(`读不出当前版本号: ${current}`);
  process.exit(1);
}

let [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
patch += 1;
if (patch > 9) {
  patch = 0;
  minor += 1;
  if (minor > 9) {
    minor = 0;
    major += 1;
  }
}

const next = `${major}.${minor}.${patch}`;
console.log(`${current} -> ${next}`);
execFileSync(process.execPath, [path.join(root, "scripts/set-version.mjs"), next], {
  cwd: root,
  stdio: "inherit",
});
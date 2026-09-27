#!/usr/bin/env node
/**
 * 校验：同一个 fsid 是否对应多个不同路径？
 *   - 若同一 fsid 只对应一个路径 → 说明按 fsid 去重是安全的（去掉的都是翻页重复）
 *   - 若同一 fsid 对应多个路径 → 去重会误删真实的多路径条目，需要改判据
 * 用法：node check-fsid.mjs --in ./scan-out/文件清单.jsonl
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const inFile = process.argv.includes("--in") ? process.argv[process.argv.indexOf("--in") + 1] : path.join(process.cwd(), "scan-out", "文件清单.jsonl");

const byFsid = new Map(); // fsid -> Set(path)
let total = 0;
const rl = readline.createInterface({ input: fs.createReadStream(inFile, "utf8"), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  total++;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    continue;
  }
  if (!r.fsid) continue;
  if (!byFsid.has(r.fsid)) byFsid.set(r.fsid, new Set());
  byFsid.get(r.fsid).add(r.path);
}
let multi = 0;
const samples = [];
for (const [fsid, paths] of byFsid) {
  if (paths.size > 1) {
    multi++;
    if (samples.length < 5) samples.push([fsid, [...paths]]);
  }
}
process.stderr.write(`[check] 记录 ${total}；不同 fsid ${byFsid.size}；**同一 fsid 对应多个不同路径** 的有 ${multi}\n`);
for (const [fsid, paths] of samples) process.stderr.write(`  例 fsid=${fsid}\n    ${paths.slice(0, 4).join("\n    ")}\n`);

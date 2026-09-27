#!/usr/bin/env node
/**
 * 清单去重 —— 扫描时翻页会出现同一条记录被重复抓取（同一 fsid 出现多次），
 * 直接用会让"重复文件"统计虚高。本脚本按 fsid（缺失时用 path）去重并写出新清单。
 *
 * 用法：node dedup.mjs --in ./scan-out/文件清单.jsonl --out ./scan-out/文件清单.去重.jsonl
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { inFile: path.join(process.cwd(), "scan-out", "文件清单.jsonl"), outFile: path.join(process.cwd(), "scan-out", "文件清单.去重.jsonl") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") o.inFile = argv[++i];
    else if (argv[i] === "--out") o.outFile = argv[++i];
  }
  return o;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const seen = new Set();
  const seenPathOnly = new Set();
  let total = 0;
  let kept = 0;
  let droppedByFsid = 0;
  let droppedByPath = 0;
  let noFsid = 0;
  const ws = fs.createWriteStream(opts.outFile, { encoding: "utf8" });

  const rl = readline.createInterface({ input: fs.createReadStream(opts.inFile, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    total++;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.fsid) {
      if (seen.has(r.fsid)) {
        droppedByFsid++;
        continue;
      }
      seen.add(r.fsid);
    } else {
      noFsid++;
      if (seenPathOnly.has(r.path)) {
        droppedByPath++;
        continue;
      }
      seenPathOnly.add(r.path);
    }
    ws.write(line + "\n");
    kept++;
  }
  await new Promise((r) => ws.end(r));

  process.stderr.write(
    `[dedup] 原 ${total} 条 → 去重后 ${kept} 条（按 fsid 去掉 ${droppedByFsid}，按 path 去掉 ${droppedByPath}，无 fsid ${noFsid}）\n输出：${opts.outFile}\n`,
  );
}

main().catch((e) => {
  process.stderr.write(`[dedup] 失败：${e.stack || e.message}\n`);
  process.exit(1);
});

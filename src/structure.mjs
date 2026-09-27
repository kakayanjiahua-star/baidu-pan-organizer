#!/usr/bin/env node
/**
 * 目录结构分析 —— 从本地清单（无需再调接口）导出：
 *   1) 一级目录 → 二级目录 的大小/文件数（看清每个大目录里到底是什么）
 *   2) 顶层直接堆文件的情况（没归类的散文件）
 * 输出：scan-out/目录结构.md（人看） + scan-out/目录结构.json（机器用）
 * 用法：node structure.mjs --in ./scan-out/文件清单.去重.jsonl --out ./scan-out
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { inFile: path.join(process.cwd(), "scan-out", "文件清单.去重.jsonl"), outDir: path.join(process.cwd(), "scan-out") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") o.inFile = argv[++i];
    else if (argv[i] === "--out") o.outDir = argv[++i];
  }
  return o;
}

const human = (n) => {
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + " GB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(0) + " MB";
  return (n / 1024).toFixed(0) + " KB";
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const agg = new Map(); // top -> {bytes,files,dirs, children: Map(name->{bytes,files,dirs}), looseFiles: [{name,size}]}
  let totalEntries = 0;

  const rl = readline.createInterface({ input: fs.createReadStream(opts.inFile, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    totalEntries++;
    const seg = r.path.split("/").filter(Boolean);
    const top = seg[0] ?? "(根)";
    if (!agg.has(top))
      agg.set(top, { bytes: 0, files: 0, dirs: 0, children: new Map(), looseFiles: [], looseBytes: 0, maxDepth: 0 });
    const t = agg.get(top);
    if (seg.length > t.maxDepth) t.maxDepth = seg.length;

    if (r.isdir) {
      t.dirs++;
      if (seg.length >= 2) {
        const c = seg[1];
        if (!t.children.has(c)) t.children.set(c, { bytes: 0, files: 0, dirs: 0 });
        t.children.get(c).dirs++;
      }
      continue;
    }
    t.files++;
    t.bytes += r.size;
    if (seg.length === 1) {
      t.looseFiles.push({ name: r.name, size: r.size });
      t.looseBytes += r.size;
    } else {
      const c = seg[1];
      if (!t.children.has(c)) t.children.set(c, { bytes: 0, files: 0, dirs: 0 });
      const cc = t.children.get(c);
      cc.bytes += r.size;
      cc.files++;
    }
  }

  const tops = [...agg.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  const md = ["# 目录结构（一级 → 二级）", "", `- 条目 ${totalEntries.toLocaleString()}`, ""];
  const jsonOut = { totalEntries, tops: {} };

  for (const [top, v] of tops) {
    const children = [...v.children.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
    md.push(`## ${top} ｜ ${human(v.bytes)} ｜ 文件 ${v.files.toLocaleString()} ｜ 子目录 ${v.dirs.toLocaleString()} ｜ 最深 ${v.maxDepth} 层`, "");
    if (v.looseFiles.length) md.push(`> 顶层散文件 ${v.looseFiles.length.toLocaleString()} 个（${human(v.looseBytes)}）`, "");
    md.push(`| 二级 | 占用 | 文件数 | 子目录 |`, `|---|---:|---:|---:|`);
    for (const [c, cv] of children.slice(0, 20)) md.push(`| ${c} | ${human(cv.bytes)} | ${cv.files.toLocaleString()} | ${cv.dirs.toLocaleString()} |`);
    if (children.length > 20) md.push(`| …还有 ${children.length - 20} 个 | | | |`);
    md.push("");
    jsonOut.tops[top] = {
      bytes: v.bytes,
      files: v.files,
      dirs: v.dirs,
      maxDepth: v.maxDepth,
      looseFiles: v.looseFiles.length,
      children: children.map(([c, cv]) => ({ name: c, bytes: cv.bytes, files: cv.files, dirs: cv.dirs })),
    };
  }

  fs.writeFileSync(path.join(opts.outDir, "目录结构.md"), md.join("\n"), "utf8");
  fs.writeFileSync(path.join(opts.outDir, "目录结构.json"), JSON.stringify(jsonOut, null, 1), "utf8");
  process.stderr.write(`[structure] 一级目录 ${tops.length} 个，已写 目录结构.md / 目录结构.json\n`);
  for (const [top, v] of tops.slice(0, 40)) {
    process.stderr.write(`  ${top} | ${human(v.bytes)} | 文件 ${v.files} | 二级 ${v.children.size}\n`);
  }
}

main().catch((e) => {
  process.stderr.write(`[structure] 失败：${e.stack || e.message}\n`);
  process.exit(1);
});

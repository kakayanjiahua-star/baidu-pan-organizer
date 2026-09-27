#!/usr/bin/env node
/**
 * 网盘地图分析器 —— 读 scan.mjs 产出的 文件清单.jsonl，输出：
 *   out/网盘地图.md          人看的地图（一级目录、类型分布、大文件、疑似重复、命名问题）
 *   out/一级目录汇总.csv      每 MB / 每个一级目录的汇总
 *   out/疑似重复.csv          按 md5（若有效）或 大小+归一化名 找出的重复组
 *   out/大文件TOP200.csv
 * 用法：node analyze.mjs --in ./scan-out/文件清单.jsonl --out ./scan-out
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { inFile: path.join(process.cwd(), "scan-out", "文件清单.jsonl"), outDir: path.join(process.cwd(), "scan-out") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") o.inFile = argv[++i];
    else if (argv[i] === "--out") o.outDir = argv[++i];
  }
  return o;
}

const CATEGORY = { 1: "视频", 2: "音频", 3: "图片", 4: "文档", 5: "应用", 6: "其他/目录", 7: "种子" };

const human = (n) => {
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
};
const ext = (name) => {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "(无扩展名)";
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });

  const topDirs = new Map(); // 一级目录 -> {files,dirs,bytes}
  const catAgg = new Map();
  const extAgg = new Map();
  const files = []; // 只留文件（含 path/size/md5/name/category）
  const dupMd5 = new Map();
  const dupSizeName = new Map();
  let total = 0,
    dirCount = 0,
    fileCount = 0,
    bytes = 0,
    md5Valid = 0,
    md5Invalid = 0;
  let maxDepth = 0;
  const longPaths = [];

  const rl = readline.createInterface({ input: fs.createReadStream(opts.inFile, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    total++;
    const depth = (r.path.match(/\//g) || []).length;
    if (depth > maxDepth) maxDepth = depth;
    if (r.path.length > 120) longPaths.push({ path: r.path, len: r.path.length, size: r.size });

    const seg = r.path.split("/").filter(Boolean);
    const top = seg.length ? seg[0] : "(根)";
    if (!topDirs.has(top)) topDirs.set(top, { files: 0, dirs: 0, bytes: 0 });
    const t = topDirs.get(top);

    if (r.isdir) {
      dirCount++;
      t.dirs++;
      continue;
    }
    fileCount++;
    bytes += r.size;
    t.files++;
    t.bytes += r.size;

    const c = String(r.category ?? 6);
    if (!catAgg.has(c)) catAgg.set(c, { count: 0, bytes: 0 });
    const ca = catAgg.get(c);
    ca.count++;
    ca.bytes += r.size;

    const e = ext(r.name);
    if (!extAgg.has(e)) extAgg.set(e, { count: 0, bytes: 0 });
    const ea = extAgg.get(e);
    ea.count++;
    ea.bytes += r.size;

    files.push({ path: r.path, name: r.name, size: r.size, md5: r.md5, category: r.category, mtime: r.mtime });

    if (/^[0-9a-f]{32}$/.test(r.md5 || "")) {
      md5Valid++;
      if (!dupMd5.has(r.md5)) dupMd5.set(r.md5, []);
      dupMd5.get(r.md5).push(r);
    } else if (r.md5) md5Invalid++;

    const key = `${r.size}|${r.name.toLowerCase().replace(/[\s_\-()（）\[\]]+/g, "")}`;
    if (r.size > 0) {
      if (!dupSizeName.has(key)) dupSizeName.set(key, []);
      dupSizeName.get(key).push(r);
    }
  }

  const topRows = [...topDirs.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  const bigFiles = files.slice().sort((a, b) => b.size - a.size).slice(0, 200);
  const bigByExt = [...extAgg.entries()].sort((a, b) => b[1].bytes - a[1].bytes);

  const dupGroups = [];
  for (const [k, arr] of dupMd5) if (arr.length > 1) dupGroups.push({ key: k, why: "md5", files: arr });
  for (const [k, arr] of dupSizeName) if (arr.length > 1) dupGroups.push({ key: k, why: "size+name", files: arr });
  dupGroups.sort((a, b) => b.files.reduce((s, f) => s + f.size, 0) - a.files.reduce((s, f) => s + f.size, 0));
  let dupWasteMd5 = 0;
  let dupWasteSizeName = 0;
  for (const g of dupGroups) {
    const w = g.files.slice(1).reduce((x, f) => x + f.size, 0);
    if (g.why === "md5") dupWasteMd5 += w;
    else dupWasteSizeName += w;
  }
  const dupWaste = dupWasteMd5 + dupWasteSizeName;

  // CSV
  const csv = (p, header, rows) => fs.writeFileSync(p, [header.join(","), ...rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))].join("\n"), "utf8");
  csv(path.join(opts.outDir, "一级目录汇总.csv"), ["一级目录", "文件数", "目录数", "合计大小", "字节"], topRows.map(([n, v]) => [n, v.files, v.dirs, human(v.bytes), v.bytes]));
  csv(path.join(opts.outDir, "大文件TOP200.csv"), ["大小", "字节", "类型", "路径"], bigFiles.map((f) => [human(f.size), f.size, CATEGORY[f.category] ?? f.category, f.path]));
  csv(path.join(opts.outDir, "疑似重复.csv"), ["依据", "组内数", "单个大小", "可省字节", "路径"], dupGroups.slice(0, 2000).map((g) => [g.why, g.files.length, human(g.files[0].size), g.files.slice(1).reduce((x, f) => x + f.size, 0), g.files.map((f) => f.path).join(" | ")]));

  // Markdown
  const md = [];
  md.push(`# 百度网盘地图（自动生成）`, "");
  md.push(`- 生成时间：${new Date().toLocaleString("zh-CN")}`);
  md.push(`- 条目总数：**${total.toLocaleString()}**（目录 ${dirCount.toLocaleString()} / 文件 ${fileCount.toLocaleString()}）`);
  md.push(`- 文件合计：**${human(bytes)}**（接口口径；网盘容量按已用 15.37 TB 计）`);
  md.push(`- 最大路径层级：${maxDepth} 层`);
  md.push(`- md5 可用性：标准 32 位 md5 ${md5Valid.toLocaleString()} 条，疑似百度脱敏/非标准 ${md5Invalid.toLocaleString()} 条`);
  md.push("");
  md.push(`## 一、一级目录（按占用排序）`, "");
  md.push(`| 一级目录 | 文件数 | 子目录数 | 占用 | 占比 |`, `|---|---:|---:|---:|---:|`);
  for (const [n, v] of topRows) md.push(`| ${n} | ${v.files.toLocaleString()} | ${v.dirs.toLocaleString()} | ${human(v.bytes)} | ${((v.bytes / bytes) * 100).toFixed(1)}% |`);
  md.push("");
  md.push(`## 二、文件类型分布（按占用）`, "");
  md.push(`| 类别 | 数量 | 占用 |`, `|---|---:|---:|`);
  for (const [c, v] of [...catAgg.entries()].sort((a, b) => b[1].bytes - a[1].bytes)) md.push(`| ${CATEGORY[c] ?? c} | ${v.count.toLocaleString()} | ${human(v.bytes)} |`);
  md.push("");
  md.push(`## 三、扩展名 TOP 25（按占用）`, "");
  md.push(`| 扩展名 | 数量 | 占用 |`, `|---|---:|---:|`);
  for (const [e, v] of bigByExt.slice(0, 25)) md.push(`| .${e} | ${v.count.toLocaleString()} | ${human(v.bytes)} |`);
  md.push("");
  md.push(`## 四、大文件 TOP 30`, "");
  md.push(`| 大小 | 路径 |`, `|---:|---|`);
  for (const f of bigFiles.slice(0, 30)) md.push(`| ${human(f.size)} | ${f.path} |`);
  md.push("");
  md.push(`## 五、疑似重复（合计约 ${human(dupWaste)}）`, "");
  md.push(`- **md5 确证重复**：约 ${human(dupWasteMd5)}（同一 md5 = 内容完全相同，可放心处理）`);
  md.push(`- **同大小 + 同文件名（未验内容）**：约 ${human(dupWasteSizeName)}（百度对部分文件返回的是脱敏 md5，无法逐一验证，需人工抽查）`);
  md.push(`> 依据：md5（标准 32 位时最可靠）或 文件大小 + 归一化文件名。只列前 30 组，完整见 疑似重复.csv`, "");
  md.push(`| 依据 | 组内数 | 单个大小 | 可省 | 示例 |`, `|---|---:|---:|---:|---|`);
  for (const g of dupGroups.slice(0, 30)) md.push(`| ${g.why} | ${g.files.length} | ${human(g.files[0].size)} | ${human(g.files.slice(1).reduce((x, f) => x + f.size, 0))} | ${g.files[0].path.slice(0, 80)} |`);
  md.push("");
  md.push(`## 六、命名/结构问题`, "");
  md.push(`- 路径超过 120 字符的文件：**${longPaths.length.toLocaleString()}** 个（最长 ${longPaths.sort((a, b) => b.len - a.len)[0]?.len ?? 0} 字符）— 这类多半是「压缩包解压后层层嵌套」`);
  md.push(`- 最大路径层级：**${maxDepth}** 层`);
  md.push("");
  fs.writeFileSync(path.join(opts.outDir, "网盘地图.md"), md.join("\n"), "utf8");

  process.stderr.write(
    `[analyze] 条目 ${total}，文件 ${fileCount}，合计 ${human(bytes)}；重复组 ${dupGroups.length}，可回收约 ${human(dupWaste)}；输出 -> ${opts.outDir}\n`,
  );
}

main().catch((e) => {
  process.stderr.write(`[analyze] 失败：${e.stack || e.message}\n`);
  process.exit(1);
});

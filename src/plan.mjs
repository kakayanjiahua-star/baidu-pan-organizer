#!/usr/bin/env node
/**
 * 整理方案生成器（配置驱动）
 *
 * 读「扫描清单」+「整理配置」，产出：
 *   <out>/归类方案.md     给人看的方案（分类树 / 每项去向 / 拿不准清单 / 风险与回滚）
 *   <out>/迁移清单.csv    以「目录」为单位的迁移清单（原路径 → 目标路径）
 *   <out>/迁移清单.json   给执行器用的机器清单（含回滚映射）
 *
 * 原则：拿不准的一律进 defaultTo，绝不猜着搬；顶层目录**全部**有着落，不静默丢。
 *
 * 用法：
 *   node src/plan.mjs                                  # 用 ./classify.config.json
 *   node src/plan.mjs --config my.json --in scan-out --out scan-out
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const DEFAULT_CONFIG = {
  keep: [],
  moves: {},
  childMoves: {},
  rules: [],
  defaultTo: "/9-待你确认",
};

function log(...a) {
  process.stderr.write(`[plan] ${a.join(" ")}\n`);
}

function parseArgs(argv) {
  const o = { config: path.join(process.cwd(), "classify.config.json"), inDir: null, outDir: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") o.config = argv[++i];
    else if (argv[i] === "--in") o.inDir = argv[++i];
    else if (argv[i] === "--out") o.outDir = argv[++i];
  }
  return o;
}

const human = (n) => {
  n = Number(n) || 0;
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + " GB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(0) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
};

/** 读 structure.mjs 产出的目录结构 */
function loadStructure(structPath) {
  const s = JSON.parse(fs.readFileSync(structPath, "utf8"));
  const tops = new Map();
  for (const [name, v] of Object.entries(s.tops || {})) {
    if (name === "(根)") continue;
    tops.set(name, {
      bytes: v.bytes || 0,
      files: v.files || 0,
      dirs: v.dirs || 0,
      looseFiles: v.looseFiles || 0,
      children: (v.children || []).map((c) => ({ name: c.name, bytes: c.bytes || 0, files: c.files || 0 })),
    });
  }
  return tops;
}

function applyRules(name, cfg) {
  for (const r of cfg.rules || []) {
    let re;
    try {
      re = new RegExp(r.match);
    } catch {
      log(`配置里的规则不是合法正则，已跳过：${r.match}`);
      continue;
    }
    if (re.test(name)) return String(r.to).replace(/\{name\}/g, name.replace(/^来自[：:]\s*/, ""));
  }
  return null;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const inDir = opts.inDir || path.join(process.cwd(), "scan-out");
  const outDir = opts.outDir || inDir;
  const structPath = path.join(inDir, "目录结构.json");
  if (!fs.existsSync(structPath)) {
    log(`找不到 ${structPath}，请先跑：node src/scan.mjs && node src/dedup.mjs && node src/structure.mjs`);
    process.exit(2);
  }
  if (!fs.existsSync(opts.config)) {
    log(`找不到配置文件：${opts.config}`);
    log(`提示：把 configs/classify.config.example.json 复制成项目根目录的 classify.config.json，改成你自己的分类。`);
    process.exit(2);
  }
  const cfg = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(opts.config, "utf8")) };
  const tops = loadStructure(structPath);
  const keep = new Set((cfg.keep || []).map(String));

  const moves = [];
  const todo = [];
  const skipped = [];
  const push = (from, to, bytes, files, note) => moves.push({ from, to, bytes: bytes || 0, files: files || 0, note: note || "" });

  for (const [name, v] of tops) {
    const top = `/${name}`;
    if (keep.has(top)) {
      skipped.push({ name, bytes: v.bytes, files: v.files, note: "配置 keep：原位不动" });
      continue;
    }
    const isEmpty = v.files === 0 && (v.children.length === 0 || v.children.every((c) => c.files === 0 && c.bytes === 0));
    if (isEmpty) {
      skipped.push({ name, bytes: v.bytes, files: v.files, note: "空目录（工具不删，请自行处理）" });
      continue;
    }

    const child = cfg.childMoves?.[top];
    if (child) {
      const map = child.map || {};
      const def = child.default || cfg.defaultTo;
      for (const c of v.children) push(`${top}/${c.name}`, map[c.name] || `${def}/${c.name}`, c.bytes, c.files, "childMoves");
      continue;
    }

    let target = cfg.moves?.[top];
    if (!target) target = applyRules(name, cfg);
    if (target === "?") {
      todo.push({ name, bytes: v.bytes, files: v.files, note: "配置里标了 ?（拿不准）" });
      continue;
    }
    if (!target) {
      target = `${cfg.defaultTo}/${name}`;
      todo.push({ name, bytes: v.bytes, files: v.files, note: "没有命中任何规则，落到 defaultTo" });
    }
    push(top, target, v.bytes, v.files, "");
  }

  moves.sort((a, b) => b.bytes - a.bytes);
  fs.mkdirSync(outDir, { recursive: true });

  const csv = [
    ["序号", "原路径", "目标路径", "占用", "字节", "文件数", "说明"].join(","),
    ...moves.map((m, i) => [i + 1, m.from, m.to, human(m.bytes), m.bytes, m.files, m.note].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(",")),
  ].join("\n");
  fs.writeFileSync(path.join(outDir, "迁移清单.csv"), csv, "utf8");
  fs.writeFileSync(
    path.join(outDir, "迁移清单.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        principle: "目录为单位移动（仅元数据，不下载/上传）；ondup=fail 避免静默改名；全程记录可回滚",
        keep: [...keep],
        moves: moves.map((m) => ({ ...m, rollbackTo: m.from })),
        todo,
        skipped,
      },
      null,
      1,
    ),
    "utf8",
  );

  const byCat = new Map();
  for (const m of moves) {
    const cat = m.to.split("/")[1] || "(根)";
    const c = byCat.get(cat) || { moves: 0, bytes: 0, files: 0 };
    c.moves++;
    c.bytes += m.bytes;
    c.files += m.files;
    byCat.set(cat, c);
  }
  const md = [];
  md.push("# 网盘整理方案（自动生成）", "");
  md.push(`- 生成时间：${new Date().toLocaleString("zh-CN")}`);
  md.push(`- 配置：\`${path.basename(opts.config)}\``);
  md.push(`- 迁移操作：**${moves.length} 次**（目录为单位，只改路径不搬数据）`);
  md.push(`- 拿不准的：**${todo.length} 项**（默认落 \`${cfg.defaultTo}\`）`);
  md.push(`- 原位不动：${skipped.length} 项（keep 或空目录）`);
  md.push("");
  md.push("## 一、每个分类会收到多少", "");
  md.push("| 分类 | 移动次数 | 涉及体积 | 文件数 |", "|---|---:|---:|---:|");
  for (const [cat, v] of [...byCat.entries()].sort((a, b) => b[1].bytes - a[1].bytes)) md.push(`| ${cat} | ${v.moves} | ${human(v.bytes)} | ${v.files.toLocaleString()} |`);
  md.push("");
  md.push("## 二、占地最大的 30 次移动", "");
  md.push("| 原路径 | 目标路径 | 占用 | 文件数 |", "|---|---|---:|---:|");
  for (const m of moves.slice(0, 30)) md.push(`| ${m.from} | ${m.to} | ${human(m.bytes)} | ${m.files.toLocaleString()} |`);
  md.push("");
  md.push("## 三、拿不准的（默认落待确认目录）", "");
  md.push("| 目录 | 占用 | 文件数 | 说明 |", "|---|---:|---:|---|");
  for (const t of todo.sort((a, b) => b.bytes - a.bytes)) md.push(`| ${t.name} | ${human(t.bytes)} | ${t.files.toLocaleString()} | ${t.note} |`);
  md.push("");
  md.push("## 四、原位不动", "");
  if (!skipped.length) md.push("- 无");
  for (const s of skipped) md.push(`- \`/${s.name}\`（${human(s.bytes)}，${s.files} 文件）— ${s.note}`);
  md.push("");
  md.push("## 五、执行方式与风险", "");
  md.push("| 项 | 说明 |", "|---|---|");
  md.push("| 怎么搬 | 只改路径（元数据移动），不下载、不上传、不占带宽 |");
  md.push("| 顺序 | 先建目标目录 → 按体积从大到小搬 → 每批核对结果 |");
  md.push("| 防静默改名 | 重名用 fail 策略（宁可报错不悄悄改名） |");
  md.push("| 限流 | 每次移动留间隔；被限流就停下等，不硬刷 |");
  md.push("| 回滚 | 每步记 old→new（迁移清单.json + apply-log.jsonl），可整批搬回 |");
  md.push("| 不做的事 | 不删任何文件 |");
  md.push("");
  fs.writeFileSync(path.join(outDir, "归类方案.md"), md.join("\n"), "utf8");

  log(`迁移 ${moves.length} 次 / 拿不准 ${todo.length} 项 / 原位不动 ${skipped.length} 项`);
  log(`输出：归类方案.md、迁移清单.csv、迁移清单.json（在 ${outDir}）`);
}

main();

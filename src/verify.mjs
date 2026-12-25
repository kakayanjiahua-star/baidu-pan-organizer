#!/usr/bin/env node
/**
 * 迁移核对器（权威版）—— 不看日志、不看目录列表（有缓存），用「文件ID → 当前路径」逐条判定。
 *
 * 判定：当前路径 == 计划目标 → 到位；== 原路径 → 还没动；其他 → 落在别处（列出）
 *
 * 用法：
 *   node src/verify.mjs                                   # 读 scan-out/迁移清单.json
 *   node src/verify.mjs --in scan-out --list path/to/moves.json
 * 依赖：scan-out/文件清单.去重.jsonl（提供 路径→文件ID 映射）
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function log(...a) {
  process.stderr.write(`[verify] ${a.join(" ")}\n`);
}

function parseArgs(argv) {
  const o = { inDir: path.join(process.cwd(), "scan-out"), listFile: null, tokenFile: null, movesFile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") o.inDir = argv[++i];
    else if (argv[i] === "--moves") o.movesFile = argv[++i];
    else if (argv[i] === "--token-file") o.tokenFile = argv[++i];
    else if (argv[i] === "--list") o.listFile = argv[++i];
  }
  return o;
}

/** 找 token 文件：显式参数 → 环境变量 → 当前目录 → 脚本上一级目录 → 脚本同目录 */
function findEnvFile(explicit) {
  if (explicit) return explicit;
  if (process.env.BAIDU_PAN_ENV_FILE) return process.env.BAIDU_PAN_ENV_FILE;
  const candidates = [
    path.join(process.cwd(), "baidu-pan-mcp.env"),
    path.join(HERE, "..", "baidu-pan-mcp.env"),
    path.join(HERE, "baidu-pan-mcp.env"),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

function token(opts) {
  if (process.env.BAIDU_PAN_TOKEN) return process.env.BAIDU_PAN_TOKEN.trim();
  const f = findEnvFile(opts.tokenFile);
  const txt = fs.readFileSync(f, "utf8");
  const m = /BAIDU_PAN_TOKEN\s*=\s*(.+)/.exec(txt);
  if (!m) throw new Error(`在 ${f} 里找不到 BAIDU_PAN_TOKEN`);
  return m[1].trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fileMetas(tok, fsids) {
  const u = new URL("https://pan.baidu.com/rest/2.0/xpan/multimedia");
  u.searchParams.set("method", "filemetas");
  u.searchParams.set("access_token", tok);
  u.searchParams.set("fsids", JSON.stringify(fsids));
  u.searchParams.set("dlink", "0");
  const r = await fetch(u.toString(), { headers: { "User-Agent": "pan.baidu.com", Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  return r.json();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tok = token(opts);
  const movesFile = opts.movesFile || path.join(opts.inDir, "迁移清单.json");
  const plan = JSON.parse(fs.readFileSync(movesFile, "utf8"));
  const keep = new Set(plan.keep || []);
  const moves = [];
  for (const m of plan.moves || []) {
    const top = "/" + String(m.from).split("/").filter(Boolean)[0];
    if (keep.has(top)) continue;
    moves.push({ from: m.from, to: m.to });
  }
  for (const t of plan.todo || []) moves.push({ from: `/${t.name}`, to: `${t.to || ""}` });

  // 路径 → 文件ID
  const want = new Map();
  for (const m of moves) want.set(m.from, null);
  const jsonl = path.join(opts.inDir, "文件清单.去重.jsonl");
  if (fs.existsSync(jsonl)) {
    const rl = readline.createInterface({ input: fs.createReadStream(jsonl, "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      if (want.has(o.path) && want.get(o.path) === null) want.set(o.path, o.fsid);
    }
  }

  const fsidToMove = new Map();
  const noFsid = [];
  for (const m of moves) {
    const f = want.get(m.from);
    if (f) fsidToMove.set(f, m);
    else noFsid.push(m);
  }

  const current = new Map();
  const ids = [...fsidToMove.keys()];
  for (let i = 0; i < ids.length; i += 100) {
    const j = await fileMetas(tok, ids.slice(i, i + 100));
    if (j.errno !== 0) log(`filemetas errno=${j.errno} ${j.errmsg || ""}`);
    for (const it of j.list || []) current.set(it.fs_id, decodeURIComponent(it.path));
    await sleep(700);
  }

  const report = { at: new Date().toISOString(), moved: [], notMoved: [], elsewhere: [], noFsid };
  for (const [fsid, m] of fsidToMove) {
    const cur = current.get(fsid);
    if (!cur) report.elsewhere.push({ ...m, now: "(查不到)" });
    else if (cur === m.to) report.moved.push({ ...m, now: cur });
    else if (cur === m.from) report.notMoved.push({ ...m, now: cur });
    else report.elsewhere.push({ ...m, now: cur });
  }

  fs.mkdirSync(opts.inDir, { recursive: true });
  fs.writeFileSync(path.join(opts.inDir, "核对报告.json"), JSON.stringify(report, null, 1), "utf8");
  log(`共 ${moves.length} 条：到位 ${report.moved.length}｜还没动 ${report.notMoved.length}｜落在别处 ${report.elsewhere.length}｜无ID ${noFsid.length}`);
  for (const x of report.notMoved) log(`  未动：${x.from} → 计划 ${x.to}`);
  for (const x of report.elsewhere.slice(0, 30)) log(`  别处：${x.from} → 现在 ${x.now}（计划 ${x.to}）`);
  log(`报告：${path.join(opts.inDir, "核对报告.json")}`);
}

main().catch((e) => {
  log(`失败：${e.stack || e.message}`);
  process.exit(1);
});

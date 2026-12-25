#!/usr/bin/env node
/**
 * 迁移执行器 —— 按 scan-out/迁移清单.json 真实移动网盘目录。
 *
 * 设计（安全第一）：
 *   - 只改路径（元数据移动），不下载/上传，不删除任何文件
 *   - ondup=fail：遇到重名宁可报错，绝不静默改名
 *   - 每步写 apply-log.jsonl；重跑时自动跳过已成功的 → 可断点续做
 *   - 被限流就停下等，不硬刷
 *   - 干跑：默认只打印计划；加 --go 才真动
 *   - 保留项：配置 keep 的目录、apps（系统目录）
 *
 * 用法：
 *   node apply.mjs                 # 干跑，看要做什么
 *   node apply.mjs --go            # 真执行
 *   node apply.mjs --go --batch 8  # 每批 8 个
 *   node apply.mjs --verify        # 执行后核对结果
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();
const OUT = path.join(CWD, "scan-out");
const LOG = path.join(CWD, "apply-log.jsonl");

/** 永远不动的系统目录（百度自己的应用数据） */
const SKIP = new Set(["/apps"]);

function log(...a) {
  process.stderr.write(`[apply] ${a.join(" ")}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找 token 文件：显式参数 → 环境变量 → 当前目录 → 脚本上一级目录 → 脚本同目录 */
function findEnvFile(explicit) {
  if (explicit) return explicit;
  if (process.env.BAIDU_PAN_ENV_FILE) return process.env.BAIDU_PAN_ENV_FILE;
  const candidates = [
    path.join(CWD, "baidu-pan-mcp.env"),
    path.join(HERE, "..", "baidu-pan-mcp.env"),
    path.join(HERE, "baidu-pan-mcp.env"),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

function token(tokenFile) {
  if (process.env.BAIDU_PAN_TOKEN) return process.env.BAIDU_PAN_TOKEN.trim();
  const f = findEnvFile(tokenFile);
  const txt = fs.readFileSync(f, "utf8");
  const m = /BAIDU_PAN_TOKEN\s*=\s*(.+)/.exec(txt);
  if (!m) throw new Error(`在 ${f} 里找不到 BAIDU_PAN_TOKEN`);
  return m[1].trim();
}

// ── 极简 MCP(SSE) 客户端（与 bridge.mjs 同源逻辑，独立实现以免影响线上桥）──
class McpSse {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.endpoint = null;
    this.pending = new Map();
    this.nextId = 1;
    this.abort = new AbortController();
  }
  async start() {
    const u = new URL(this.url);
    u.searchParams.set("access_token", this.token);
    const res = await fetch(u.toString(), { headers: { Accept: "text/event-stream" }, signal: this.abort.signal });
    if (!res.ok) throw new Error(`SSE HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    let buf = "";
    const sep = /\r?\n\r?\n/;
    const feed = (chunk) => {
      buf += chunk;
      let m;
      while ((m = sep.exec(buf)) !== null) {
        const frame = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        let event = "message";
        const data = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith(":")) continue;
          const i = line.indexOf(":");
          const f = i === -1 ? line : line.slice(0, i);
          let v = i === -1 ? "" : line.slice(i + 1);
          if (v.startsWith(" ")) v = v.slice(1);
          if (f === "event") event = v;
          else if (f === "data") data.push(v);
        }
        const payload = data.join("\n");
        if (event === "endpoint") this.endpoint = new URL(payload, this.url).toString();
        else if (payload && event !== "ping") {
          let msg;
          try {
            msg = JSON.parse(payload);
          } catch {
            continue;
          }
          if (msg.id !== undefined) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
            }
          }
        }
      }
    };
    const dec = new TextDecoder();
    (async () => {
      try {
        for await (const c of res.body) feed(dec.decode(c, { stream: true }));
      } catch {}
    })();
    const deadline = Date.now() + 20_000;
    while (!this.endpoint && Date.now() < deadline) await sleep(150);
    if (!this.endpoint) throw new Error("没拿到 MCP 会话端点（token 可能无效）");
  }
  async rpc(method, params) {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`超时：${method}`));
      }, 120_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
    const r = await fetch(this.endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (!r.ok && r.status !== 202) {
      let d = "";
      try {
        d = (await r.text()).slice(0, 200);
      } catch {}
      throw new Error(`POST ${r.status} ${d}`);
    }
    try {
      await r.arrayBuffer();
    } catch {}
    return p;
  }
  async init() {
    await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "baidu-pan-apply", version: "1.0.0" } });
    await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    })
      .then((r) => r.arrayBuffer())
      .catch(() => {});
  }
  async callTool(name, args) {
    return this.rpc("tools/call", { name, arguments: args });
  }
  stop() {
    try {
      this.abort.abort();
    } catch {}
  }
}

/** 解析 tools/call 的返回：文本 JSON 包在 content[0].text 里 */
function parseToolResult(res) {
  const t = res?.content?.[0]?.text;
  if (typeof t !== "string") return res;
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}

async function createDir(tok, dir) {
  const u = `https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(tok)}`;
  // rtype=0：重名直接返回冲突，**不**自动生成「名字_时间戳」空壳副本（2026-09-25 踩过这个坑）
  const body = new URLSearchParams({ path: dir, isdir: "1", rtype: "0" });
  const r = await fetch(u, { method: "POST", headers: { "User-Agent": "pan.baidu.com" }, body });
  const j = await r.json().catch(() => ({}));
  return j;
}

const AUTH_ERRNOS = new Set([-6, 110, 111, 2003]);

/**
 * 批量移动文件/目录：直调开放平台 xpan/file?method=filemanager&opera=move
 * （官方 MCP 新版工具集已移除 file_move，改由开放平台 REST 接口直接执行）
 */
async function moveFiles(tok, filelist, { sync = true } = {}) {
  const u = `https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&access_token=${encodeURIComponent(tok)}&opera=move`;
  const body = new URLSearchParams({
    async: sync ? "0" : "1",
    filelist: JSON.stringify(filelist),
    ondup: "fail",
  });
  const r = await fetch(u, {
    method: "POST",
    headers: { "User-Agent": "pan.baidu.com", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${r.status} 非 JSON 返回：${text.slice(0, 200)}`);
  }
}

function loadPlan(extraKeep) {
  const plan = JSON.parse(fs.readFileSync(path.join(OUT, "迁移清单.json"), "utf8"));
  const keep = new Set([...(plan.keep || []), ...(extraKeep || [])]);
  const moves = [];
  for (const m of plan.moves) {
    const top = "/" + String(m.from).split("/").filter(Boolean)[0];
    if (keep.has(top)) continue; // 配置 keep 的目录及其子项：不动
    if (SKIP.has(m.from)) continue;
    moves.push({ from: m.from, to: m.to, bytes: m.bytes, files: m.files, note: m.note || "" });
  }
  for (const t of plan.todo) {
    if (SKIP.has(`/${t.name}`)) continue;
    const to = t.to || `${plan.defaultTo || "/9-待你确认"}/${t.name}`;
    moves.push({ from: `/${t.name}`, to, bytes: t.bytes, files: t.files, note: "拿不准 → 待确认" });
  }
  return { moves, kept: plan.moves.length - moves.length + 0, todoCount: plan.todo.length };
}

function readDone() {
  const done = new Set();
  if (!fs.existsSync(LOG)) return done;
  for (const line of fs.readFileSync(LOG, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r.ok) done.add(r.from);
    } catch {}
  }
  return done;
}

async function main() {
  const argv = process.argv.slice(2);
  const go = argv.includes("--go");
  const verify = argv.includes("--verify");
  const sync = argv.includes("--sync");
  const gapMs = argv.includes("--gap") ? Number(argv[argv.indexOf("--gap") + 1]) : 1200;
  const listFile = argv.includes("--list") ? argv[argv.indexOf("--list") + 1] : null;
  const tokenFile = argv.includes("--token-file") ? argv[argv.indexOf("--token-file") + 1] : null;
  const keepList = argv.includes("--keep") ? String(argv[argv.indexOf("--keep") + 1]).split(",").map((s) => s.trim()).filter(Boolean) : [];
  const batchSize = argv.includes("--batch") ? Number(argv[argv.indexOf("--batch") + 1]) : 10;
  const tok = token(tokenFile);
  let moves;
  let kept = 0;
  if (listFile) {
    moves = JSON.parse(fs.readFileSync(listFile, "utf8")).moves.map((m) => ({ from: m.from, to: m.to, bytes: m.bytes ?? 0, files: m.files ?? 0, note: "补做" }));
  } else {
    const p = loadPlan(keepList);
    moves = p.moves;
    kept = p.kept;
  }
  const done = readDone();
  const todo = moves.filter((m) => !done.has(m.from));

  log(`待做 ${todo.length} 条（已成功记录 ${done.size}）；保留原位 ${kept > 0 ? "keep 配置的目录" : "无"}${listFile ? "；来源：指定清单" : ""}${sync ? "；同步模式" : ""}`);

  // 目标父目录
  const parents = new Set();
  for (const m of todo) {
    const p = m.to.replace(/\/[^/]+$/, "");
    if (p) parents.add(p);
  }
  const sortedParents = [...parents].sort((a, b) => a.split("/").length - b.split("/").length);

  if (verify) {
    log("核对模式：只列出目标父目录当前内容，不改动");
    const cli = new McpSse("https://mcp-pan.baidu.com/sse", tok);
    await cli.start();
    await cli.init();
    for (const p of sortedParents) {
      const r = parseToolResult(await cli.callTool("file_list", { dir: p, page: 1 }));
      const list = r?.data?.list ?? [];
      log(`${p} → ${list.length} 项：${list.slice(0, 8).map((x) => x.filename).join("、")}${list.length > 8 ? " …" : ""}`);
      await sleep(700);
    }
    cli.stop();
    return;
  }

  if (!go) {
    log("（干跑）会建这些目录：");
    for (const p of sortedParents) log(`   mkdir ${p}`);
    log(`（干跑）会做这些移动（前 15 条）：`);
    for (const m of todo.slice(0, 15)) log(`   ${m.from}  →  ${m.to}   [${(m.bytes / 1024 ** 3).toFixed(1)} GB]`);
    log(`共 ${todo.length} 条。确认无误后加 --go 真执行。`);
    return;
  }

  // 1) 建目录
  for (const p of sortedParents) {
    const j = await createDir(tok, p);
    const ok = j.errno === 0 || j.errno === -8 || j.errno === 31061; // -8/31061 = 已存在
    log(`mkdir ${p} → errno=${j.errno}${ok ? "" : " " + (j.errmsg || j.show_msg || "")}`);
    await sleep(400);
  }

  // 2) 移动（批量，直调开放平台 xpan filemanager 接口）
  const ws = fs.createWriteStream(LOG, { flags: "a", encoding: "utf8" });
  let okCount = 0;
  let failCount = 0;

  for (let i = 0; i < todo.length; i += batchSize) {
    const batch = todo.slice(i, i + batchSize);
    const filelist = batch.map((m) => ({
      path: m.from,
      dest: m.to.replace(/\/[^/]+$/, "") || "/",
      newname: m.to.split("/").pop(),
      ondup: "fail",
    }));
    let res;
    try {
      res = await moveFiles(tok, filelist, { sync });
    } catch (err) {
      log(`批次 ${i / batchSize + 1} 调用失败：${err.message}；等 60s 重试一次`);
      await sleep(60_000);
      try {
        res = await moveFiles(tok, filelist, { sync });
      } catch (err2) {
        log(`批次仍失败：${err2.message}；记录后继续下一批`);
        for (const m of batch) ws.write(JSON.stringify({ at: new Date().toISOString(), from: m.from, to: m.to, ok: false, err: err2.message }) + "\n");
        failCount += batch.length;
        continue;
      }
    }

    if (AUTH_ERRNOS.has(res?.errno)) {
      log(`认证失败（errno=${res.errno} ${res.errmsg || res.show_msg || ""}），请重新授权更新 BAIDU_PAN_TOKEN，立即停止。`);
      await new Promise((r) => ws.end(r));
      process.exit(2);
    }

    const infos = Array.isArray(res?.info) ? res.info : [];
    const infoByPath = new Map();
    for (const item of infos) {
      if (item?.path) infoByPath.set(item.path, item);
    }

    let batchOk = 0;
    for (let k = 0; k < batch.length; k++) {
      const m = batch[k];
      const info = infoByPath.get(m.from) ?? (infos.length === batch.length ? infos[k] : null);
      const ok = info ? info.errno === 0 : res?.errno === 0;
      const itemErrno = info ? info.errno : res?.errno;
      ws.write(JSON.stringify({ at: new Date().toISOString(), from: m.from, to: info?.to_path ?? m.to, ok, errno: itemErrno, bytes: m.bytes }) + "\n");
      if (ok) {
        okCount++;
        batchOk++;
      } else {
        failCount++;
      }
    }
    log(`批次 ${Math.floor(i / batchSize) + 1}/${Math.ceil(todo.length / batchSize)} 完成：本批成功 ${batchOk}/${batch.length}（累计 成功 ${okCount} / 失败 ${failCount}）`);
    if (res?.errno === 31034) {
      log("触发限流，等 90s");
      await sleep(90_000);
    } else {
      await sleep(gapMs);
    }
  }

  await new Promise((r) => ws.end(r));
  log(`执行结束：成功 ${okCount}，失败 ${failCount}。日志：${LOG}`);
  if (failCount) log(`失败项在日志里，重跑本脚本会自动重试（已成功的会跳过）。`);
}

main().catch((e) => {
  log("失败：", e.stack || e.message);
  process.exit(1);
});

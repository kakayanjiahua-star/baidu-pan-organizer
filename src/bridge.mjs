#!/usr/bin/env node
/**
 * 百度网盘 MCP 转接桥（stdio <-> 官方远程 SSE）
 *
 * 为什么需要它：
 *   - 百度网盘官方 MCP 只提供「远程 SSE」(https://mcp-pan.baidu.com/sse?access_token=...)
 *   - DSH 自带的 MCP 客户端只支持 stdio 与 Streamable HTTP，不认 SSE
 *   - 本桥在中间转接：DSH 用 stdio 跟它说话，它用 SSE 跟百度说话
 * 零依赖：只用 Node 内置 fetch（Node >= 18），不装任何 npm 包。
 *
 * 用法：
 *   node bridge.mjs --token-file ./baidu-pan-mcp.env      # 正常服务模式（DSH 调用）
 *   node bridge.mjs --selftest --token-file ./baidu-pan-mcp.env   # 自检：连一次、打印工具清单、退出
 * 参数：
 *   --token <TOKEN>        直接给 token（优先级最高）
 *   --token-file <PATH>    从 KEY=VALUE 文件读 BAIDU_PAN_TOKEN（默认读同目录 baidu-pan-mcp.env）
 *   --sse-url <URL>        覆盖远程地址（默认 https://mcp-pan.baidu.com/sse）
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SSE = "https://mcp-pan.baidu.com/sse";
const PROTOCOL_VERSION = "2025-06-18";

function log(...a) {
  process.stderr.write(`[baidu-pan-bridge] ${a.join(" ")}\n`);
}

function parseArgs(argv) {
  const o = { sseUrl: DEFAULT_SSE, token: null, tokenFile: null, selftest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sse-url") o.sseUrl = argv[++i];
    else if (a === "--token") o.token = argv[++i];
    else if (a === "--token-file") o.tokenFile = argv[++i];
    else if (a === "--selftest") o.selftest = true;
  }
  return o;
}

function readEnvFile(p) {
  const out = {};
  let txt;
  try {
    txt = fs.readFileSync(p, "utf8");
  } catch {
    return out;
  }
  for (const line of txt.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

function resolveToken(opts) {
  if (opts.token && opts.token.trim()) return opts.token.trim();
  if (process.env.BAIDU_PAN_TOKEN && process.env.BAIDU_PAN_TOKEN.trim()) {
    return process.env.BAIDU_PAN_TOKEN.trim();
  }
  const file = findEnvFile(opts.tokenFile);
  const v = readEnvFile(file).BAIDU_PAN_TOKEN;
  if (v && v.trim()) return v.trim();
  return null;
}

/** 极简 SSE 事件解析：按空行分帧，取 event/data 字段（data 可多行）。 */
function makeSseParser(onEvent) {
  let buf = "";
  const sep = /\r?\n\r?\n/;
  return (chunk) => {
    buf += chunk;
    let m;
    while ((m = sep.exec(buf)) !== null) {
      const frame = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      let event = "message";
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") dataLines.push(value);
      }
      onEvent(event, dataLines.join("\n"));
    }
  };
}

function isAuthError(err) {
  const m = String(err && err.message ? err.message : err);
  return /auth fail|token fail|invalid.?token|errno"?\s*:?\s*(2003|-6)|401|403/.test(m);
}

/**
 * 与百度 SSE 端点的一个会话：GET /sse 拿到 endpoint 事件，之后 POST JSON-RPC，
 * 响应通过 SSE 的 message 事件回来。
 */
class BaiduSseSession {
  constructor({ sseUrl, token, onMessage, onNotification, retry = true }) {
    this.sseUrl = sseUrl;
    this.token = token;
    this.onMessage = onMessage;
    this.onNotification = onNotification;
    this.retry = retry;
    this.endpoint = null;
    this.pendingUntilEndpoint = [];
    this.stopped = false;
    this.connectedOnce = false;
    this.abort = new AbortController();
  }

  get url() {
    const u = new URL(this.sseUrl);
    u.searchParams.set("access_token", this.token);
    return u.toString();
  }

  async run() {
    let attempt = 0;
    while (!this.stopped) {
      try {
        await this.connectOnce();
        attempt = 0;
      } catch (err) {
        if (this.stopped) return;
        // 认证类失败：不自动重试、不反复刷新——那是需要人重新授权的环节，停下来等人处理。
        if (isAuthError(err)) {
          log("认证失败，已停止自动重试（需要人工重新授权）：", err.message);
          log("→ 按 README 第一节重新拿 Access Token，写进 baidu-pan-mcp.env（或客户端插件变量），然后重启 AI 客户端里的百度网盘连接。");
          this.stopped = true;
          try {
            this.abort.abort();
          } catch {}
          setTimeout(() => process.exit(5), 200);
          return;
        }
        attempt++;
        if (!this.retry) throw err;
        const wait = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        log(`连接失败（第 ${attempt} 次）：${err.message}；${Math.round(wait / 1000)}s 后重试`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  async connectOnce() {
    const res = await fetch(this.url, {
      headers: { Accept: "text/event-stream", "Cache-Control": "no-cache" },
      signal: this.abort.signal,
    });
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {}
      throw new Error(`HTTP ${res.status} ${res.statusText}${detail ? ` | ${detail}` : ""}`);
    }
    if (!res.body) throw new Error("响应没有可读流");

    this.connectedOnce = true;
    log("已连接百度网盘官方 MCP（SSE）");
    const feed = makeSseParser((event, data) => this.handleEvent(event, data));
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      feed(decoder.decode(chunk, { stream: true }));
    }
    this.endpoint = null;
    throw new Error("SSE 流已结束");
  }

  handleEvent(event, data) {
    if (event === "endpoint") {
      const abs = new URL(data, this.sseUrl).toString();
      this.endpoint = abs;
      log("已拿到会话端点");
      const queue = this.pendingUntilEndpoint.splice(0);
      for (const body of queue) this.post(body).catch((e) => log("排队请求发送失败：", e.message));
      return;
    }
    if (event === "ping" || !data) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      log("忽略无法解析的事件：", data.slice(0, 120));
      return;
    }
    if (msg && msg.id !== undefined && msg.id !== null) this.onMessage(msg);
    else if (msg && msg.method) this.onNotification(msg);
  }

  async post(body) {
    if (!this.endpoint) {
      this.pendingUntilEndpoint.push(body);
      return;
    }
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (!res.ok && res.status !== 202) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {}
      log(`POST 失败 HTTP ${res.status}${detail ? ` | ${detail}` : ""}`);
    } else {
      try {
        await res.arrayBuffer();
      } catch {}
    }
  }

  stop() {
    this.stopped = true;
    try {
      this.abort.abort();
    } catch {}
  }
}

/** stdio 侧：newline-delimited JSON-RPC。 */
function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = resolveToken(opts);

  if (!token) {
    log("没有找到 Access Token。请把 BAIDU_PAN_TOKEN=... 写进 baidu-pan-mcp.env（同目录）或用 --token 传入。进程退出。");
    process.exit(2);
  }

  const pending = new Map();
  let nextId = 1;
  let session = null;

  const write = (msg) => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  };

  const callRemote = (method, params) => {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`请求超时：${method}`));
      }, 60_000);
      pending.set(id, { resolve, reject, timer, method });
      if (!session) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("尚未连接到百度网盘 MCP"));
        return;
      }
      session.post(body).catch((err) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      });
    });
  };

  const handleLine = async (line) => {
    const text = line.trim();
    if (!text) return;
    let req;
    try {
      req = JSON.parse(text);
    } catch {
      log("stdin 收到非 JSON 内容，已忽略");
      return;
    }

    // 通知类：直接转给远端，不等响应
    if (req.id === undefined || req.id === null) {
      if (req.method && session) session.post(JSON.stringify(req)).catch((e) => log("转发通知失败：", e.message));
      return;
    }

    try {
      const result = await callRemote(req.method, req.params);
      write({ jsonrpc: "2.0", id: req.id, result });
    } catch (err) {
      write({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: `百度网盘 MCP 转接失败：${err.message}` },
      });
    }
  };

  // 简易行读取（stdin 只有 JSON-RPC，不会有二进制）
  let inBuf = "";
  if (!opts.selftest) {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      inBuf += chunk;
      let idx;
      while ((idx = inBuf.indexOf("\n")) !== -1) {
        const line = inBuf.slice(0, idx);
        inBuf = inBuf.slice(idx + 1);
        void handleLine(line);
      }
    });
    process.stdin.on("end", () => process.exit(0));
  }

  if (opts.selftest) {
    void (async () => {
      try {
        const s = new BaiduSseSession({
          sseUrl: opts.sseUrl,
          token,
          retry: false,
          onMessage: (msg) => {
            const p = pending.get(msg.id);
            if (!p) return;
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          },
          onNotification: () => {},
        });
        session = s;
        let runErr = null;
        s.run().catch((err) => {
          runErr = err;
          s.stop();
        });
        const deadline = Date.now() + 20_000;
        while (!s.endpoint && !runErr && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
        if (runErr) throw runErr;
        if (!s.endpoint) throw new Error("20 秒内没拿到会话端点（Token 可能无效）");
        const init = await callRemote("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "baidu-pan-bridge-selftest", version: "1.0.0" },
        });
        log("握手成功：", JSON.stringify(init.serverInfo ?? {}), "protocolVersion=", init.protocolVersion);
        await s.post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
        const tools = await callRemote("tools/list", {});
        const names = (tools.tools || []).map((t) => t.name);
        log(`工具数：${names.length}`);
        process.stdout.write(names.join("\n") + "\n");
        s.stop();
        process.exitCode = 0;
      } catch (err) {
        log("自检失败：", err.message);
        try {
          session?.stop();
        } catch {}
        process.exitCode = 3;
      }
    })();
    return;
  }

  session = new BaiduSseSession({
    sseUrl: opts.sseUrl,
    token,
    onMessage: (msg) => {
      const p = pending.get(msg.id);
      if (!p) {
        write(msg);
        return;
      }
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    },
    onNotification: (msg) => write(msg),
  });
  log(`启动：sseUrl=${opts.sseUrl} token=${token ? token.slice(0, 6) + "…" : "(缺失)"}`);
  void session.run();
}

main();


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
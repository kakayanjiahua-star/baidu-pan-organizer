---
name: baidu-pan-organizer
description: 用一条可控流水线整理百度网盘——扫描全盘清单、生成「网盘地图」（类型/大文件/重复/最乱目录）、按用户配置产出归类方案、经用户确认后逐条移动并核对结果。当用户说「整理网盘 / 网盘太乱 / 把 XX 归类 / 找出重复文件 / 看看我网盘里有什么 / 网盘快满了」时使用。也可用于把网盘接进 AI 客户端（内置 stdio↔SSE 转接桥）。
---

# 百度网盘整理（baidu-pan-organizer）

一条**可控**流水线，不是黑盒。核心承诺：**先看清 → 出方案给用户审 → 干跑 → 执行 → 核对**；永远不删除任何文件。

## 一、铁律（违反即返工）

1. **先方案后动手**：任何移动之前，必须先产出 `归类方案.md`（Markdown 表）给用户看，得到明确同意才能 `--go`。
2. **默认干跑**：`apply.mjs` 不加 `--go` 只打印计划。永远不要"顺手"加 `--go`。
3. **拿不准就不动**：没命中任何规则的目录落 `defaultTo`（待确认），**绝不替用户猜**。
4. **一个文件都不删**：官方 MCP 没有删除接口；空目录、重复副本一律列清单交给用户手动删。
5. **重名宁可报错**：`ondup=fail`。**不要**用 `overwrite` / `newcopy` 掩盖冲突。
6. **同步执行**：`async=0`。异步不返回逐项结果，日志会骗你。
7. **核对要按文件 ID**：目录列表接口有缓存，只有 `filemetas` 查真实 `path` 才算数；"没报错"不等于成功。
8. **token 不进仓库、不进对话历史**：只写在本地 `baidu-pan-mcp.env` 或客户端插件变量里。

## 二、标准流程

> 作为插件安装时，脚本位于本 `SKILL.md` 所在目录的上两级 `../../src/`；在仓库根目录运行时直接用 `src/`。如果只需要做单次查询、列目录或小规模操作，也可以直接调用已接入的 `baidu-pan` MCP 工具。

```bash
# 0) 连接自检（第一次用、或报认证错误时）
node src/bridge.mjs --selftest

# 1) 扫描（可中断，重跑自动续扫）
node src/scan.mjs --out-dir scan-out --limit 10000 --delay 45000

# 2) 清洗与结构
node src/dedup.mjs            # 必须：翻页会重复抓，按 fs_id 去重
node src/check-fsid.mjs       # 自检：确认同一 fs_id 不对应多个路径
node src/structure.mjs        # 一级 → 二级结构
node src/analyze.mjs          # 网盘地图（类型/大文件/重复/命名问题）

# 3) 配置分类规则（先和用户对一遍！）
cp examples/classify.config.json classify.config.json
node src/plan.mjs             # → scan-out/归类方案.md，把它读给用户听

# 4) 执行（用户点头之后）
node src/apply.mjs                                  # 干跑
node src/apply.mjs --go --sync --batch 3 --gap 4000 # 真执行

# 5) 核对
node src/verify.mjs           # 到位 / 还没动 / 落在别处
```

## 三、向用户汇报的格式

- **第一屏给现状表**：条目数、总体积、占地最大的目录、最乱的目录、重复量。
- **给方案时**：分组表（每组装什么、多少体积）+ 「拿不准清单」+ 需要他拍板的 2–3 件事。
- **执行后**：到位多少 / 没动多少 / 需要他手动处理什么（删空目录、删重复副本、平台禁止移动的目录）。
- 不要贴日志、不要贴原始 JSON。

## 四、必须知道的坑（详见 docs/pitfalls.md）

| 坑 | 正确做法 |
|---|---|
| 官方只有 SSE，多数客户端不认 | 用 `bridge.mjs` 转 stdio |
| `xpan/file?method=listall` 报 31064 | 用 `xpan/multimedia?method=listall&path=…&recursion=1` |
| 翻页重复抓（实测 59.9 万 → 去重后 41.3 万） | `dedup.mjs` 按 fs_id 去重 |
| `mkdir rtype=1` 造出 `名字_时间戳` 空壳 | 用 `rtype=0`，容忍"已存在" |
| `file_move` 的 `newname` 是**文件名** | 别把"目标文件夹"当 `newname`，否则文件被改名 |
| `async=1` 不返回逐项结果 | 一律 `async=0` |
| 目录列表有缓存，误判"没搬" | 核对用 `filemetas` 按 fs_id 查 path |
| curl 里 `fsids=[1,2]` 被当通配 | 加 `-g` |
| 限流 `errno 31034` | 页间隔 ≥ 45s；逐条重试；撞到就停下等 |
| 个别目录平台禁止移动（`errno 445`） | 记入"需人工处理"，别硬试 |
| 百度对多数文件返回**脱敏 md5** | 只有标准 32 位 md5 才算"确证重复"，其余标"疑似" |

## 五、认证失败时

`token fail / errno 2003 / 401 / 403` = 需要**用户本人**重新授权。正确做法：把授权链接给他、说清怎么做、**停下来等**；
不要自动重试、不要刷新、不要"再试一次"。桥已内置：认证类失败会立即停止重试并明确报错。

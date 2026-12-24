<div align="center">
  <img src="docs/banner.png" alt="Baidu Pan Organizer" width="100%">
  <h1>Baidu Pan Organizer</h1>
  <p><b>Tidy up a messy Baidu Netdisk (百度网盘) with a controllable pipeline.</b><br/>
  Official MCP is SSE-only, so half the clients can't connect — here is a bridge, a workflow, and the pitfalls we actually hit.</p>

  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square"></a>
  <img alt="Node" src="https://img.shields.io/badge/Node-%E2%89%A518-339933?style=flat-square&logo=node.js&logoColor=white">
  <img alt="deps" src="https://img.shields.io/badge/dependencies-0-4F46E5?style=flat-square">
  <img alt="never deletes" src="https://img.shields.io/badge/deletes-never-0EA5E9?style=flat-square">
</div>

> 中文文档见 [README.md](README.md)（更详细，含完整踩坑清单）

## Why

The official Baidu Netdisk MCP server exists (16 tools: list, search, move, copy, rename, mkdir, share…), but:

| Problem | Reality | What this project does |
|---|---|---|
| SSE only | DSH / many clients speak `stdio` only | **Zero-dependency `stdio ⇄ SSE` bridge** |
| Huge disks are opaque | Hundreds of thousands of files — no big picture | **Scan first**: a "disk map" (types, largest files, duplicates) |
| Letting AI move files is scary | Wrong move / silent rename / data loss | **Plan → your approval → dry run → execute → verify**, and it **never deletes** |

## How it works

<img src="docs/architecture.png" alt="architecture" width="100%">

## Quick start

```bash
git clone https://github.com/kakayanjiahua-star/baidu-pan-organizer.git
cd baidu-pan-organizer          # Node >= 18, no npm install needed

echo 'BAIDU_PAN_TOKEN=your_token' > baidu-pan-mcp.env   # see README for how to get one
node src/bridge.mjs --selftest                          # verify the bridge + token

node src/scan.mjs                                       # 1. scan (resumable)
node src/dedup.mjs && node src/structure.mjs
node src/analyze.mjs                                    # 2. disk map
cp examples/classify.config.json classify.config.json   # 3. your categories
node src/plan.mjs                                       #    → plan for your review
node src/apply.mjs                                      # 4. dry run
node src/apply.mjs --go --sync --batch 3 --gap 4000     #    execute
node src/verify.mjs                                     # 5. verify by file id
```

## Highlights from the pitfall list

- Official `/mcp` endpoint is **404**; only `/sse` works.
- The official local stdio build ships **one tool (upload)**, not the full set.
- `xpan/file?method=listall` → `31064 not authorized`; use `xpan/multimedia...&path=`.
- Pagination **returns duplicates**: 598,878 raw → 413,025 unique by `fs_id`.
- `mkdir rtype=1` silently creates `name_timestamp` junk folders → use `rtype=0`.
- `file_move`'s `newname` is a **file name**, not a folder — mixing them renames your files.
- `async=1` returns no per-item result: **always `async=0`**.
- Directory listing is **cached**: verify with `filemetas` by `fs_id`, never trust "no error".
- Most files come back with an **obfuscated md5** — only 32-hex md5 counts as a confirmed duplicate.
- No delete API at all: empty folders / duplicates are handed back to the user.

Full list: [`docs/pitfalls.md`](docs/pitfalls.md) (Chinese).

## Safety

Never deletes · metadata-only moves · `ondup=fail` (no silent renames) · every step logged to `apply-log.jsonl` (reversible) · dry run by default · token stays local and is git-ignored · a pre-commit privacy gate ships with the repo.

## Agent skill & Antigravity plugin

- **Antigravity**: Install this repo directly as a plugin (`agy plugin install .`) to bundle both the MCP bridge (`mcp_config.json`) and the agent skill (`skills/baidu-pan-organizer/SKILL.md`), then set `BAIDU_PAN_TOKEN` on the plugin page. Or merge [`configs/antigravity.mcp.json`](configs/antigravity.mcp.json) into `~/.gemini/config/mcp_config.json`.
- **Other clients**: Drop [`SKILL.md`](SKILL.md) into your skills folder and the agent will follow *scan → plan → your approval → dry run → execute → verify* instead of moving files blindly.

## License

[MIT](LICENSE) · Not affiliated with Baidu; use of the open platform API is subject to its terms.

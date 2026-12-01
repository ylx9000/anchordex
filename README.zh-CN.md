<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
  <img src="assets/logo-light.svg" width="128" alt="AnchorDex logo">
</picture>

# AnchorDex

[English](README.md) · 更新日志见 [CHANGELOG.md](CHANGELOG.md)

![release](https://img.shields.io/github/v/tag/ylx9000/anchordex?label=release&style=flat-square)
![CI](https://img.shields.io/github/actions/workflow/status/ylx9000/anchordex/ci.yml?branch=main&label=CI&style=flat-square)
![node](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)
![dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat-square)
![license](https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square)
![stars](https://img.shields.io/github/stars/ylx9000/anchordex?style=social)

</div>

面向编程 Agent 的按需调阅、自校验 Markdown 长期记忆库，基于 Node.js 实现，零外部 npm 依赖。

AnchorDex 将工程经验沉淀为 `~/.memory-vault` 中的作用域 Markdown 卡片，替代不断膨胀的常驻系统提示词（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`）。Agent 在需要时按条件检索取卡、入库前实测路径与行号锚点、就地保留不可变纠错记录，并支持在 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor** 与 **DSH** 之间共用同一份本地记忆库。

> [!NOTE]
> 所有索引、检索、实测与原子写入均在本地 `~/.memory-vault`（或 `$MEMORY_VAULT_DIR`）以纯 Markdown 文件完成，不依赖外部数据库或云端服务。

## 核心机制

### 1. 轻量索引与按需检索

- **`00-System/INDEX.md`**：维护紧凑的场景路由表与摘要，Agent 在执行陌生任务前先查索引，再按需读取具体卡片正文。
- **`00-System/INDEX-full.md` 与路径隔离缓存**：生成全量元数据清单及单文件 JSON 检索缓存（`~/.cache/memory-vault/memory-search-cache-<vault-hash>.json`），读取前逐卡核对 `statSync` 元数据，原地直接修改卡片时自动失效并重新扫描。

### 2. 作用域边界与精准弃权

- **作用域声明（`applies_when` / `not_when`）**：每张卡片在 YAML frontmatter 中声明明确适用条件，缺少边界定义或已退役的卡片不进入常规召回。
- **分层混合检索（`memory-search.mjs`）**：基于中英双语 BM25+IDF，严格区分双向等价别名（`strict`）、单向弱关联（`weak`）与跨领域泛词（`generic`）。
- **`PreInvocation` 弃权门槛**：仅在特异度与覆盖度达标时按需注入 `0–3` 张卡片；无关提问静默返回 `{}`，避免向上下文注入噪声。

### 3. 锚点实测与写前门禁

- **落盘校验（`memory-verify.mjs`）**：对照本机文件系统校验卡片中引用的文件路径、`file:line` 行号、计数断言与 `superseded_by` 链接。
- **写前拦截**：`memory_write` 或 `memory_correct` 校验存在 `FAIL` 时，MCP 返回 `isError: true` 并跳过重建 `INDEX.md` 与检索缓存。
- **旁路兜底（`PostToolUse` + `Stop`）**：`PostToolUse` 剥离 UTF-8 BOM 并登记改动路径；`Stop` 在 Git 与非 Git 仓库下统一校验已登记改动与 `[git-delta]` 直接写入，确认 `0 FAIL` 后再刷新索引与基线。

### 4. 诚实元数据与不可变修订

- **`verified_at` 纪律**：`memory_write` 仅在明确传入已核验日期时写入 `verified_at`，`status: draft` 自动省略该字段。
- **追加式更正（`memory_correct`）**：事实更新时在正文顶部追加带日期 `CORRECTION` 块并保留原文；替代旧卡使用 `--supersede <new-card>`（`status: superseded`）。
- **双时态状态**：支持 `approved`、`draft`、`pending`、`archived`（保留检索并豁免 30 天环境陈旧告警）、`superseded` 与 `reverted`。

## 架构与多端共享

```text
用户提问  ─▶ PreInvocation Hook（autoRecall 弃权门槛 + 缓存）─▶ 按需注入 0–3 张卡，无关则静默
AgentTurn ─▶ MCP Server（stdio JSON-RPC 2.0）或按 SKILL_DIR 定位的 CLI 回退
直接编辑  ─▶ PostToolUse Hook（剥离 UTF-8 BOM + 登记改动路径）
回合结束  ─▶ Stop Hook（核对 PostToolUse + [git-delta]；仅 0 FAIL 时刷新索引并推进基线）
本地真相  ─▶ ~/.memory-vault/（writeFileAtomic 原子替换 + 按 Vault 路径哈希隔离缓存）
```

### 支持框架

| 客户端 | 安装路径（`install.mjs`） | 支持层级 | MCP 与 Hooks 注册方式 | Vault 路径对齐方式 |
| --- | --- | --- | --- | --- |
| **Antigravity** | `~/.gemini/config/plugins/memory-vault` | Skill + MCP + 4 Hooks | `mcp_config.json` + 插件内 `hooks.json`（`SessionStart`、`PreInvocation`、`PostToolUse`、`Stop`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Claude Code** | `~/.claude/skills/memory-vault` | Skill + MCP + 4 Hooks | `~/.claude.json`（`mcpServers.memory_vault`）+ `~/.claude/settings.json`（`SessionStart`、`UserPromptSubmit`、`PostToolUse`、`Stop`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Codex CLI** | `~/.codex/skills/memory-vault` | Skill + MCP | `~/.codex/config.toml`（`[mcp_servers.memory_vault]`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Cursor** | `~/.cursor/skills/memory-vault` | Skill + MCP | `~/.cursor/mcp.json`（`mcpServers.memory_vault`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **DSH** | `~/.dsh/skills/memory-vault` | Skill + CLI | 原生 Skill / CLI 工具 | `plugin-config.json` |

> [!NOTE]
> Antigravity 原生读取插件目录下的 `~/.gemini/config/plugins/memory-vault/hooks.json`。Codex CLI、Cursor 与 DSH 当前仅安装 Skill + MCP/CLI 层，不自动挂载 Hooks；如需跳过注册 `~/.claude/settings.json` 或 `hooks.json`，可附加 `--no-hooks`。

所有卡片写入、索引重建、纠错修订与配置文件更新均通过 `writeFileAtomic()` 完成（同目录唯一临时文件 + `renameSync` 及文件锁退避重试），确保多端并发访问时不产生半截文件。

## 安装与使用

运行环境：**Node.js >= 20**（无需 `npm install`；若需 `memory_harvest` 解压 `.zst`/`.zstd` 格式会话日志，建议 **Node.js >= 22.15.0** 以启用内置 `zlib.zstdDecompressSync`）。

### 自动探测已安装客户端

```bash
git clone https://github.com/ylx9000/anchordex.git
cd anchordex

# 仅向本机已存在的客户端配置目录安装，不为未安装工具建空目录
node scripts/install.mjs --target auto

# 只读检查：查看 Vault 卡数、各端 Skill/MCP 状态与路径是否一致
node scripts/install.mjs --status
```

### 按端安装与自定义路径

```bash
node scripts/install.mjs --target antigravity
node scripts/install.mjs --target claude
node scripts/install.mjs --target codex
node scripts/install.mjs --target cursor
node scripts/install.mjs --target dsh
node scripts/install.mjs --target all

# 为已探测客户端统一指定自定义 Vault（同步写入 plugin-config.json）
node scripts/install.mjs --target auto --vault ~/notes/agent-memory

# 仅安装纯 Skill（不修改任何 MCP 配置）
node scripts/install.mjs --target skill --skill-dir ~/.agents/skills/memory-vault --no-mcp

# 卸载各端 Skill 与 MCP 注册项（绝不删除 ~/.memory-vault 记忆数据）
node scripts/install.mjs --uninstall --target auto
```

### Agent Skills CLI 安装

```bash
npx skills add ylx9000/anchordex
```

`npx skills add` 仅安装独立 Agent Skill 与 CLI 回退脚本（首次使用时自动初始化 `~/.memory-vault/`）；如需为 Claude Code / Codex / Cursor 自动注册 MCP Server 或启用 Antigravity 生命周期 Hooks（`PreInvocation` / `PostToolUse` / `Stop`），请运行 `node scripts/install.mjs --target auto`。

## 自定义扩展与会话收割

- **`00-System/routes.json`**（[routes.json.example](templates/vault/00-System/routes.json.example)）：置顶 `INDEX.md` 高频场景路由。
- **`00-System/synonyms.json`**（[synonyms.json.example](templates/vault/00-System/synonyms.json.example)）：扩充项目专属 `strict` 同义词组、`weak` 关联与 `generic` 泛词守卫。
- **`memory_harvest`（`memory-harvest.mjs`）**：扫描 Claude Code、Codex CLI、Antigravity（`transcript_full.jsonl` / `transcript.jsonl`）与 DSH 最近会话中的用户纠正和工具连续报错。

## 本地验证

```bash
npm test            # 端到端隔离测试（MCP、Hooks、原子写、多端安装、零初始化冷启动）
npm run test:eval   # 中英文准确率、负例弃权门禁与原地编辑缓存失效评测
npm run check       # UTF-8 无 BOM、LF 换行、版本号一致性与敏感信息扫描
npm run status      # 各端安装状态与 Vault 路径对齐报告
```

## 开源协议

[MIT](LICENSE) © ylx9000

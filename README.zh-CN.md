<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
  <img src="assets/logo-light.svg" width="128" alt="AnchorDex logo">
</picture>

# AnchorDex

**面向编程 Agent 的按需调阅、自校验 Markdown 长期记忆库**
*（Agent Skill + stdio MCP Server + 生命周期 Hooks · 零外部 npm 依赖）*

[English](README.md) · [更新日志](CHANGELOG.md)

![release](https://img.shields.io/github/v/tag/ylx9000/anchordex?label=release&style=flat-square)
![CI](https://img.shields.io/github/actions/workflow/status/ylx9000/anchordex/ci.yml?branch=main&label=CI&style=flat-square)
![node](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)
![dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat-square)
![license](https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square)
![stars](https://img.shields.io/github/stars/ylx9000/anchordex?style=social)

</div>

AnchorDex 将工程经验沉淀为 `~/.memory-vault` 中的作用域 Markdown 卡片，替代不断膨胀的常驻系统提示词（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`）。Agent 在需要时按条件检索取卡、入库前实测路径与行号锚点、就地保留不可变纠错记录，并支持在 **Antigravity**、**Claude Code**、**Codex CLI**、**Cursor** 与 **DSH** 之间共用同一份本地记忆库。

> [!NOTE]
> 所有索引、检索、实测与原子写入均在本地 `~/.memory-vault`（或 `$MEMORY_VAULT_DIR`）以纯 Markdown 文件完成，不依赖向量数据库、云端服务或外部 npm 包。

## 快速上手

运行环境：**Node.js >= 20**（无需 `npm install`；若需 `memory_harvest` 解压 `.zst`/`.zstd` 会话日志，建议 **Node.js >= 22.15.0**）。

**方式 A — 自动探测本机客户端并安装 Skill + MCP + Hooks（推荐）：**

```bash
git clone https://github.com/ylx9000/anchordex.git
cd anchordex
node scripts/install.mjs --target auto   # 仅向本机已存在的客户端写入，不建空目录
node scripts/install.mjs --status        # 只读检查各端安装状态与 Vault 路径对齐
```

**方式 B — Agent Skills CLI（`npx skills`）与 npm CLI（`npx anchordex`）：**

```bash
npx skills add ylx9000/anchordex         # 安装独立 Agent Skill 与 CLI 脚本
npx -y anchordex install --target auto   # 发布至 npm 后可直接免克隆安装
npx -y anchordex mcp                     # 直接作为 stdio MCP Server 启动
```

**试写一张项目卡，再按问题调阅：**

```bash
node scripts/cli.mjs remember "这个项目统一使用 pnpm 安装依赖。" --project demo/web --dry-run
node scripts/cli.mjs remember "这个项目统一使用 pnpm 安装依赖。" --project demo/web --approve
node scripts/cli.mjs read --query "这个项目用哪个包管理器？" --project demo/web
```

`--dry-run` 仅预演。省略 `--approve` 时保存为 `draft`，手动检索可见，自动召回跳过。将 `demo/web` 换成实际项目标识，读写时保持一致。全局卡片获批时需通过 `--applies-when` 指明适用条件。

## 为什么做 AnchorDex？

| 传统平面提示词记忆的痛点 | AnchorDex 的解法 |
| --- | --- |
| `CLAUDE.md` / `AGENTS.md` 越写越长，无关任务也白烧上下文 | 通过 `00-System/INDEX.md` 与 `PreInvocation` 弃权门槛，仅注入 `0–3` 张匹配卡；无关提问静默返回 `{}` |
| AI 容易把过时路径、错误行号或未实测猜测写进记忆并反复误导后续会话 | `memory-verify.mjs` 对照磁盘校验路径、`file:line` 与 `superseded_by`；不通过则 MCP 返回 `isError: true` 并拦截建索引 |
| 修改旧结论会覆盖上下文，且多个 AI 客户端记忆互相割裂 | `memory_correct` 在顶部追加带日期 `CORRECTION` 块并保留原文；5 个客户端通过 `writeFileAtomic()` 共用同一 `~/.memory-vault` |

### 作用域卡片示例

```markdown
---
kind: mistake
title: PowerShell 5.1 misreads UTF-8 .ps1 scripts without BOM
tags: [powershell, ps1, encoding, bom, utf8]
status: approved
created: 2026-11-28
updated: 2026-11-28
applies_when: Running .ps1 scripts containing non-ASCII characters in Windows PowerShell 5.1
not_when: Running pure ASCII scripts or PowerShell 7+ (pwsh) only
---

# Symptom
A valid `.ps1` file fails in `powershell.exe` 5.1 with syntax errors or silently corrupts non-ASCII strings.
```

由于 `applies_when` 与 `not_when` 边界清晰，当你排查 PowerShell 5.1 编码问题时它会被精准召回；当你只是写 `pwsh` 或 Python/Node 代码时则会主动弃权。

## 支持框架

| 客户端 | 安装路径（`install.mjs`） | 支持层级 | MCP 与 Hooks 注册方式 | Vault 路径对齐方式 |
| --- | --- | --- | --- | --- |
| **Antigravity** | `~/.gemini/config/plugins/memory-vault` | Skill + MCP + 4 Hooks | `mcp_config.json` + 插件内 `hooks.json`（`SessionStart`、`PreInvocation`、`PostToolUse`、`Stop`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Claude Code** | `~/.claude/skills/memory-vault` | Skill + MCP + 4 Hooks | `~/.claude.json`（`mcpServers.memory_vault`）+ `~/.claude/settings.json`（`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Codex CLI** | `~/.codex/skills/memory-vault` | Skill + MCP | `~/.codex/config.toml`（`[mcp_servers.memory_vault]`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **Cursor** | `~/.cursor/skills/memory-vault` | Skill + MCP | `~/.cursor/mcp.json`（`mcpServers.memory_vault`） | `MEMORY_VAULT_DIR` + `plugin-config.json` |
| **DSH** | `~/.dsh/skills/memory-vault` | Skill + CLI | 原生 Skill / CLI 工具 | `plugin-config.json` |

> [!NOTE]
> Antigravity 原生读取插件目录下的 `~/.gemini/config/plugins/memory-vault/hooks.json`。Codex CLI、Cursor 与 DSH 当前仅安装 Skill + MCP/CLI 层，不自动挂载 Hooks；如需跳过注册 `~/.claude/settings.json` 或 `hooks.json`，可附加 `--no-hooks`。

## 架构与数据流

```text
用户提问  ─▶ PreInvocation Hook（autoRecall 弃权门槛 + 缓存）─▶ 按需注入 0–3 张卡，无关则静默
AgentTurn ─▶ MCP Server（stdio JSON-RPC 2.0）或按 SKILL_DIR 定位的 CLI 回退
直接编辑  ─▶ PostToolUse Hook（剥离 UTF-8 BOM + 登记改动路径）
回合结束  ─▶ Stop Hook（核对 PostToolUse + [git-delta]；仅 0 FAIL 时刷新索引并推进基线）
本地真相  ─▶ ~/.memory-vault/（writeFileAtomic 原子替换 + 按 Vault 路径哈希隔离缓存）
```

### 从 1.0 / 1.1 升级

1. 备份 Vault 与客户端配置。使用与首次安装相同的 `--target` 重新运行安装器。安装器会保留已配置的库路径。若各端使用不同的库，请显式指定 `--vault`。将记忆库和技能目录分开放置。
2. 重启客户端。安装器会重建新版缓存。手动部署时，在设置 `MEMORY_VAULT_DIR` 后运行 `node scripts/cli.mjs index --write`。已有卡片无需转换。手动检索仍可查到草稿与归档卡，自动召回只接收 `approved` 卡片。
3. 卸载会依据 `.anchordex-files.json` 校验文件摘要，只清理本工具安装且未被修改的文件。无清单的旧版目录和用户新增文件会保留。

默认校验失败时，MCP 保留原文件。若提示 `committed: true` 且索引更新失败，只需重建索引。用 `correct --dry-run` 预演更正。校验报告中的 `checks` 和 `unknown` 用于判断覆盖范围，零失败不能证明每个事实都已核实。

同一本机 Vault 的写入、更正和索引重建通过 `.state/anchordex.lock` 串行化。锁等待上限为 10 秒。进程异常退出后，如持续报告占用，先核对锁中记录的 PID 并确认所有写进程均已停止，再清理遗留锁。外部编辑器和跨机器同步不受这把锁协调。

<details>
<summary>核心机制详解（轻量索引、弃权门槛、锚点门禁、双时态历史）</summary>

### 1. 轻量索引与按需检索

- **`00-System/INDEX.md`**：维护紧凑的场景路由表与摘要，Agent 在执行陌生任务前先查索引，再按需读取具体卡片正文。
- **`00-System/INDEX-full.md` 与路径隔离缓存**：生成全量元数据清单及单文件 JSON 检索缓存（`~/.cache/memory-vault/memory-search-cache-<vault-hash>.json`），读取前逐卡核对 `lstatSync` 元数据，原地直接修改卡片时自动失效并重新扫描。
- **分层调阅（`memory_read`）**：传入 `rel` 默认返回完整原文，传入 `query` 时仅在首选卡唯一满足自动召回条件时返回摘要。多张卡均适用或版本不明时，返回候选及适用条件，供 Agent 继续核对。

| `level` | 调阅内容 | CLI 用法 |
| --- | --- | --- |
| `0` | 标题、状态、可信度与替代提示 | `read <rel> --level 0` |
| `1` | 最新更正或结论段首段，默认最多 360 个字符 | `read --query "PowerShell 5.1 中文乱码"` |
| `2` | 解决步骤、适用边界与证据，默认最多 1,200 个字符 | `read <rel> --level 2` |
| `3` | 完整 Markdown 原文，含 YAML 与更正历史 | `read <rel>` |

`--max-chars` 限制正文字符数。已更正卡片的 `1` / `2` 级只摘录最新更正。已退役卡片在简读时仅显示元数据与提示。

### 2. 作用域边界与精准弃权

- **项目标识（`project_id`）**：`remember`、`search` 与 `read` 共用 `--project`（MCP 参数 `project`，Hooks 读取 `MEMORY_VAULT_PROJECT`）。检索包含全局卡与同项目卡。未指定项目时只检索全局卡。项目标识用于筛选，共享 Vault 的文件与完整索引仍在本机可读。
- **口语检索（`search --explain`）**：输入“之前那个中文脚本乱码怎么解决的”，可查看候选卡的 `decision`（`auto` / `review` / `excluded`）及原因。示例卡要求 PowerShell 5.1，缺少版本时提示 `version_needed`，明确使用 PowerShell 7 时排除。
- **作用域声明（`applies_when` / `not_when`）**：每张卡片在 YAML frontmatter 中声明明确适用条件，缺少边界定义或已退役的卡片不进入常规召回。
- **分层混合检索（`memory-search.mjs`）**：基于中英双语 字段加权与平滑 IDF，严格区分双向等价别名（`strict`）、单向弱关联（`weak`）与跨领域泛词（`generic`）。
- **`PreInvocation` 弃权门槛**：仅在特异度与覆盖度达标时按需注入 `0–3` 张卡片；无关提问静默返回 `{}`，避免向上下文注入噪声。

### 3. 锚点实测与写前门禁

- **一句话写卡（`memory_remember`）**：根据 `text` 补齐分类、标题、标签与相对路径。正文和作用域相同的有效卡返回 `duplicate`，相似卡返回 `review` 并列出原有结论。确认两条规则确需并存时可传 `--allow-similar`，旧结论有误时使用 `memory_correct`。同一条草稿补齐条件后可用 `--approve` 原地批准。
- **落盘校验（`memory-verify.mjs`）**：对照本机文件系统校验卡片中引用的文件路径、`file:line` 行号、计数断言与 `superseded_by` 链接。
- **写前拦截**：`memory_write` 或 `memory_correct` 校验存在 `FAIL` 时，MCP 返回 `isError: true` 并跳过重建 `INDEX.md` 与检索缓存。
- **旁路兜底（`PostToolUse` + `Stop`）**：`PostToolUse` 剥离 UTF-8 BOM 并登记改动路径；`Stop` 在 Git 与非 Git 仓库下统一校验已登记改动与 `[git-delta]` 直接写入，确认 `0 FAIL` 后再刷新索引与基线。

### 4. 诚实元数据与不可变修订

- **`verified_at` 纪律**：`memory_write` 仅在明确传入已核验日期时写入 `verified_at`，`status: draft` 自动省略该字段。
- **追加式更正（`memory_correct`）**：事实更新时在正文顶部追加带日期 `CORRECTION` 块并保留原文；替代旧卡使用 `--supersede <new-card>`（`status: superseded`）。
- **双时态状态**：支持 `approved`、`draft`、`pending`、`archived`（保留检索并豁免 30 天环境陈旧告警）、`superseded` 与 `reverted`。

</details>

<details>
<summary>按端安装、自定义 Vault 与安全卸载命令</summary>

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

</details>

## 自定义扩展与会话收割

- **`00-System/routes.json`**（[routes.json.example](templates/vault/00-System/routes.json.example)）：置顶 `INDEX.md` 高频场景路由。
- **`00-System/synonyms.json`**（[synonyms.json.example](templates/vault/00-System/synonyms.json.example)）：扩充项目专属 `strict` 同义词组、`weak` 关联与 `generic` 泛词守卫。
- **`memory_harvest`（`memory-harvest.mjs`）**：扫描 Claude Code、Codex CLI、Antigravity（`transcript_full.jsonl` / `transcript.jsonl`）与 DSH 最近会话中的用户纠正和工具连续报错。

## 本地验证

```bash
npm test            # 端到端隔离测试（MCP、Hooks、原子写、多端安装、零初始化冷启动）
npm run test:eval   # 中英文准确率、负例弃权门禁与原地编辑缓存失效评测
npm run test:package # 离线打包安装、CLI 写卡、项目调阅与 MCP 启动
npm run check       # UTF-8 无 BOM、LF 换行、版本号一致性与敏感信息扫描
npm run status      # 各端安装状态与 Vault 路径对齐报告
```

## 开源协议

[MIT](LICENSE) © ylx9000

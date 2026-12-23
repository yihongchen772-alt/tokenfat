<div align="center">

# ⚡ tokenfat

**面向 AI 编程工具的零摩擦上下文压缩套件、Lazy MCP 瘦身代理与本地 Token 浪费法医体检。**

100% 纯本地、零联网、0 API 费用：集 **默认 0 常驻 MCP 零开局税**、**实时净省账本（`gain` + `--snapshot` + `--compare`）**、**29 个终端语义压缩器与无损回溯（`run` / `recall`）**、**0 依赖词法骨架摘要与符号直读（`--digest` / `read`）**、**Lazy MCP Proxy 一键瘦身（`--diet-mcp` / `mcp-proxy`）**、**5 端统一 Anchor v2 与零模型成本 `/handoff`** 以及 **Apple Health 营养成分表卡片** 于一体，支持 **Claude Code、Antigravity、Codex、Claude 桌面端、Gemini CLI、OpenCode 与 Cursor**。

**永不拦截你发消息。绝不截断你要读的正经大文件或整个文件夹。**

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/隐私承诺-100%25%20纯本地%20%E2%80%A2%20零联网-10b981?style=flat-square)](#隐私与零遥测承诺)
[![Zero LLM Cost](https://img.shields.io/badge/模型费用-%240%20纯确定性算法-f59e0b?style=flat-square)](#为什么需要-tokenfat)

```bash
npx tokenfat --zh                                 # 1. 两秒离线体检 7 端本地日志，揪出真实浪费
npx tokenfat --cure --apply --zh                  # 2. 安装 5 端 Anchor v2 + 锁文件防护（默认 0 常驻 MCP 税）
npx tokenfat --digest ./src                       # 3. 整目录带行号骨架 + 依赖拓扑地图（体积缩 95%–99%）
npx tokenfat read src/cure/handoff.ts --symbol generateDeterministicHandoff
npx tokenfat run -- npm test                      # 4. 29 个语义压缩器 + 无损落盘 `recall` 回溯
npx tokenfat --diet-mcp --zh                      # 5. 预览把高税 stdio MCP 收拢到 <=160 tok/turn 代理
npx tokenfat handoff --zh                         # 6. 毫秒级 0 模型成本生成 <=35 行 `.tokenfat-handoff.md`
npx tokenfat gain --compare --zh                  # 7. 查看真实净省账本（真实单价 − 自身开局税 + 前后对比）
```

</div>

---

> **`ccusage`** 只告诉你账单总额；  
> **`rtk`** 激进改写终端命令，容易把报错截丢引发“压缩陷阱”或击穿权限白名单；  
> **`tokenfat`** 用纯确定性本地算法（`$0` 模型费）把长对话烧钱的根因逐层治干净：**默认 0 常驻 MCP 开局税**、无损 `recall` 的终端语义压缩、毫秒级符号直读、把高税 MCP 缩 90%+ 的 Lazy MCP Proxy、5 端零失忆压缩锚点，以及**主动扣除自身开销**的真实净省账本。

---

## 效果预览（Apple iOS 风格视觉）

### 1. 上下文健康度法医体检 & 无感自动压缩

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-cover-zh.png" alt="tokenfat 中文总览图" width="880" />
</p>

### 2. 一键导出 Apple Health 风格「Token 营养成分体检单」（`npx tokenfat --zh --card`）

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/demo-card-zh.png" alt="tokenfat 中文营养成分体检单" width="520" />
</p>

### 3. 四层无感压缩套件：Before vs After

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-bento-zh.png" alt="tokenfat 前后对比图" width="880" />
</p>

---

## 为什么需要 `tokenfat`？（七大核心能力）

1. **默认 0 常驻 MCP，严守零开局税红线（M1）**
   - `--cure --apply` 默认注册 **0 个常驻 MCP**，并自动清理旧版遗留 `tokenfat` MCP，确保工具自身绝不“省小钱花大钱”。
   - 全局防复利纪律压至 `<=60` token；如需显式接入 MCP，可用 `--with-mcp` 启用极简单工具路由（`<=120` token）。
2. **真实 stdio MCP 探测与僵尸配置安全归档（M2）**
   - 静态配置 × 历史日志交叉审计，加 `--probe-mcp` 可对本地 stdio MCP 执行真实 `tools/list` 探测（3 秒超时，24h 缓存），精确计量开局 Schema 税。
   - 支持 `--prune-zombies --apply` / `--prune-mcp --apply` 安全归档 0 调用僵尸 Skill 与 MCP，随时 `--restore-zombies` 100% 无损还原。
3. **真实净省账本 `gain` 与永久冻结基线（M3）**
   - `tokenfat gain --zh` 按你实际主力模型单价核算 **净省收益 = 直接截省 + 保守 4 轮复利 − 自身启动税**，若检测到旧版常驻 MCP 还会主动告警止血。
   - `tokenfat --snapshot [标签]` 将基线永久写入 `~/.tokenfat/baselines.json`，彻底免疫 30 天日志滚动；随时 `gain --compare --zh` 或 `--compare --zh` 查看真实前后对比。
4. **29 个终端语义压缩器 + 私密脱敏落盘回溯（`run` / `recall` / `discover`，M4）**
   - `tokenfat run -- <cmd>` 严格透传退出码，智能折叠测试/构建/Git/包管理/容器日志（含 Swift/`xcodebuild`/`ruff`/`mypy`，100% 保留报错行与正经代码 diff），将脱敏后的完整原文私密落盘至 `~/.tokenfat/spill/`（`0700`/`0600` 权限，24h TTL + 20MB 环形上限）。
   - 随时用 `tokenfat recall latest --grep FAIL -C 2` 或 `--lines 1-80` 精确召回任意片段。
   - v0.7 起，`--cure --apply` 默认开启白名单门控命令压缩（Claude Code 仅改写你 `permissions.allow` 已放行的命令），传 `--no-shell-rewrite` 可完全关闭；运行 `tokenfat discover --zh` 可扫描真实历史中仍未压缩的高频命令输出。
5. **0 依赖词法骨架摘要 & 符号级精准直读（`--digest` / `read`，M5）**
   - 内置零依赖 Tier-0 词法状态机，精准解析 TS/JS/Python/Go/Rust/Java/C/C++ 多行签名、注释与嵌套作用域。
   - `--digest <path>` 毫秒级输出整目录/大文件精确行区间与依赖拓扑图（体积直降 95%–99%）。
   - `tokenfat read` 支持按符号或行区间精准直读（`file#Symbol`、`file#Class.method`、`file --symbol Name`、`file:10-45`、`--with-imports`），输错符号时自动给模糊候选建议。
6. **Lazy MCP Proxy 一键瘦身（`--diet-mcp` / `mcp-proxy`，M6）**
   - 一键把高开局税 stdio MCP（默认 `>=1500 tok/turn`）托管到单个 `tokenfat-proxy`，对模型仅暴露 **`mcp_search` + `mcp_call` 2 个元工具（`<=160 tok/turn`）**，每轮 MCP 开局税直降 **90%–99%**。
   - 上游 MCP 首次调用才懒启动，空闲 120 秒自动回收；迁移前原子备份至 `~/.tokenfat/mcp-diet-backup.json`，随时 `--undiet-mcp` 或 `--uncure` 无损还原。
7. **5 端统一 Anchor v2 与零模型成本 `/handoff`（M7）**
   - 单一真源 `<=35` 行 Anchor v2（统一覆盖 **Claude Code、Antigravity、Codex、Gemini CLI、Cursor** 的 `PreCompact`/`PreCompress`/`SessionStart`），压缩前后自动保留变更文件、决策、约束与验证状态，绝不弄脏 `git status`。
   - `tokenfat handoff --zh` 结合实时 git 分支/diffstat/近期提交与 Anchor v2，毫秒级零 LLM 费用生成 `.tokenfat-handoff.md`，`/clear` 后一秒接续干活。

---

## 支持的 7 大 AI 客户端

| 客户端 | 支持形态 | 核心能力 |
| :--- | :--- | :--- |
| **Claude Code** | 深度法医 + Anchor v2 + 温和 Hook + `/handoff` + Lazy Proxy | 原生 `PreCompact` + `SessionStart(compact)`、阶梯非阻塞提醒、锁文件 `PreToolUse`、明文密钥红灯、`--diet-mcp` |
| **Antigravity** | 深度法医 + **0 Token 守卫** + Anchor v2 + `/handoff` + Lazy Proxy | 扫本地 `antigravity*/brain/*/transcript.jsonl`，`PreInvocation` 0 Token 提醒 + 静默锚点刷新、`PreToolUse` 前缀安全压缩（如 `export PATH=... && npm test` / `PATH=... cd /x && cmd`）、`--diet-mcp`、可选单工具 MCP |
| **Codex（桌面端 & CLI）** | 深度法医 + Anchor v2 + `/handoff` + Lazy Proxy | 兼容 rollout JSONL + `state_*.sqlite` 兜底、`hooks.json`、`AGENTS.md`、`config.toml`（`--diet-mcp` 与可选单工具 MCP） |
| **Gemini CLI** | 深度法医 + Anchor v2 + `/handoff` | 兼容 JSON/JSONL、`PreCompress`/`SessionStart` 锚点、`GEMINI.md`、`.gemini/commands/handoff.toml` |
| **Cursor** | 诚实 Lite + Anchor v2 + `/handoff` | 绝不扒 Cookie；审计规则与 `state.vscdb` 体积、安装 `hooks.json` Anchor v2 与 `.cursor/commands/handoff.md` |
| **Claude 桌面客户端** | Lazy MCP Proxy + 可选单工具 MCP | `claude_desktop_config.json` 一键 `--diet-mcp` / `--undiet-mcp` 及可选 `--with-mcp` |
| **OpenCode** | 深度法医 | 只读 `opencode.db`（Node >=22.5 用 `node:sqlite`，Node 20 自动降级 `sqlite3` CLI） |

---

## 常用命令速查

```bash
# 1. 一键全机离线体检（免安装）
npx tokenfat --zh --days 30

# 2. 整目录/大文件行号骨架 + 符号精准直读
npx tokenfat --digest ./src
npx tokenfat read src/cure/handoff.ts --symbol generateDeterministicHandoff --with-imports
npx tokenfat read src/cli.ts:1-60

# 3. 29 个语义命令压缩 + Shadow Spill 无损召回
npx tokenfat run -- npm test
npx tokenfat recall --list
npx tokenfat recall latest --grep FAIL -C 2

# 4. 实时净省账本、漏压扫描 & 永久基线前后对比
npx tokenfat gain --zh
npx tokenfat gain --compare --zh
npx tokenfat discover --days 30 --limit 20 --min-tokens 300 --zh
npx tokenfat --snapshot pre-refactor

# 5. 一键安装无感压缩套件（默认 0 常驻 MCP + 白名单门控压缩；可加 --no-shell-rewrite 关闭）
npx tokenfat --cure --zh
npx tokenfat --cure --apply --zh
npx tokenfat --cure --apply --no-shell-rewrite --zh

# 6. Lazy MCP Proxy 一键给高税 MCP 瘦身（先预览再应用，随时无损还原）
npx tokenfat --diet-mcp --zh
npx tokenfat --diet-mcp --apply --zh
npx tokenfat --undiet-mcp --zh

# 7. 毫秒级零模型成本交接快照 & 5 端无损锚点
npx tokenfat handoff --zh --redact
npx tokenfat --anchor

# 8. 导出隐私打码 PNG 卡片 / 离线 HTML 报告 / 检查状态 / 100% 无痕卸载
npx tokenfat --zh --redact --card tokenfat-card.png
npx tokenfat --zh --html tokenfat-report.html
npx tokenfat --status --zh
npx tokenfat --uncure --zh
```

---

## v0.7.3 更新要点

- **统一主导模型计价口径**：`--status`、`gain`、`--compare` 与 MCP 审计统一使用解析后的主力模型单价；`--compare` 补充显示计价模型标签与旧版/其他拦截计数。
- **修复多日活跃会话窗口**：`computeNetGainReport` 正确纳入跨窗口边界仍在活跃的会话（按 `startedAt`、`endedAt` 或窗口内轮次判断），并按轮次时间戳过滤主导模型与命令计数。
- **权限匹配规则对齐**：`permission-match.ts` 补齐换行分段、逐段引号闭合校验、带引号 `cd` 路径、行内环境变量前缀（`PATH=... cd`）以及安全 `export` 校验（拒绝命令替换）。
- **识别 `./node_modules/.bin/` 本地可执行文件**：`PreToolUse` 自动瘦身 Hook 现与压缩器路由一致，可识别 `./node_modules/.bin/` 下的 `vitest`/`jest`/`tsc`/`eslint`/`biome` 等本地命令。
- **Spill 与行内脱敏补漏**：`redact.ts` 新增 Stripe live/test、GitHub `gh[pousr]_`、带凭证 DB/Redis/AMQP URI、`STRIPE_SECRET_KEY`、`AWS_SECRET_ACCESS_KEY`、Vercel `vcp_` 及大小写不敏感/无前缀的 `PASSWORD`/`PASS`/`API_KEY`/`TOKEN` 脱敏。
- **修复 `mypy` / `py-lint` 折叠计数**：显式统计 `foldedCount`，避免原样保留的致命语法错误及跳过的溢出 note 污染折叠计数。
- **Anchor v2 / `handoff` 包装块净化**：剔除 `<local-command-stdout/stderr>` 与 `<bash-input/stdout/stderr>` 包装噪音，提取命令时按工具 ID 追踪 Claude 工具名。
- **帮助排版与文档同步**：修正 `discover` / `handoff` 帮助排版（补全 `--min-tokens 300`），同步默认白名单门控终端压缩（`--no-shell-rewrite` 可关闭）及 29 个专用语义压缩器说明（另含 `generic` 兜底），延续 v0.7.2 低启动税与 Antigravity 前缀安全压缩能力。

---

## 隐私与零遥测承诺

- **100% 纯本地运行**：仅读取本地日志、配置与工作区文件。
- **零网络请求 / 零遥测**：不上传任何记录，不抓取任何登录态或 Cookie。
- **零 LLM 费用**：纯确定性本地算法，运行 `< 2s`，不花一分钱 API 费。

## 开源协议

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)

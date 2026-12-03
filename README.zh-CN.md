<div align="center">

# ⚡ tokenfat

**不仅 1 秒揪出 AI 编程账单里的「纯冤枉钱」，还能在你聊天时全自动帮你省钱减脂！**

100% 纯本地、零配置、0 API 费用：集 **法医体检 + Top 5 最胖会话排行 + Apple Health 营养成分表分享图 + 对话中全自动 `PreToolUse` 日志瘦身 + 实时防大象守卫 Hook + `/handoff` 无痛换场 + 内置 MCP Server** 于一体，原生打通 **Claude Code、Antigravity、Codex、Claude 桌面端、Gemini CLI、OpenCode 与 Cursor**。

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/隐私承诺-100%25%20纯本地%20%E2%80%A2%20零联网-10b981?style=flat-square)](#隐私与零遥测承诺)
[![Zero LLM Cost](https://img.shields.io/badge/模型费用-%240%20纯确定性算法-f59e0b?style=flat-square)](#核心痛点为什么需要-tokenfat)

```bash
npx tokenfat --zh                         # 1. 一秒法医体检，揪出烧掉的 40%+ 冤枉钱
npx tokenfat --zh --cure --apply --strict # 2. 一键开启对话中全自动治疗（随时 --uncure 无损卸载）
npx tokenfat --zh --status                # 3. 体检当前环境、已装 Hook/MCP 与累计实省战绩
```

</div>

---

> **`ccusage`** 是信用卡账单（只告诉你花了多少钱）；  
> **`rtk`** / **`context-mode`** 是减肥药；  
> **`tokenfat`** 是 **法医体检医生 + 对话中全自动治疗守卫**：1 秒算出哪 40–60% 是冤枉钱、精确到哪天哪条命令/哪个最胖会话/哪个僵尸 MCP，并直接在你的客户端里装上实时防胖机制。

---

## 效果实拍与对比展示（Apple iOS 风格视觉）

### 1. 上下文健康度法医体检 & 对话中实时主动治疗

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-cover-zh.png" alt="tokenfat 苹果风格总览图" width="880" />
</p>

### 2. 一键导出 Apple Health 风格「Token 营养成分体检单」（`npx tokenfat --zh --card`）

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/demo-card-zh.png" alt="tokenfat 中文苹果风格营养成分体检单" width="520" />
</p>

### 3. 四层全自动守卫实测效果：Before vs After（`npx tokenfat --zh --cure --apply --strict`）

<p align="center">
  <img src="https://raw.githubusercontent.com/yihongchen772-alt/tokenfat/main/docs/ios-bento-zh.png" alt="tokenfat 四层主动治疗 Bento 对比图" width="880" />
</p>

---

## 核心痛点：为什么需要 `tokenfat`？

重度用 AI 写代码的人，90% 的浪费其实**不是提示词写得不好**，而是以下 5 个隐形出血口：

1. **大象会话上下文腐化（>180K）& Top 5 最胖会话榜**：把 AI 聊天框当微信聊几百轮不换新，不仅给出总览，还直接点名最胖的 5 个具体会话并在 HTML 报告里画出上下文飙升曲线。
2. **Cache Miss 暴击 &「最贵一句废话」**：离开 10 分钟回来打一句 `"继续"` / `"continue"`，过期缓存触发全量重建，**单句白烧 \$1.84–\$9.23**。
3. **工具输出「复利核弹」**：跑一次 `npm test --verbose` 或读一次 `package-lock.json` 吐出 3–4 万 Token，后面再聊 20 轮每轮都在重复喂回去（且准确识别 `/compact` 截断点，不误伤正常读源码）。
4. **静态配置 × 30 天真实日志交叉捉鬼**：精准识别 Claude `Skill` / 斜杠命令、含下划线 MCP 与 Antigravity `call_mcp_tool`，只对真正 0 调用的僵尸配置亮黄牌。
5. **赠送安全红灯扫描**：检测 `.claude/settings.local.json` 中是否误存明文 API Key / 数据库密码（同时识别 JSON 与环境变量格式，跳过 `${VAR}` 占位符，输出自动脱敏）。

---

## 不仅诊断，还在你聊天时「自动工作」（`--cure` 主动治疗套件）

执行 `npx tokenfat --zh --cure --apply --strict`，仅为本机**已检测到**的客户端一键装入 **零代理、`<5ms`、绝不破坏 JSONC 注释配置、100% Manifest 可 `--uncure` 彻底还原** 的防线：

1. **对话中全自动 `PreToolUse`「日志瘦身 + 大文件防爆」引擎（Claude Code + Antigravity）**
   * **智能命令瘦身**：AI 跑 `npm test` / `pytest` / `tsc` / `cargo test` / `find` / `git log` 等冗长非流式命令时自动接管（**刻意跳过 `git diff`、`npm install`、管道重定向与 `-f`/`--follow`/`--watch` 流式监听**，并保留前置 `cd <dir> &&` 在外层 shell 中以确保持久工作目录正常）：
     * 输出 ≤80 行：**原样透传**，0 感知；
     * 输出 >80 行：**自动浓缩（保留前 15 行 + 全部 Error/FAIL/`ERR!`/`TSxxxx:` 报错行及下一行上下文 + 后 45 行）**，**精确保留原命令退出码**，同时把 **100% 完整原始日志存到 `/tmp/tokenfat-logs/`**！
     * 如不希望改写任何 Bash 命令（保持现有 `permissions.allow` 白名单 100% 不变），可加 `--no-shell-rewrite` 仅启用大文件防护。
   * **锁文件拦死 & 超大文本限读**：拦死 `package-lock.json` / `*.min.js` 全量读取；未指定行号范围的 `>250KB` 纯文本自动先读前 200 行（**自动跳过图片/PDF/SVG/表格等二进制媒体文件**，且始终尊重显式行号范围）。
   * **战绩实时入账**：每次自动拦截都会累计省下的 Token 到 `~/.tokenfat/savings.jsonl`，在下次体检和 `--status` 中直接亮出实测省下的费用！
2. **实时防大象 & 防手滑 Cache Miss 守卫（`<5ms`）**
   * **Antigravity (`PreInvocation`)**：仅在每轮用户输入首次调用（`invocationNum === 1`）触发，通过原生 `user_markdown` 弹窗提醒（**0 额外模型 Token**，单轮工具循环绝不刷屏、绝不中途腰斩任务），并自动匹配中/英文提示！
   * **Claude Code (`UserPromptSubmit`)**：超 150K / 220K 自动提醒换场（大输出拖尾时自动扩大扫描至 2MB）。
   * **`--strict` 防手滑模式**：离开超 5 分钟缓存过期且上下文 >150K 时，随手发一句 `"继续"` / `"ok"` 会在**扣费前直接拦下**（句首加 `!` 可随时强制放行）。
3. **一键「无痛换场」`/handoff`（按本机客户端按需安装）**
   * 敲 `/handoff` → 3 秒把进度浓缩成 35 行 `.tokenfat-handoff.md` → `/clear` 开新窗口直接从 **220K 降回 2K 继续干活，完全不丢记忆**。
4. **内置零依赖 MCP Server（`--mcp`）& 完整可逆卸载**
   * 自动接入已安装的 **Antigravity、Claude 桌面端、Codex**（遵循 JSON-RPC 2.0 规范，支持 NDJSON 与大小写不敏感 `Content-Length`，支持稳定 Node 路径解析防止 `brew upgrade node` 失效）；且所有工作区改动均登记在 `~/.tokenfat/install-manifest.json`，`--uncure` 连同工作区一并还原。

随时检查状态或 100% 彻底还原：
```bash
npx tokenfat --zh --status
npx tokenfat --zh --uncure
```

---

## 常见问题：自动拦截/瘦身，会不会把我的任务效果搞砸？

**不会！实战中不仅不会搞砸，反而能让 AI 回答更准、更快、更不容易犯糊涂：**

1. **短输出零干预，长日志保住全部报错 + 全量兜底**：≤80 行的命令 100% 原样返回；超过 80 行时保留头部 + **所有包含 Error/FAIL/`ERR!`/`TSxxxx:` 的报错行与上下文** + 尾部结论，**原退出码一丝不变**，并且把完整原始日志存在 `/tmp/tokenfat-logs/` 且在末尾附上路径。
2. **绝不乱切 `git diff`、流式日志与正常源码/图片**：`git diff`、`npm install`、`-f`/`--follow`/`--watch` 绝不截断；正常源码（`<250KB`）、媒体/二进制文件（`.png`/`.pdf`/`.svg`/`.xlsx` 等）及显式带行号范围的读取完全不碰。
3. **不拦正常干活的提示词**：`--strict` 只在 **「用户新发消息首轮 + 上下文 >150K + 离开超 5 分钟缓存已过期 + 简短话 ≤28 字」** 全部满足时才挡一下提醒你；句首加 `!` 立马放行。
4. **绝不误封 `package.json` 或清空带注释配置**：工作区 `permissions.deny` 只拦截明确锁文件、构建产物与 `.log`；如现有 `settings.json`/`hooks.json` 含注释，会安全跳过并提醒而绝不覆写。

---

## 支持的 7 大 AI 客户端

| 客户端 | 支持形态 | 核心能力 |
| :--- | :--- | :--- |
| **Claude Code** | 深度法医 + 双向 Hook + Skill + `/handoff` | `UserPromptSubmit` 防大象 + `PreToolUse` 自动日志瘦身、`permissions.deny`、明文密钥红灯 |
| **Antigravity** | 深度法医 + **0 Token 守卫** + `PreToolUse` + MCP + Skill | 扫本地 `antigravity*/brain/*/transcript.jsonl`，原生 `user_markdown` 0 Token 弹窗提醒 + 自动命令瘦身 + MCP |
| **Codex（桌面端 & CLI）** | 深度法医 + MCP + Skill + `/handoff` | 兼容 rollout JSONL（心跳去重）+ `~/.codex/state_*.sqlite` 摘要兜底，自动写 `AGENTS.md` 与 `config.toml` MCP |
| **Claude 桌面客户端** | 原生对话框 MCP | 自动注册 `claude_desktop_config.json`，直接在 Claude 聊天框里体检、出卡片、开处方 |
| **Gemini CLI** | 深度法医 + Skill + `/handoff` | 兼容旧版 JSON 与新版 JSONL、拆分 `thoughts`/`cached`、安装 `.toml` 版 `/handoff` |
| **OpenCode** | 深度法医 | 只读 `opencode.db`（Node >=22.5 用 `node:sqlite`，Node 20 自动降级 `sqlite3` CLI），防 `cache.read` 重复计费 |
| **Cursor** | 诚实 Lite 模式 | 绝不扒 Cookie、绝不伪造僵尸 MCP！审计静态规则膨胀 + 诊断动辄数 GB 的 `state.vscdb` 磁盘肥胖症 |

---

## 快速开始

```bash
# 1. 一键全机法医体检（免安装，中文）
npx tokenfat --zh

# 2. 1 秒跑内置多端演示数据
npx tokenfat --demo --zh

# 3. 导出高清「Token 营养成分体检单」PNG（隐私打码防泄密）
npx tokenfat --zh --redact --card tokenfat-card.png

# 4. 导出 100% 离线单文件交互式 HTML 报告（含最胖会话上下文曲线）
npx tokenfat --zh --html tokenfat-report.html

# 5. 一键安装全套主动治疗（仅安装至本机已检测客户端）
npx tokenfat --zh --cure --apply --strict

# 6. 检查本机安装健康度、SQLite 引擎与实测省钱战绩
npx tokenfat --zh --status

# 7. 随时 100% 无损卸载全部全局与工作区改动
npx tokenfat --zh --uncure
```

---

## 隐私与零遥测承诺

- **100% 纯本地运行**：仅读取本地日志与配置文件。
- **零网络请求 / 零遥测**：不上传任何记录，不窃取任何编辑器登录态或 Cookie。
- **零 LLM 费用**：纯确定性本地算法，1 秒出报告，一分钱 API 都不花。

## 开源协议

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)

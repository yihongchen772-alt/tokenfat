<div align="center">

# ⚡ tokenfat

**面向 AI 编程工具的无感上下文压缩套件与本地 Token 浪费法医体检。**

100% 纯本地、零联网、0 API 费用：集 **长对话「零失忆自动压缩」闭环（`PreCompact` + `SessionStart`）**、**整文件夹/大文件行号骨架摘要（`--digest` / MCP `tokenfat_digest`）**、**开机固定税体检**、**真实前后账单对比（`--compare`）** 与 **Apple Health 营养成分表卡片** 于一体，支持 **Claude Code、Antigravity、Codex、Claude 桌面端、Gemini CLI、OpenCode 与 Cursor**。

**永不拦截你发消息。绝不截断你要读的正经大文件或整个文件夹。**

[English](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.md) · [简体中文](https://github.com/yihongchen772-alt/tokenfat/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)
[![100% Local](https://img.shields.io/badge/隐私承诺-100%25%20纯本地%20%E2%80%A2%20零联网-10b981?style=flat-square)](#隐私与零遥测承诺)
[![Zero LLM Cost](https://img.shields.io/badge/模型费用-%240%20纯确定性算法-f59e0b?style=flat-square)](#为什么需要-tokenfat)

```bash
npx tokenfat --zh                 # 1. 两秒离线体检 7 端本地日志，揪出真实浪费
npx tokenfat --zh --cure --apply  # 2. 安装零失忆自动压缩锚点 + 整目录摘要 MCP + 锁文件防护
npx tokenfat --digest ./src       # 3. 毫秒级生成整文件夹/大文件带行号骨架地图（体积缩 10 倍）
npx tokenfat --zh --compare       # 4. 用你自己的真实日志看装前 vs 装后对比
```

</div>

---

> **`ccusage`** 只告诉你账单总额；  
> **`rtk`** 激进改写终端命令，容易把报错截丢引发“压缩陷阱”或击穿权限白名单；  
> **`tokenfat`** 专注解决长对话里真正烧钱的四个漏洞——**永不拦人发消息、绝不乱切正经文件**：压缩前后自动锚点防失忆、整文件夹/大文件 10 倍瘦身骨架地图、0 风险开机税减脂、以及拿你真实日志算出来的前后对比证据。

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

## 为什么需要 `tokenfat`？

大多数省 token 方案实际用起来不好用，通常踩了三个坑：纯 Prompt 规则聊长了模型自己忘；激进代理乱砍命令输出导致报错丢了反而多跑几轮；或者搞硬拦截打断你正常发消息。

`tokenfat`（`v0.6.0`）只保留**有确定依据、不打断干活、实打实省钱**的四件事：

1. **长对话「零失忆自动压缩」闭环（`PreCompact` + `SessionStart(compact)`）**
   - 长对话拖到 200K–500K 的核心原因，不是大家不想 `/compact`，而是怕压完后 AI 失忆、又把十几个文件重新读一遍。
   - 在手动 `/compact` 或自动压缩触发前，`tokenfat` 毫秒级从当前日志确定性抽出 `<=35` 行硬事实（实际改过的文件、最近失败命令与报错、你明确说过的约束、当前 git 状态），存入 `~/.tokenfat/anchors/`（绝不弄脏项目 `git status`）；压缩完成后由 `SessionStart(compact)` **自动注回新上下文**。
   - Antigravity / Codex / Gemini CLI 同样支持随时通过 `npx tokenfat --anchor` 或 MCP 工具 `tokenfat_anchor` 一键取用。
2. **整文件夹 / 大文件行号骨架摘要（`--digest` + MCP `tokenfat_digest`）**
   - 当你的真实需求就是让 AI 看整个文件夹或大文件时，`tokenfat` **绝不拦截、绝不强行截成 200 行**。
   - 而是提供 `tokenfat_digest`：毫秒级扫描整目录或大文件（自动跳过 `.git`、`node_modules`、锁文件与二进制），生成**带精确行号的全量符号/标题/结构地图**（比全文小 5–15 倍），让 AI 先看全貌，再精准按行深读或派子代理细看，既满足大文件需求又不撑爆主对话。
3. **极克制的防膨胀护栏（绝不拦你发消息、绝不击穿白名单）**
   - **彻底移除发消息硬拦截**：`v0.6.0` 永久取消 `--strict` 拒发消息机制；长对话提醒改为 **60K 阶梯去重**（180K / 240K / 300K 各轻提醒一次，并静默刷新锚点），绝不每轮刷屏。
   - **仅挡锁文件的温和读保护**：`PreToolUse` 只挡未指定行号的 `package-lock.json` / `*.min.js` / `*.map` 全量误读，所有正经源码、文档、大 JSON 和整目录 100% 原样放行。
   - **默认不改写 Bash 命令**：完全保留你原有的 `permissions.allow` 权限白名单；如需开启实时日志压缩，可显式加 `--shell-diet`（带 **报错行号索引** `Errors at raw lines: L42, L189`，完整日志落盘 `/tmp/tokenfat-logs/`，杜绝压缩陷阱）。
4. **开机固定税减脂 & 真实前后对比（`--compare`）**
   - 交叉比对静态配置与 30 天真实日志（精准识别 Claude `Skill`、下划线 MCP 与 Antigravity `call_mcp_tool`），找出每轮对话白交开机税的 0 调用僵尸配置，支持 `--prune-zombies` 安全归档（随时 `--restore-zombies` 还原）。
   - 安装时在 `~/.tokenfat/install-manifest.json` 记下基线时间，`npx tokenfat --zh --compare` 用你自己的真实日志对比安装前后的单轮平均上下文、大象会话占比和单会话成本——样本不足时如实提示，绝不编数据。

---

## 支持的 7 大 AI 客户端

| 客户端 | 支持形态 | 核心能力 |
| :--- | :--- | :--- |
| **Claude Code** | 深度法医 + 无损压缩锚点 + 温和 Hook + Skill + `/handoff` | 原生 `PreCompact` + `SessionStart(compact)` 双向锚点、阶梯非阻塞提醒、锁文件 `PreToolUse`、明文密钥红灯 |
| **Antigravity** | 深度法医 + **0 Token 守卫** + `PreToolUse` + MCP + Skill | 扫本地 `antigravity*/brain/*/transcript.jsonl`，`invocationNum === 1` 阶梯提醒 + 静默锚点刷新 + MCP（含 `tokenfat_digest` / `tokenfat_anchor`） |
| **Codex（桌面端 & CLI）** | 深度法医 + MCP + Skill + `/handoff` | 兼容 rollout JSONL（心跳去重）+ `~/.codex/state_*.sqlite` 兜底，自动接入 `config.toml` MCP |
| **Claude 桌面客户端** | 原生对话框 MCP | 自动注册 `claude_desktop_config.json`，对话里直接调 `tokenfat_digest` / `tokenfat_anchor` / `tokenfat_audit` |
| **Gemini CLI** | 深度法医 + Skill + `/handoff` | 兼容 JSON/JSONL、拆分 `thoughts`/`cached`、安装 `.toml` 版 `/handoff` |
| **OpenCode** | 深度法医 | 只读 `opencode.db`（Node >=22.5 用 `node:sqlite`，Node 20 自动降级 `sqlite3` CLI） |
| **Cursor** | 诚实 Lite 模式 | 绝不扒 Cookie、绝不伪造僵尸 MCP；审计规则体积与 `state.vscdb` 磁盘膨胀 |

---

## 快速开始

```bash
# 1. 一键全机离线体检（免安装）
npx tokenfat --zh

# 2. 整文件夹 / 大文件行号骨架摘要（体积省 80%+，不漏文件）
npx tokenfat --digest ./src
npx tokenfat --digest ./large-doc.md --max-tokens 3000

# 3. 一键安装无感自动压缩套件（仅作用于本机已检测客户端，永不拦人）
npx tokenfat --zh --cure --apply

# 4. 随时提取 <=35 行确定性无损会话锚点
npx tokenfat --anchor

# 5. 查看真实安装前后对比报告
npx tokenfat --zh --compare

# 6. 导出隐私打码 PNG 卡片或离线交互式 HTML 报告
npx tokenfat --zh --redact --card tokenfat-card.png
npx tokenfat --zh --html tokenfat-report.html

# 7. 检查安装状态或随时 100% 无痕卸载还原
npx tokenfat --zh --status
npx tokenfat --zh --uncure
```

---

## 隐私与零遥测承诺

- **100% 纯本地运行**：仅读取本地日志、配置与工作区文件。
- **零网络请求 / 零遥测**：不上传任何记录，不抓取任何登录态或 Cookie。
- **零 LLM 费用**：纯确定性本地算法，运行 `< 2s`，不花一分钱 API 费。

## 开源协议

[MIT](https://github.com/yihongchen772-alt/tokenfat/blob/main/LICENSE)

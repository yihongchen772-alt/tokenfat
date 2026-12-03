<div align="center">

# ⚡ tokenfat

**不仅 1 秒揪出 AI 编程账单里的「纯冤枉钱」，还能在你聊天时全自动帮你省钱减脂！**

100% 纯本地、零配置、0 API 费用：集 **法医体检 + 毒舌营养成分表分享图 + 对话中全自动 `PreToolUse` 日志瘦身 + 实时防大象守卫 Hook + `/handoff` 无痛换场 + 内置 MCP Server** 于一体，原生打通 **Claude Code、Antigravity、Codex、Claude 桌面端、Gemini CLI、OpenCode 与 Cursor**。

[English](./README.md) · [简体中文](./README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/tokenfat?style=flat-square&color=cb3837)](https://www.npmjs.com/package/tokenfat)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![100% Local](https://img.shields.io/badge/隐私承诺-100%25%20纯本地%20%E2%80%A2%20零联网-10b981?style=flat-square)](#隐私与零遥测承诺)
[![Zero LLM Cost](https://img.shields.io/badge/模型费用-%240%20纯确定性算法-f59e0b?style=flat-square)](#核心痛点为什么需要-tokenfat)

```bash
npx tokenfat --zh                         # 1. 一秒法医体检，揪出烧掉的 40%+ 冤枉钱
npx tokenfat --zh --cure --apply --strict # 2. 一键开启对话中全自动治疗（随时 --uncure 无损卸载）
```

</div>

---

> **`ccusage`** 是信用卡账单（只告诉你花了多少钱）；  
> **`rtk`** / **`context-mode`** 是减肥药；  
> **`tokenfat`** 是 **法医体检医生 + 对话中全自动治疗守卫**：1 秒算出哪 48% 是冤枉钱、精确到哪天哪条命令/哪个僵尸 MCP，并直接在你的客户端里装上实时防胖机制。

---

## 效果实拍与对比展示（Apple iOS 风格视觉）

### 1. 上下文健康度法医体检 & 对话中实时主动治疗

<p align="center">
  <img src="./docs/ios-cover-zh.png" alt="tokenfat 苹果风格总览图" width="880" />
</p>

### 2. 一键导出 Apple Health 风格「Token 营养成分体检单」（`npx tokenfat --zh --card`）

<p align="center">
  <img src="./docs/demo-card-zh.png" alt="tokenfat 中文苹果风格营养成分体检单" width="520" />
</p>

### 3. 四层全自动守卫实测效果：Before vs After（`npx tokenfat --zh --cure --apply --strict`）

<p align="center">
  <img src="./docs/ios-bento-zh.png" alt="tokenfat 四层主动治疗 Bento 对比图" width="880" />
</p>

---

## 核心痛点：为什么需要 `tokenfat`？

重度用 AI 写代码的人，90% 的浪费其实**不是提示词写得不好**，而是以下 5 个隐形出血口：

1. **大象会话上下文腐化（>180K）**：把 AI 聊天框当微信一直聊几百轮不换新，每发一句“好的”都要把几十万 Token 重读一遍，既烧钱又让模型变蠢。
2. **Cache Miss 暴击 &「最贵一句废话」**：离开 10 分钟回来打一句 `"继续"` / `"continue"`，过期缓存触发全量重建，**单句白烧 \$1.84–\$9.23**。
3. **工具输出「复利核弹」**：跑一次 `npm test --verbose` 或读一次 `package-lock.json` 吐出 4 万 Token，后面再聊 20 轮，每轮都在重复喂回去，悄悄烧掉 **80 万+ 复利 Token**。
4. **静态配置 × 30 天真实日志交叉捉鬼**：装了 11 个 MCP 当手办供着，过去 30 天 **0 次调用**，却每次开会话都在交开局税。
5. **赠送安全红灯扫描**：顺手检测 `.claude/settings.local.json` 中是否误存明文 API Key / Token（输出自动脱敏）。

---

## 不仅诊断，还在你聊天时「自动工作」（`--cure` 主动治疗套件）

执行 `npx tokenfat --zh --cure --apply --strict`，一键装入 **零代理、`<5ms`、100% 可 `--uncure` 无损卸载** 的 4 层自动防线：

1. **对话中全自动 `PreToolUse`「日志瘦身 + 大文件防爆」引擎（Claude Code + Antigravity）**
   * **智能命令瘦身**：AI 跑 `npm test` / `pytest` / `git diff` / `tsc` / `find` 等冗长命令时自动接管：
     * 输出 ≤80 行：**原样透传**，0 感知；
     * 输出 >80 行：**自动浓缩（保留前 15 行 + 中间全部报错/FAIL 关键行 + 后 45 行）**，**精确保留原命令退出码**，同时把 **100% 完整未截断日志存到 `/tmp/tokenfat-logs/`** 随时可查！
   * **锁文件拦死 & 超大文件限读**：拦死 `package-lock.json` / `*.min.js` 全量读取；未指定行号范围的 `>250KB` 巨型文件自动先只读前 200 行。
   * **战绩实时入账**：每次自动拦截都会累计省下的 Token 到 `~/.tokenfat/savings.jsonl`，下次体检直接亮出 **「自动守卫已为你省下 XX 万 Token」**！
2. **实时防大象 & 防手滑 Cache Miss 守卫（`<5ms`）**
   * **Antigravity (`PreInvocation`)**：上下文超 **150K / 220K** 时，通过原生 `user_markdown` 直接在对话框弹窗提醒，**连模型都不多消耗 1 个 Token**！
   * **Claude Code (`UserPromptSubmit`)**：超 150K / 220K 自动提醒换场。
   * **`--strict` 防手滑模式**：离开超 5 分钟缓存过期且上下文 >150K 时，随手发一句 `"继续"` / `"ok"` 会在**扣费前直接拦下**（句首加 `!` 可随时强制放行）。
3. **一键「无痛换场」`/handoff`（Claude Code + Antigravity + Codex + Gemini CLI 全覆盖）**
   * 看到提醒只需敲 `/handoff`（或说“做个 handoff”）→ 3 秒把进度浓缩成 35 行 `.tokenfat-handoff.md` → `/clear` 开新窗口直接从 **220K 降回 2K 继续干活，完全不丢记忆**。
4. **内置零依赖 MCP Server（`--mcp`）& 全局防胖纪律**
   * 自动接入 **Antigravity、Claude 桌面端、Codex**，不用切终端，直接在聊天框说一句 **“用 tokenfat 体检一下”** 就能出报告和卡片！

随时想 100% 无损恢复原样：
```bash
npx tokenfat --uncure --zh
```

---

## 常见问题：自动拦截/瘦身，会不会把我的任务效果搞砸？

**不会！实战中不仅不会搞砸，反而能让 AI 回答更准、更快、更不容易犯糊涂：**

1. **短输出零干预，长日志保住全部报错 + 全量兜底**：≤80 行的命令 100% 原样返回；超过 80 行时保留头部 + **所有包含 Error/FAIL/Exception 的报错行** + 尾部结论，**原退出码一丝不变**，并且把完整原始日志存在 `/tmp/tokenfat-logs/` 且在末尾附上路径——如果 AI 真需要看中间某几行细节，随时可以直接去读，零信息丢失。
2. **绝不乱切正常代码文件**：正常源码文件（`<250KB`）完全不碰；只拦截锁文件（`package-lock.json` 等本来就不该全读的噪音），对 >250KB 巨型文件也只是默认先看前 200 行，AI 随时可按需指定行号继续往下读。
3. **不拦正常干活的提示词**：`--strict` 只在 **「上下文 >150K + 离开超 5 分钟缓存已过期 + 只打了一句 ≤28 字的简短话」** 这 3 个条件同时满足时才挡一下提醒你；句首加 `!` 立马放行，真要干正事写长指令时完全不会打扰你。
4. **减少“上下文腐化”，模型反而变聪明**：把几万字垃圾日志挡在外面，能大幅缓解长上下文“记混/遗忘中间指令”的问题，AI 写代码成功率更高。

---

## 支持的 7 大 AI 客户端

| 客户端 | 支持形态 | 核心能力 |
| :--- | :--- | :--- |
| **Claude Code** | 深度法医 + 双向 Hook + Skill + `/handoff` | `UserPromptSubmit` 防大象 + `PreToolUse` 自动日志瘦身、`permissions.deny`、明文密钥红灯 |
| **Antigravity** | 深度法医 + **0 Token 守卫** + `PreToolUse` + MCP + Skill | 扫本地 `transcript.jsonl`，原生 `user_markdown` 0 Token 弹窗提醒 + 自动命令瘦身 + MCP |
| **Codex（桌面端 & CLI）** | 深度法医 + MCP + Skill + `/handoff` | 兼容 rollout JSONL + `~/.codex/state_5.sqlite` 桌面库，自动写 `AGENTS.md` 与 `config.toml` MCP |
| **Claude 桌面客户端** | 原生对话框 MCP | 自动注册 `claude_desktop_config.json`，直接在 Claude 聊天框里体检、出卡片、开处方 |
| **Gemini CLI** | 深度法医 + Skill + `/handoff` | 兼容旧版 JSON 与新版 JSONL、拆分 `thoughts`/`cached`、安装 `.toml` 版 `/handoff` |
| **OpenCode** | 深度法医 | 只读 `opencode.db`（`node:sqlite`），自动扣除 `tokens.input` 里已含的 `cache.read` |
| **Cursor** | 诚实 Lite 模式 | 绝不扒 Cookie！审计静态规则膨胀 + 诊断动辄数 GB 的 `state.vscdb` 磁盘肥胖症 |

---

## 快速开始

```bash
# 1. 一键全机法医体检（免安装，中文）
npx tokenfat --zh

# 2. 1 秒跑内置多端演示数据
npx tokenfat --demo --zh

# 3. 导出高清毒舌「Token 营养成分体检单」PNG（隐私打码防泄密）
npx tokenfat --zh --redact --card tokenfat-card.png

# 4. 导出 100% 离线单文件交互式 HTML 报告
npx tokenfat --zh --html tokenfat-report.html

# 5. 一键安装全套主动治疗（实时防大象 + 自动日志瘦身 + /handoff + 三端 MCP）
npx tokenfat --zh --cure --apply --strict

# 6. 随时 100% 无损卸载全部改动
npx tokenfat --zh --uncure
```

---

## 隐私与零遥测承诺

- **100% 纯本地运行**：仅读取本地日志与配置文件。
- **零网络请求 / 零遥测**：不上传任何记录，不窃取任何编辑器登录态或 Cookie。
- **零 LLM 费用**：纯确定性本地算法，1 秒出报告，一分钱 API 都不花。

## 开源协议

[MIT](./LICENSE)

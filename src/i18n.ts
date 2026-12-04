import type { AgentId, FatGrade, Lang, RoastPersona } from './types.js';

export const AGENT_LABELS: Record<AgentId, { en: string; zh: string }> = {
  claude: { en: 'Claude Code', zh: 'Claude Code' },
  antigravity: { en: 'Antigravity', zh: 'Antigravity' },
  gemini: { en: 'Gemini CLI', zh: 'Gemini CLI' },
  codex: { en: 'Codex', zh: 'Codex' },
  opencode: { en: 'OpenCode', zh: 'OpenCode' },
  cursor: { en: 'Cursor (Lite)', zh: 'Cursor（Lite）' },
};

export function gradeLabel(grade: FatGrade, lang: Lang): string {
  const map: Record<FatGrade, { en: string; zh: string }> = {
    A: { en: 'LEAN ATHLETE', zh: '极致精干' },
    B: { en: 'HEALTHY CONTEXT', zh: '健康体脂' },
    C: { en: 'CHUBBY PROMPTS', zh: '轻度发福' },
    D: { en: 'OBESE CONTEXT', zh: '上下文超重' },
    F: { en: 'MORBIDLY BLOATED', zh: '重度烧钱肥胖' },
  };
  return map[grade][lang];
}

export function gradeFromFatPct(fatPct: number): FatGrade {
  if (fatPct < 12) return 'A';
  if (fatPct < 24) return 'B';
  if (fatPct < 36) return 'C';
  if (fatPct < 50) return 'D';
  return 'F';
}

export const PERSONAS: Record<RoastPersona['id'], RoastPersona> = {
  'lean-machine': {
    id: 'lean-machine',
    badge: 'LEAN',
    titleEn: 'Lean Prompt Athlete',
    titleZh: '省钱极客大师',
    roastEn: 'Clean caches, tight diffs, disciplined /clear. Your API provider is crying.',
    roastZh: '缓存极稳、上下文克制，你的模型厂商看了想哭。',
  },
  'cache-killer': {
    id: 'cache-killer',
    badge: 'CACHE',
    titleEn: 'Serial Cache Killer',
    titleZh: '缓存终结者',
    roastEn: 'You walk away for 7 minutes, come back, type "continue", and burn a latte.',
    roastZh: '离开 7 分钟回来打一句“继续”，顺手把一杯瑞幸烧给了缓存重建。',
  },
  'log-hoarder': {
    id: 'log-hoarder',
    badge: 'LOGS',
    titleEn: 'Terminal Log Hoarder',
    titleZh: '日志复利收藏家',
    roastEn: 'Dumping 40K-token test logs and carrying them for 20 turns like emotional baggage.',
    roastZh: '把 4 万字报错日志揣在上下文里复利带走 20 轮，堪称赛博仓鼠。',
  },
  'zombie-collector': {
    id: 'zombie-collector',
    badge: 'ZOMBIE',
    titleEn: 'Zombie MCP Collector',
    titleZh: '僵尸插件收藏家',
    roastEn: 'You installed 10+ MCP servers & skills like Pokémon, then called zero of them.',
    roastZh: '装了一排 MCP 和 Skill 当手办供着，30 天 0 次调用却每轮交开局税。',
  },
  'loop-victim': {
    id: 'loop-victim',
    badge: 'LOOP',
    titleEn: 'Infinite Retry Victim',
    titleZh: '死循环冤大头',
    roastEn: 'Watching the agent re-read the same file and retry the same failing build 5 times.',
    roastZh: '眼睁睁看着 Agent 反复读同一个文件、撞同一堵报错墙 5 次。',
  },
  'elephant-rider': {
    id: 'elephant-rider',
    badge: 'ROT',
    titleEn: 'Context Rot Rider',
    titleZh: '大象会话驯兽师',
    roastEn: 'Refusing to press /clear past 200K tokens while every message costs a small meal.',
    roastZh: '会话飙破 20 万 Token 死活不 /clear，后面每说一句“好的”都在滴血。',
  },
};

export function t(lang: Lang, en: string, zh: string): string {
  return lang === 'zh' ? zh : en;
}

export function gainKindLabel(kind: string, lang: Lang): string {
  const map: Record<string, { en: string; zh: string }> = {
    'noise-file-block': { en: 'Lockfile / Bundle Shield', zh: '锁文件/压缩产物拦截' },
    'lockfile-guard': { en: 'Lockfile / Bundle Shield', zh: '锁文件/压缩产物拦截' },
    'huge-file-cap': { en: 'Large-File Read Cap', zh: '超大文件读取截断' },
    'shell-trim': { en: 'Shell Log Diet', zh: '终端冗长日志瘦身' },
    'command-compress': { en: 'Command Output Compression', zh: '命令输出语义压缩' },
    'read-compress': { en: 'Read / File Compression', zh: '文件读取结构压缩' },
    'mcp-compress': { en: 'MCP Response Compression', zh: 'MCP 响应瘦身' },
    'compact-anchor': { en: 'Lossless Anchor Saved', zh: '无损压缩锚点写入' },
    'compact-anchor-restore': { en: 'Lossless Anchor Restored', zh: '无损压缩锚点自动注回' },
    digest: { en: 'Smart Digest Map', zh: '骨架摘要地图' },
  };
  const hit = map[kind];
  return hit ? hit[lang] : kind;
}

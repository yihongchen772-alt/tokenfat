export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 10) return `$${amount.toFixed(2)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return `${Math.round(n)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatPct(n: number): string {
  if (!Number.isFinite(n)) return '0%';
  return `${Math.round(n * 10) / 10}%`;
}

export function formatDateShort(ts: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

export function truncate(str: string, maxLen: number): string {
  const single = str.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, Math.max(1, maxLen - 1)) + '…';
}

export function redactText(text: string): string {
  return text
    .replace(/(sk-[a-zA-Z0-9_-]{8,})/g, 'sk-***REDACTED***')
    .replace(/(AIza[0-9A-Za-z\-_]{16,})/g, 'AIza***REDACTED***')
    .replace(/(ghp_[a-zA-Z0-9]{16,}|github_pat_[a-zA-Z0-9_]{16,})/g, 'ghp_***REDACTED***')
    .replace(/(xox[baprs]-[a-zA-Z0-9-]{10,})/g, 'xox*-***REDACTED***')
    .replace(/(Bearer\s+[a-zA-Z0-9._-]{16,})/gi, 'Bearer ***REDACTED***')
    .replace(/((?:API_KEY|SECRET|TOKEN|PASSWORD)\s*[=:]\s*['"]?)[^\s'"]{8,}/gi, '$1***REDACTED***');
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function escapeHtml(str: string): string {
  return escapeXml(str);
}

// Lightweight ANSI styling (zero dependencies, respects NO_COLOR)
const useColor = process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';

function wrap(code: string, text: string): string {
  if (!useColor) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

export const c = {
  bold: (s: string) => wrap('1', s),
  dim: (s: string) => wrap('2', s),
  italic: (s: string) => wrap('3', s),
  red: (s: string) => wrap('31', s),
  green: (s: string) => wrap('32', s),
  yellow: (s: string) => wrap('33', s),
  blue: (s: string) => wrap('34', s),
  magenta: (s: string) => wrap('35', s),
  cyan: (s: string) => wrap('36', s),
  white: (s: string) => wrap('37', s),
  brightRed: (s: string) => wrap('91', s),
  brightGreen: (s: string) => wrap('92', s),
  brightYellow: (s: string) => wrap('93', s),
  brightCyan: (s: string) => wrap('96', s),
  bgRed: (s: string) => wrap('41;97;1', s),
  bgYellow: (s: string) => wrap('43;30;1', s),
  bgGreen: (s: string) => wrap('42;30;1', s),
};

export function bar(ratio: number, width = 18): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

export function displayWidth(str: string): number {
  let w = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

export function padDisplayEnd(str: string, targetCols: number): string {
  const diff = targetCols - displayWidth(str);
  return diff > 0 ? str + ' '.repeat(diff) : str;
}


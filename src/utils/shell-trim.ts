/**
 * Output the agent (or user) already trimmed by hand: `| tail -n 60`, `| head`, `| grep`, `> /dev/null`...
 * Shared by `discover` (skips them) and `gain` (counts them, never as tokenfat savings).
 */
export function isSelfTrimmedCommand(cmd: string): boolean {
  return /\|\s*(?:tail|head|grep|rg|wc|cut|sort|uniq|jq|sed|awk)\b|>\s*\/dev\/null/.test(cmd);
}

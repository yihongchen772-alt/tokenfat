import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDemoDataset,
  exportNutritionCard,
  renderFixPlan,
  renderHtmlReport,
  renderNutritionCardSvg,
  renderTerminalReport,
  runForensicAudit,
} from '../src/index.js';

describe('Renderers & Viral Export Pipelines', () => {
  const demo = buildDemoDataset();
  const report = runForensicAudit(
    demo.sessions,
    demo.staticAudit,
    {
      agents: ['claude', 'gemini', 'codex', 'opencode', 'cursor'],
      days: 30,
      cwd: '/tmp',
      homeDir: '/tmp',
      demo: true,
      lang: 'en',
      redactPrompts: false,
    },
    ['claude', 'gemini', 'codex', 'opencode', 'cursor'],
    10
  );

  it('renders English and Chinese terminal reports & fix plans', () => {
    const en = renderTerminalReport(report, 'en');
    const zh = renderTerminalReport(report, 'zh');
    expect(en).toContain('tokenfat');
    expect(en).toContain('Gemini CLI');
    expect(zh).toContain('含脂率');
    expect(zh).toContain('最贵一句废话');

    const fix = renderFixPlan(report, 'zh');
    expect(fix).toContain('permissions.deny');
    expect(fix).toContain('--cure');
  });

  it('renders crisp SVG and PNG Token Nutrition Facts card', async () => {
    const svgEn = renderNutritionCardSvg(report, 'en');
    const svgZh = renderNutritionCardSvg(report, 'zh');
    expect(svgEn).toContain('Token Nutrition Facts');
    expect(svgZh).toContain('Token 营养成分体检单');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenfat-test-'));
    const pngPath = path.join(tmpDir, 'card.png');
    const res = await exportNutritionCard(report, 'en', pngPath);
    expect(fs.existsSync(res.path)).toBe(true);
    const stat = fs.statSync(res.path);
    expect(stat.size).toBeGreaterThan(10_000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders offline self-contained HTML report with zero external CDN links', () => {
    const html = renderHtmlReport(report, 'en');
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).not.toContain('https://cdn.');
    expect(html).toContain('tokenfat');
  });
});

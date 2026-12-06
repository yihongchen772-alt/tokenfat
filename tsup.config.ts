import fs from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig((options) => {
  if (!options.watch) {
    fs.rmSync('dist', { recursive: true, force: true });
  }
  return [
    {
      entry: {
        cli: 'src/cli.ts',
        index: 'src/index.ts',
      },
      format: ['esm'],
      target: 'node20',
      dts: {
        entry: {
          index: 'src/index.ts',
        },
      },
      clean: false,
      sourcemap: false,
      splitting: true,
      external: ['@resvg/resvg-js', 'node:sqlite'],
      banner: {
        js: '',
      },
    },
    {
      entry: {
        'trim-exec': 'src/diet/trim-exec-entry.ts',
        'compact-anchor': 'src/cure/compact-anchor-entry.ts',
      },
      format: ['esm'],
      outExtension: () => ({ js: '.mjs' }),
      target: 'node20',
      dts: false,
      clean: false,
      sourcemap: false,
      splitting: false,
      external: ['node:sqlite'],
      banner: {
        js: '',
      },
    },
  ];
});

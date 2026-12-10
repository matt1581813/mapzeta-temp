import babelParser from '@babel/eslint-parser';
import { readFileSync } from 'node:fs';

const scope = JSON.parse(
  readFileSync(new URL('./tools/typescriptStyle/scopeConfig.json', import.meta.url), 'utf8')
);
const protectedPaths = [
  ...scope.protectedRoots.map((root) => `${root}/**`),
  ...scope.excludedFiles.map((entry) => entry.path),
];

export default [
  { ignores: protectedPaths },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parser: babelParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        requireConfigFile: false,
        babelOptions: { babelrc: false, configFile: false, parserOpts: { plugins: ['typescript'] } },
      },
    },
    rules: {
      curly: ['error', 'all'],
      'one-var': ['error', 'never'],
      'max-statements-per-line': ['error', { max: 1 }],
    },
  },
  {
    files: ['**/*.d.ts', '**/*.d.mts', '**/*.d.cts'],
    languageOptions: {
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: [['typescript', { dts: true }]] },
        },
      },
    },
  },
  {
    files: ['**/*.tsx'],
    languageOptions: {
      parserOptions: {
        requireConfigFile: false,
        babelOptions: { babelrc: false, configFile: false, parserOpts: { plugins: ['typescript', 'jsx'] } },
      },
    },
  },
];

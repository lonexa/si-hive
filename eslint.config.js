// Flat config (ESLint 9). Based on the Vite React + TypeScript template.
//
// The repo had no ESLint config, so `npm run lint` could not run. Rules that
// the existing code already broke when this file was added are warnings, not
// errors, so lint passes today; tighten them back to errors as code gets
// cleaned up.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

const BASELINE_WARNINGS = {
  '@typescript-eslint/no-explicit-any': 'warn',
  '@typescript-eslint/no-unused-expressions': 'warn',
  'no-useless-escape': 'warn',
  'prefer-const': 'warn',
};

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/build/**', '**/.playwright-browsers/**', 'installer/**'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: { ecmaVersion: 2022, globals: { ...globals.browser, ...globals.node } },
    rules: {
      ...BASELINE_WARNINGS,
      // Terminal code matches ANSI escape sequences on purpose.
      'no-control-regex': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    // React rules only where React lives (server code has its own use* helpers).
    files: ['apps/hive/src/**/*.{ts,tsx}', 'packages/*/src/**/*.tsx'],
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      ...Object.fromEntries(Object.entries(reactHooks.configs.recommended.rules)
        .map(([name, level]) => [name, name === 'react-hooks/rules-of-hooks' ? 'error' : level === 'off' ? 'off' : 'warn'])),
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
);

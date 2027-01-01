import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import ember from 'eslint-plugin-ember/recommended'
import emberTemplates from 'eslint-plugin-ember/configs/template-lint-migration'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

// The Ember packages and apps. The other packages are plain TypeScript (AGENTS.md). Wave 3
// adds `packages/ember` and wave 5 adds `packages/inspector`.
const emberFiles = ['packages/ember/**', 'packages/inspector/**', 'docs-app/**', 'test-app/**']

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-jig/**',
      '**/declarations/**',
      '**/*.d.ts',
      '.vendor/**',
      'docs/**',
      'scripts/workbench-footer/**',
      'docs-app/app/components/workbench-footer.gts',
      'docs-app/app/components/workbench-header.gts',
      // The Ember Workbench "Works on" kit: a copy, checked by scripts/workbench-works-on.test.mjs.
      'scripts/workbench-works-on/**',
      // The Workbench release kit: a copy, checked by scripts/release-kit.test.mjs.
      'scripts/release-kit/**',
      'packages/conformance/ruby/**',
      'packages/conformance/python/**',
      'test-app/config/**',
      'docs-app/config/**',
      'docs-app/tmp/**',
      'test-app/tmp/**',
      '**/*.cjs',
      // Copies of the component source, written by the build of the CLI (ADR 0198).
      'packages/cli/registry/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Tests and build tools are not in the publishable projects, so they use the tools project.
    files: [
      '*.config.ts',
      'eslint.config.js',
      'packages/*/tsup.config.ts',
      'packages/*/vitest.config.ts',
      'packages/*/tests/**/*.ts',
      'packages/*/suite/**/*.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.tools.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // The Ember packages: `.gts` needs the Ember parser. These rules do not use type information.
  ...[ember.configs.base, ember.configs.gts].map(config => ({ ...config, files: emberFiles })),
  // The template rules of ember-template-lint, as rules of eslint-plugin-ember.
  ...emberTemplates.map(config => ({
    ...config,
    files: emberFiles.map(glob => `${glob}/*.gts`),
  })),
  {
    // Push to talk listens while the user holds the button, so it starts when the pointer goes down.
    files: ['packages/ember/src/voice/voice-button.gts'],
    rules: { 'ember/template-no-pointer-down-event-binding': 'off' },
  },
  {
    // The launcher gives the focus to an element with `autofocus`. This test needs one.
    files: ['test-app/tests/livery/launcher-test.gts'],
    rules: { 'ember/template-no-autofocus-attribute': 'off' },
  },
  {
    files: emberFiles.map(glob => `${glob}/*.{ts,gts}`),
    languageOptions: {
      parser: ember.parser,
      parserOptions: { projectService: false, project: null },
      globals: globals.browser,
    },
  },
  {
    // The scripts and the copy engine of the CLI are plain Node modules. No TypeScript project
    // has them.
    files: [
      'scripts/**/*.mjs',
      'packages/*/scripts/**/*.mjs',
      'packages/cli/**/*.mjs',
      ...emberFiles.map(glob => `${glob}/*.mjs`),
    ],
    languageOptions: {
      parserOptions: { projectService: false, project: null },
      globals: globals.node,
    },
  },
  prettier,
)

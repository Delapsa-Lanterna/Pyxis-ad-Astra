import globals from 'globals';
import js from '@eslint/js';
import pluginVue from 'eslint-plugin-vue';
import tseslint from 'typescript-eslint';

const fastConfig = [
  {
    ignores: [
      '.audit-tools/.runtime/**',
      '.audit-tools/output/**',
      '.audit-tools/startup-ui-cache*/**',
      '.zcode/plans/**',
      'dist/**',
      'release/**',
      'src-tauri/target/**',
      'src-tauri/gen/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  { files: ['src/**/*.spec.ts', 'src/test/**/*.ts'], rules: { 'vue/one-component-per-file': 'off' } },
  {
    files: ['src/**/*.spec.ts', 'src/test/unit/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression > TSTypeParameterInstantiation > TSFunctionType[returnType.typeAnnotation.type=TSUnknownKeyword]:has(TSTypeReference[typeName.name=Parameters] > TSTypeParameterInstantiation > TSTypeQuery)',
          message: 'Reuse the complete function signature instead of erasing its return type.',
        },
      ],
    },
  },
  {
    files: ['src/test/unit/**/*.ts'],
    languageOptions: { parserOptions: { project: './tsconfig.test.json', tsconfigRootDir: import.meta.dirname } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
    },
  },
  {
    files: ['**/*.vue', '**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
      parserOptions: {
        parser: tseslint.parser,
      },
    },
    rules: {
      'vue/html-self-closing': 'off',
      'vue/html-closing-bracket-newline': 'off',
      'vue/html-indent': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/multiline-html-element-content-newline': 'off',
      'vue/multi-word-component-names': 'off',
      'vue/singleline-html-element-content-newline': 'off',
      '@typescript-eslint/no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
      'vue/attributes-order': 'off',
      'vue/html-quotes': 'off',
      'vue/mustache-interpolation-spacing': 'off',
      'vue/no-multi-spaces': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs', '.audit-tools/**/*.mjs', '*.config.js'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['.audit-tools/src/report-client.mjs', '.audit-tools/test/report.test.mjs'],
    languageOptions: { globals: globals.browser },
  },
];

export const fullConfig = [
  ...fastConfig,
  {
    files: ['**/*.ts', '**/*.vue', 'scripts/**/*.mjs', '.audit-tools/**/*.mjs', 'eslint*.config.js'],
    languageOptions: {
      parserOptions: {
        project: [
          './tsconfig.json',
          './tsconfig.test.json',
          './tsconfig.node.json',
          './tsconfig.scripts.json',
          './tsconfig.browser-scripts.json',
          './tsconfig.desktop-scripts.json',
          './tsconfig.external-scripts.json',
          './.audit-tools/tsconfig.json',
          './.audit-tools/tsconfig.client.json',
        ],
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.vue'],
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', package: '@types/node', name: 'test' }] },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': ['error', { allowMixedPromiseArrays: true }],
      '@typescript-eslint/return-await': ['error', 'error-handling-correctness-only'],
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
    },
  },
];

export default fastConfig;

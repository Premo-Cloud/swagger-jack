import stylistic from '@stylistic/eslint-plugin';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/', 'node_modules/', '**/*.js'],
  },
  ...tseslint.configs.recommended,
  stylistic.configs.customize({
    indent: 4,
    quotes: 'single',
    semi: true,
    jsx: false,
    arrowParens: false,
    braceStyle: '1tbs',
    commaDangle: 'always-multiline',
    blockSpacing: true,
    quoteProps: 'consistent-as-needed',
  }),
  {
    rules: {
      // Single quotes, but allow backticks for interpolation/multiline and double quotes to avoid escaping
      '@stylistic/quotes': ['error', 'single', { avoidEscape: true, allowTemplateLiterals: 'never' }],

      // Allow aligned trailing comments in type definitions
      '@stylistic/no-multi-spaces': ['error', { ignoreEOLComments: true }],

      // Blank lines before/after control flow blocks
      '@stylistic/padding-line-between-statements': ['error',
        { blankLine: 'always', prev: '*', next: 'if' },
        { blankLine: 'always', prev: 'if', next: '*' },
        { blankLine: 'always', prev: '*', next: 'for' },
        { blankLine: 'always', prev: 'for', next: '*' },
        { blankLine: 'always', prev: '*', next: 'while' },
        { blankLine: 'always', prev: 'while', next: '*' },
        { blankLine: 'always', prev: '*', next: 'return' },
      ],

      // TypeScript-specific stylistic rules
      '@stylistic/member-delimiter-style': ['error', {
        multiline: { delimiter: 'semi', requireLast: true },
        singleline: { delimiter: 'semi', requireLast: false },
      }],
      '@stylistic/type-annotation-spacing': 'error',
      '@stylistic/type-generic-spacing': 'error',
      '@stylistic/type-named-tuple-spacing': 'error',

      // Relax some typescript-eslint rules that are too noisy for a first pass
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],
    },
  },
  {
    // On Bun, touching `process.stdout` / `process.stderr` puts that fd in
    // non-blocking mode, and a later console.log to a pipe drops everything past
    // 64 KB (#204, #210). Catch the usual ways in at lint time; destructuring
    // or aliasing the stream gets past these selectors. For output, use writeOut
    // (stdout) or writeProgress (stderr, no newline) from src/output.ts.
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': ['error',
        {
          selector: "MemberExpression[property.name='isTTY'][object.type='MemberExpression'][object.object.name='process'][object.property.name=/^(stdout|stderr)$/]",
          message: "Use isatty(1) / isatty(2) from 'tty': on Bun, reading process.stdout / process.stderr makes the fd non-blocking and cuts off piped output (#204).",
        },
        {
          selector: "CallExpression[callee.property.name='write'][callee.object.type='MemberExpression'][callee.object.object.name='process'][callee.object.property.name='stdout']",
          message: 'Use writeOut from src/output.ts (or console.log for short text): on Bun, process.stdout.write makes fd 1 non-blocking, and a later console.log to a pipe is cut off past 64 KB (#210).',
        },
        {
          selector: "CallExpression[callee.property.name='write'][callee.object.type='MemberExpression'][callee.object.object.name='process'][callee.object.property.name='stderr']",
          message: 'Use console.error: on Bun, process.stderr.write makes fd 2 non-blocking, which cuts off large output under `2>&1 |` (#210).',
        },
      ],
    },
  },
);

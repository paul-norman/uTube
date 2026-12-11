// Layout rules that can be checked and fixed by machine (`bun run lint`, `bun run lint:fix`); CI runs the check. Only
// layout: braces, indentation, blank lines and alignment (the last with μTube's own rules, scripts/eslint-rules.js).
// Doc blocks are kept by hand, and types are tsc's job.
import stylistic   from '@stylistic/eslint-plugin';
import * as espree from 'espree';
import tseslint    from 'typescript-eslint';
import utube       from './scripts/eslint-rules.js';

const BLOCKS = ['if', 'switch', 'try', 'for', 'while', 'do'];
const VARS   = ['const', 'let', 'var'];

export default [
    { ignores: ['node_modules/', 'dist/', 'web/sw.js'] },
    {
        files: ['**/*.{ts,tsx,js}'],
        languageOptions: {
            parser:        tseslint.parser,
            parserOptions: { ecmaFeatures: { jsx: true } },
        },
        plugins: { '@stylistic': stylistic, utube },
        rules:   {
            // Conditionals and loops always have braces, with the body on its own lines; `} else {`.
            'curly':                  ['error', 'all'],
            '@stylistic/brace-style': ['error', '1tbs', { allowSingleLine: false }],
            '@stylistic/indent':      ['error', 4, { SwitchCase: 1 }],
            '@stylistic/max-len':     ['error', { code: 120, ignoreUrls: true }],
            '@stylistic/padding-line-between-statements': [
                'error',
                // A blank line before leaving the block, and before and after conditionals and loops.
                { blankLine: 'always', prev: '*', next: ['return', 'throw', 'break', 'continue'] },
                { blankLine: 'always', prev: '*', next: BLOCKS },
                { blankLine: 'always', prev: BLOCKS, next: '*' },
                // A blank line before and after a block of declarations; within one, a blank line only starts a new
                // alignment group.
                { blankLine: 'always', prev: '*', next: VARS },
                { blankLine: 'always', prev: VARS, next: '*' },
                { blankLine: 'any', prev: VARS, next: VARS },
            ],
            // A blank line before process.exit(...) too, which ends the program as return ends a function.
            'utube/exit-padding':       'error',
            // Consecutive imports, declarations and keys line up their `from`, `=` and values.
            'utube/align-imports':      'error',
            'utube/align-declarations': 'error',
            'utube/align-properties':   'error',
        },
    },
    {
        // The TV pages' scripts run as they are on old TV browsers (webOS 3.5 is Chromium 38): ES5 only, so anything
        // newer fails to parse here rather than on the TV.
        files:           ['web/tv/**/*.js'],
        languageOptions: { parser: espree, ecmaVersion: 5, sourceType: 'script' },
        // What those browsers lack, as /tv/check found on an LG TV (Chromium 38), and the few newer methods most
        // likely to slip in. Names alone: a method of the same name on something else is refused too.
        rules: {
            'no-restricted-globals': [
                'error',
                ...['fetch', 'URLSearchParams', 'Intl', 'AbortController', 'IntersectionObserver'].map((name) => ({
                    name,
                    message: 'old TV browsers lack this',
                })),
            ],
            'no-restricted-properties': [
                'error',
                ...[
                    'closest',
                    'endsWith',
                    'find',
                    'findIndex',
                    'includes',
                    'padEnd',
                    'padStart',
                    'repeat',
                    'startsWith',
                ].map((property) => ({ property, message: 'old TV browsers lack this' })),
                ...[
                    ['Object', 'assign'],
                    ['Object', 'entries'],
                    ['Object', 'values'],
                    ['Array', 'from'],
                ].map(([object, property]) => ({ object, property, message: 'old TV browsers lack this' })),
            ],
        },
    },
];

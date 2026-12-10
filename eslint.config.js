// Layout rules that can be checked and fixed by machine (`bun run lint`, `bun run lint:fix`); CI runs the check. Only
// layout: braces, indentation and blank lines. Alignment and doc blocks are kept by hand, and types are tsc's job.
import stylistic from '@stylistic/eslint-plugin';
import tseslint  from 'typescript-eslint';

const BLOCKS = ['if', 'switch', 'try', 'for', 'while', 'do'];
const VARS   = ['const', 'let', 'var'];

export default [
    { ignores: ['node_modules/', 'dist/', 'web/sw.js'] },
    {
        files:           ['**/*.{ts,tsx,js}'],
        languageOptions: {
            parser:        tseslint.parser,
            parserOptions: { ecmaFeatures: { jsx: true } },
        },
        plugins: { '@stylistic': stylistic },
        rules:   {
            // Conditionals and loops always have braces, with the body on its own lines; `} else {`.
            'curly':                  ['error', 'all'],
            '@stylistic/brace-style': ['error', '1tbs', { allowSingleLine: false }],
            '@stylistic/indent':      ['error', 4, { SwitchCase: 1 }],
            '@stylistic/padding-line-between-statements': [
                'error',
                // A blank line before return, and before and after conditionals and loops.
                { blankLine: 'always', prev: '*', next: 'return' },
                { blankLine: 'always', prev: '*', next: BLOCKS },
                { blankLine: 'always', prev: BLOCKS, next: '*' },
                // A blank line after a block of declarations; within one, blank lines only start a new alignment group.
                { blankLine: 'always', prev: VARS, next: '*' },
                { blankLine: 'any', prev: VARS, next: VARS },
            ],
        },
    },
];

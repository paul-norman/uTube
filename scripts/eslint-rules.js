// μTube's own layout rules for ESLint, for what the standard ones can't check (see eslint.config.js):
//   exit-padding        a blank line before process.exit(...), as before return
//   align-imports       consecutive imports line up their `from`
//   align-declarations  consecutive declarations line up their `=` (one over several lines stands apart)
//   align-properties    consecutive keys of an object, interface or type literal line up their values (a value over
//                       several lines, a shorthand property, a spread or a method stands apart)
// A group is broken by a blank line; comment lines don't break it. A group with a drastically longer entry is meant
// to be split by a blank line (by hand: that takes judgement); the fix lines everything up with the longest.

/**
 * Whether any line between two lines (exclusive) is blank.
 *
 * @param {import('eslint').SourceCode} source The file
 * @param {number}                      from   The line before (1-based)
 * @param {number}                      to     The line after
 *
 * @return {boolean}
 */
function blankBetween(source, from, to) {
    for (let line = from + 1; line < to; line++) {
        if (!source.lines[line - 1].trim()) {
            return true;
        }
    }

    return false;
}

/**
 * Groups consecutive items, each on lines of its own (so `{ a: 1, bb: 2 }` on one line is no group), with comments
 * between them allowed but not blank lines. A lone item is a group of one, and gets a single space.
 *
 * @template T
 * @param {import('eslint').SourceCode} source The file
 * @param {T[]}                         items  The items, in order
 * @param {(item: T) => boolean}        member Whether an item can be in a group (others end it)
 *
 * @return {T[][]}
 */
function groups(source, items, member) {
    const out = [];
    let group = [];

    for (const item of items) {
        const last = group.at(-1);

        if (!member(item)) {
            group = [];

            continue;
        }

        if (
            last &&
            item.loc.start.line > last.loc.end.line &&
            !blankBetween(source, last.loc.end.line, item.loc.start.line)
        ) {
            group.push(item);
        } else {
            group = [item];
            out.push(group);
        }
    }

    return out;
}

/** How much longer than the rest of its group an entry's left-hand side may be before it's set apart instead. */
const OUTLIER = 16;

/**
 * Reports items whose separator (`from`, `=`, a value) isn't one space after the group's longest left-hand side (for
 * a value, its key's colon), with a fix.
 * An entry more than OUTLIER characters longer than the rest is reported instead, to be set apart by blank lines.
 *
 * @param {import('eslint').Rule.RuleContext}             context The rule's context
 * @param {{ node: object; left: object; sep: object }[]}  group   Each item, the token its left-hand side ends with,
 *                                                                and its separator token
 * @param {string}                                        what    The separator, for the message
 *
 * @return {void}
 */
function align(context, group, what) {
    const source = context.sourceCode;
    const ends   = group.map((g) => g.left.loc.end.column).sort((a, b) => b - a);

    // The longest ones, while each is far longer than the next.
    while (ends.length > 1 && ends[0] - ends[1] > OUTLIER) {
        ends.shift();
    }

    const column   = ends[0] + 1;
    const outliers = group.filter((g) => g.left.loc.end.column + 1 > column);

    for (const [i, g] of group.entries()) {
        if (g.left.loc.end.column + 1 > column) {
            context.report({
                node:    g.node,
                message: `Set this apart with blank lines: it is far longer than the rest of its \`${what}\` group.`,
                fix:     (fixer) => {
                    const before = source.getTokenBefore(g.node, { includeComments: true });
                    const fixes  = [];

                    if (i > 0) {
                        fixes.push(fixer.insertTextAfter(before, '\n'));
                    }

                    if (i < group.length - 1) {
                        fixes.push(fixer.insertTextAfter(source.getLastToken(g.node), '\n'));
                    }

                    return fixes;
                },
            });
        } else if (!outliers.length && g.sep.loc.start.column !== column) {
            // (With outliers, the groups are settled first: lining up waits for the next pass.)
            context.report({
                node:    g.node,
                message: `Line up \`${what}\` with the rest of its group (column ${column + 1}).`,
                fix:     (fixer) =>
                    fixer.replaceTextRange(
                        [g.left.range[1], g.sep.range[0]],
                        ' '.repeat(column - g.left.loc.end.column),
                    ),
            });
        }
    }
}

/** The statement lists a rule looks through. */
const BODIES = ['Program', 'BlockStatement', 'StaticBlock', 'SwitchCase', 'TSModuleBlock'];

/**
 * A node's statements.
 *
 * @param {object} node A Program, block or switch case
 *
 * @return {object[]}
 */
const statements = (node) => node.body ?? node.consequent ?? [];

export default {
    rules: {
        'exit-padding': {
            meta: { type: 'layout', fixable: 'whitespace', schema: [] },
            create(context) {
                const source = context.sourceCode;

                return {
                    'ExpressionStatement > CallExpression.expression'(call) {
                        const callee = call.callee;

                        if (
                            callee.type !== 'MemberExpression' ||
                            callee.object.name !== 'process' ||
                            callee.property.name !== 'exit'
                        ) {
                            return;
                        }

                        const node   = call.parent;
                        const list   = [statements(node.parent)].flat();
                        const before = list[list.indexOf(node) - 1];

                        if (!before) {
                            return;
                        }

                        const first = source.getFirstToken(node, { includeComments: true });
                        const prev  = source.getTokenBefore(node, { includeComments: true });

                        if (first.loc.start.line - prev.loc.end.line < 2) {
                            context.report({
                                node,
                                message: 'Expected a blank line before process.exit(...), as before return.',
                                fix:     (fixer) => fixer.insertTextAfter(prev, '\n'),
                            });
                        }
                    },
                };
            },
        },

        'align-imports': {
            meta: { type: 'layout', fixable: 'whitespace', schema: [] },
            create(context) {
                const source = context.sourceCode;

                return {
                    Program(program) {
                        const single = (n) =>
                            n.type === 'ImportDeclaration' &&
                            n.specifiers.length > 0 &&
                            n.loc.start.line === n.loc.end.line;

                        for (const group of groups(source, program.body, single)) {
                            align(
                                context,
                                group.map((node) => {
                                    const sep = source.getTokenBefore(node.source);

                                    return { node, sep, left: source.getTokenBefore(sep) };
                                }),
                                'from',
                            );
                        }
                    },
                };
            },
        },

        'align-declarations': {
            meta: { type: 'layout', fixable: 'whitespace', schema: [] },
            create(context) {
                const source = context.sourceCode;
                const check  = (node) => {
                    // One declaration on one line: one whose value runs over several lines stands apart.
                    const lined = (n) =>
                        n.type === 'VariableDeclaration' &&
                        n.declarations.length === 1 &&
                        n.declarations[0].init &&
                        n.loc.start.line === n.loc.end.line;

                    for (const group of groups(source, statements(node), lined)) {
                        align(
                            context,
                            group.map((n) => {
                                const sep = source.getTokenBefore(n.declarations[0].init, (t) => t.value === '=');

                                return { node: n, sep, left: source.getTokenBefore(sep) };
                            }),
                            '=',
                        );
                    }
                };

                return Object.fromEntries(BODIES.map((type) => [type, check]));
            },
        },

        'align-properties': {
            meta: { type: 'layout', fixable: 'whitespace', schema: [] },
            create(context) {
                const source = context.sourceCode;

                /** A key: value member on one line, as [colon token, value's first token], or null. */
                const parts = (m) => {
                    if (m.loc.start.line !== m.loc.end.line) {
                        return null;
                    }

                    if (m.type === 'Property' && !m.shorthand && !m.method && m.kind === 'init') {
                        const colon = source.getTokenBefore(m.value, (t) => t.value === ':');

                        return [colon, source.getTokenAfter(colon)];
                    }

                    if (m.type === 'TSPropertySignature' && m.typeAnnotation) {
                        const colon = source.getFirstToken(m.typeAnnotation);

                        return [colon, source.getTokenAfter(colon)];
                    }

                    return null;
                };
                const check = (members) => {
                    for (const group of groups(source, members, (m) => parts(m) !== null)) {
                        align(
                            context,
                            group.map((node) => {
                                const [left, sep] = parts(node);

                                return { node, left, sep };
                            }),
                            ':',
                        );
                    }
                };

                return {
                    ObjectExpression: (n) => check(n.properties),
                    TSInterfaceBody:  (n) => check(n.body),
                    TSTypeLiteral:    (n) => check(n.members),
                };
            },
        },
    },
};

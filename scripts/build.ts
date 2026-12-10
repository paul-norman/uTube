// Release build: one self-contained binary per platform, plus SHA256SUMS.
//   bun run release                 all targets
//   bun run release linux-arm64     just some
// Output: dist/utube-<target> (utube-<target>.exe for Windows) and dist/SHA256SUMS (the format `sha256sum -c` reads).
import fs          from 'node:fs';
import path        from 'node:path';
import { VERSION } from '../src/version.ts';
import { compile } from './compile.ts';

const ALL = [
    'linux-x64',
    'linux-arm64',
    'linux-x64-musl',
    'linux-arm64-musl',
    'darwin-x64',
    'darwin-arm64',
    'windows-x64',
    'windows-arm64',
] as const;
const DIST   = 'dist';
const BINARY = /^utube-(linux|darwin|windows)-(x64|arm64)(-musl)?(\.exe)?$/;

const wanted  = process.argv.slice(2);
const targets = wanted.length ? ALL.filter((t) => wanted.includes(t)) : [...ALL];

if (wanted.length && targets.length !== wanted.length) {
    console.error(`unknown target; choose from: ${ALL.join(', ')}`);

    process.exit(2);
}

fs.mkdirSync(DIST, { recursive: true });

for (const t of targets) {
    const out     = path.join(DIST, `utube-${t}${t.startsWith('windows-') ? '.exe' : ''}`);
    const started = Date.now();

    await compile(t, out);
    console.log(
        `built ${out} (${(fs.statSync(out).size / 1048576).toFixed(0)} MB, ` +
        `${((Date.now() - started) / 1000).toFixed(1)} s)`,
    );
}

const lines: string[] = [];

for (const name of fs
    .readdirSync(DIST)
    .filter((n) => BINARY.test(n))
    .sort()) {
    const hash = new Bun.CryptoHasher('sha256')
        .update(await Bun.file(path.join(DIST, name)).arrayBuffer())
        .digest('hex');

    lines.push(`${hash}  ${name}`);
}

fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), `${lines.join('\n')}\n`);
console.log(`\nutube ${VERSION}: ${DIST}/SHA256SUMS\n${lines.join('\n')}`);

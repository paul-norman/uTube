export {};

// One careful SABR check against a running μTube: `bun scripts/sabr-check.ts [base URL] [video ID]`.
// Asks for the SABR manifest, reads the first 2 MB of the best video and audio formats through
// μTube, then prints the minter's state (YouTube's verdicts, the integrity token length).
// Each run can cost YouTube one or two attestations: run it rarely.
const base    = (process.argv[2] ?? 'http://127.0.0.1:8095').replace(/\/$/, '');
const videoId = process.argv[3] ?? 'ebeNeQFUMa0';
const t0      = Date.now();

/**
 * The time since the check started, for its log lines.
 *
 * @return {string}
 */
const since = (): string => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

const manifest = await fetch(`${base}/api/v0/manifest/${videoId}?source=sabr`);

if (!manifest.ok) {
    console.log(`manifest: HTTP ${manifest.status} ${await manifest.text()}`);

    process.exit(1);
}

const mpd = await manifest.text();

console.log(
    `manifest: ok after ${since()} (source ${manifest.headers.get('x-utube-source')}, client ` +
    `${manifest.headers.get('x-utube-client')})`,
);

const reps = [
    ...mpd.matchAll(/<Representation id="([^"]+)"[^>]*bandwidth="(\d+)"[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/g),
].map((m) => ({ id: m[1]!, bandwidth: Number(m[2]), url: m[3]! }));
const kinds = [...mpd.matchAll(/<AdaptationSet[^>]*contentType="(video|audio)"[\s\S]*?<\/AdaptationSet>/g)].map(
    (m) => ({ kind: m[1]!, ids: [...m[0].matchAll(/<Representation id="([^"]+)"/g)].map((x) => x[1]!) }),
);
let failed   = false;
// One video and one audio format (the first set of each: H.264 and AAC), to keep it small.
const picked = ['video', 'audio'].map((k) => kinds.find((x) => x.kind === k)).filter((x) => x !== undefined);

for (const { kind, ids } of picked) {
    const best = reps.filter((r) => ids.includes(r.id)).sort((a, b) => b.bandwidth - a.bandwidth)[0];

    if (!best) {
        continue;
    }

    const url   = new URL(best.url, `${base}/api/v0/manifest/${videoId}`).href;
    const res   = await fetch(url, { headers: { range: 'bytes=0-2097151' } });
    const bytes = res.ok ? (await res.arrayBuffer()).byteLength : 0;

    if (!res.ok) {
        failed = true;
    }

    const detail = res.ok ? '' : ` (${await res.text()})`;

    console.log(`${kind} ${best.id}: HTTP ${res.status}, ${bytes} bytes, after ${since()}${detail}`);
}

// The minter's state is for admins only: UTUBE_SESSION=<an admin's utube_session cookie> to see it.
const session = process.env.UTUBE_SESSION;
const statusRes = await fetch(`${base}/api/v0/status`, {
    headers: session ? { cookie: `utube_session=${session}` } : {},
});

if (statusRes.ok) {
    console.log('minter:', JSON.stringify(((await statusRes.json()) as { minter?: unknown }).minter));
} else {
    console.log(`minter: not shown (status needs an admin; set UTUBE_SESSION) — HTTP ${statusRes.status}`);
}

process.exit(failed ? 1 : 0);

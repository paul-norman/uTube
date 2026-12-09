// Process-wide counters for the diagnostics endpoint. Plain numbers; reset on restart.

/** Counters since start-up, for the status page. */
export const stats = {
    startedAt: Date.now(),
    plain:     { resolved: 0, failed: 0, walls: 0, rerolls: 0, upstream403: 0, refreshes: 0, bytesServed: 0 },
    sabr: {
        resolved:         0,
        failed:           0,
        fetchersStarted:  0,
        fetcherRestarts:  0,
        segments:         0,
        unplacedSegments: 0,
        bytesServed:      0,
    },
    potoken:   { mintersCreated: 0, mintersGood: 0, mintersBad: 0, mintersFailed: 0, tokensMinted: 0 },
    live:      { playlists: 0, segments: 0 },
    /** Manifests served by source, and how often the first choice failed and the other one played. */
    manifests: { plain: 0, sabr: 0, fallbacks: 0, failed: 0 },
    jsEval:    { runs: 0, failures: 0, timeouts: 0 },
};

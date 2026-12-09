// Where the worker scripts are. This file sits in src/ on purpose: from source, paths resolve
// against src/; in a `bun build --compile` binary the entry points (src/main.ts and the workers)
// are stored relative to their common folder, src/, and this module is bundled into main.ts at
// that root, so the same relative paths work in both.
/** The jsdom PO token minter's worker script (embedded in the binary). */
export const MINTER_WORKER = new URL('./potoken/worker.ts', import.meta.url).href;

/** The player JavaScript evaluator's worker script (embedded in the binary). */
export const EVAL_WORKER = new URL('./js/eval-worker.ts', import.meta.url).href;

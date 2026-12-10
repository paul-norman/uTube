// Files imported `with { type: 'file' }`: Bun gives their path (embedded in the compiled binary).
declare module '*.png' {
    const path: string;

    export default path;
}

declare module '*.ico' {
    const path: string;

    export default path;
}

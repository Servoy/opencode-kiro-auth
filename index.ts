// Thin entry for OpenCode's directory plugin scan: load the built dist bundle
// (same entrypoint the npm package uses via package.json "main").
// The original dev entry is kept as index.dev.ts.
export * from './dist/index.js'
export { default } from './dist/index.js'

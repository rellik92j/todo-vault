/**
 * The package version. The MCP handshake and `vault --version` both report it.
 *
 * The number is written in exactly one place, this workspace's package.json.
 * scripts/write-version.mjs copies it into version.generated.ts as a literal
 * (on `prebuild` and on `npm version`), and test/version.test.ts fails if the
 * two disagree. It is a literal, not a runtime read of `../package.json`,
 * because a CommonJS bundle of the server (esbuild --format=cjs) has neither
 * `import.meta.url` nor a package.json beside it.
 *
 * Deliberately not re-exported from index.ts. The desktop asks Electron for its
 * own version (`app.getVersion()`), and nothing outside the CLI and the MCP
 * server needs this one.
 */
export { VERSION } from "./version.generated.js";

import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  main: {
    plugins: [
      // Third-party deps and node builtins stay external, but the workspace
      // packages (core, and host's VaultService) are bundled in. Both are ESM
      // and the main process output is CJS, so bundling sidesteps the interop
      // entirely rather than leaning on require(esm). chokidar, which host
      // imports, stays external: it is in this package's dependencies.
      externalizeDepsPlugin({ exclude: ["todo-vault", "@todo-vault/host"] }),
    ],
    resolve: {
      alias: { "@shared": resolve("src/shared") },
    },
  },
  preload: {
    // Left as CJS: a sandboxed preload cannot be an ES module.
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { "@shared": resolve("src/shared") },
    },
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { "@shared": resolve("src/shared") },
    },
  },
});

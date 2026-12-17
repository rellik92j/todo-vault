import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

/**
 * Puts 'unsafe-inline' back into the renderer's style-src, under `npm run dev`
 * only.
 *
 * The CSP in index.html allows no inline styles, and a build needs none: Vite
 * emits the CSS as a linked file. The dev server is different. It loads every
 * imported .css by appending a <style> element from script, so with the built
 * policy the dev window would come up with no styles at all. `apply: "serve"`
 * keeps this out of every build, which is what `preview`, the e2e suite and
 * the installed app all run.
 *
 * Throws rather than passing the page through when the directive is not
 * found, so an edit to the policy cannot quietly turn this into a no-op.
 */
function devStylesAllowedInline(): Plugin {
  const strict = "style-src 'self';";
  return {
    name: "todo-vault:dev-styles-allowed-inline",
    apply: "serve",
    transformIndexHtml(html) {
      if (!html.includes(strict)) {
        throw new Error(`index.html's CSP no longer contains "${strict}"; update devStylesAllowedInline`);
      }
      return html.replace(strict, "style-src 'self' 'unsafe-inline';");
    },
  };
}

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
    plugins: [react(), devStylesAllowedInline()],
    resolve: {
      alias: { "@shared": resolve("src/shared") },
    },
  },
});

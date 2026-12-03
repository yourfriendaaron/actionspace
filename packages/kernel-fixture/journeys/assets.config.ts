/** The kernel admin pages' two same-origin stylesheets, compiled by the fixture's own Vite. */

import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

export default defineConfig({
  root,
  build: {
    outDir: fileURLToPath(new URL("../dist/assets", import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        consent: fileURLToPath(new URL("../../design-system/styles.scss", import.meta.url)),
        admin: fileURLToPath(new URL("../../kernel/styles/admin.scss", import.meta.url)),
      },
      output: {
        assetFileNames: (asset) => {
          const name = asset.names?.[0] ?? asset.name ?? "";
          return name.endsWith(".css") ? "[name][extname]" : "fonts/[name][extname]";
        },
        entryFileNames: "[name].js",
      },
    },
  },
});

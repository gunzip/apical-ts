import { apicalOasRollup } from "@apical-ts/content-mapper/plugin";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    emptyOutDir: true,
    lib: { entry: "vite-entry.ts", fileName: "app", formats: ["es"] },
    outDir: "dist-vite",
    rollupOptions: { external: ["zod"] },
  },
  plugins: [apicalOasRollup()],
});

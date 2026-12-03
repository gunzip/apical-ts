import type { Plugin as EsbuildPlugin } from "esbuild";
import type { Plugin as VitePlugin } from "vite";

import { apicalOas, apicalOasRollup } from "@apical-ts/content-mapper/plugin";

// Structural typing keeps the package free of esbuild and vite dependencies;
// these assignments fail to compile if the shapes drift.
export const esbuildPlugin: EsbuildPlugin = apicalOas();
export const vitePlugin: VitePlugin = apicalOasRollup();

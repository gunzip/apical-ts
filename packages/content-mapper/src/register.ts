import { register } from "node:module";

/** Entry point for `node --import @apical-ts/content-mapper/register`. */
register("./hook.js", import.meta.url);

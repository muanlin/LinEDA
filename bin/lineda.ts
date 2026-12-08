#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBootstrap } from "../src/bootstrap.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const localConfig = resolve(__dirname, "..", "configs/mock-tui.yaml");
const rootConfig = resolve(__dirname, "..", "..", "configs/mock-tui.yaml");
const defaultConfigPath = existsSync(localConfig) ? localConfig : rootConfig;

runBootstrap(defaultConfigPath).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[启动失败] ${msg}`);
  process.exitCode = 1;
});

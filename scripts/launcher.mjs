#!/usr/bin/env node
// Stable entry point for web-enhanced MCP server so agent role TOML files never
// point at a stale versioned plugin cache directory.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const candidates = [];

const cacheRoot = path.join(codexHome, "plugins", "cache");
try {
  for (const marketplace of fs.readdirSync(cacheRoot)) {
    const pluginDir = path.join(cacheRoot, marketplace, "codex-web-enhanced");
    if (!fs.existsSync(pluginDir)) continue;
    for (const version of fs.readdirSync(pluginDir)) {
      const serverPath = path.join(pluginDir, version, "dist", "server.mjs");
      try {
        const stat = fs.statSync(serverPath);
        if (stat.isFile()) candidates.push({ path: serverPath, mtime: stat.mtimeMs });
      } catch {}
    }
  }
} catch {}

candidates.sort((a, b) => b.mtime - a.mtime);

const stableCopy = path.join(codexHome, "web-enhanced", "server.mjs");
if (fs.existsSync(stableCopy)) candidates.unshift({ path: stableCopy, mtime: Infinity });

if (candidates.length === 0) {
  process.stderr.write(`[web-enhanced] Could not find dist/server.mjs under ${cacheRoot} or ${stableCopy}. Run setup.mjs again.\n`);
  process.exit(1);
}

const serverPath = candidates[0].path;
const child = spawn(process.execPath, [serverPath, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});

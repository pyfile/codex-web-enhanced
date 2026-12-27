#!/usr/bin/env node
// Cross-platform, zero-dependency installer for codex-web-enhanced.
// Installs roles (~/.codex/agents/*.toml), AGENTS.md routing rules, and optional
// config.toml settings (multi_agent_v2, native web_search disabled, wait timeouts).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROLE_NAMES = ["websearcher", "websearcher_deep", "websearcher_max"];
const AGENTS_START = "<!-- BEGIN codex-web-enhanced routing -->";
const AGENTS_END = "<!-- END codex-web-enhanced routing -->";
const CONFIG_MARKER_START = "# BEGIN codex-web-enhanced managed config (do not edit by hand)";
const CONFIG_MARKER_END = "# END codex-web-enhanced managed config";

function parseArgs(argv) {
  const opts = {
    uninstall: false,
    writeConfig: true,
    model: undefined,
    reasoningEffort: true,
    sandboxMode: "read-only",
    codexHome: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    marketplaceName: undefined,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--from-pi") {
      console.error("--from-pi is not supported: codex-web-enhanced is independent and never reads pi directories. Copy your config manually to ~/.codex/web-search-enhanced.json if desired.");
      process.exit(1);
    }
    else if (arg === "--no-config") opts.writeConfig = false;
    else if (arg === "--no-reasoning-effort") opts.reasoningEffort = false;
    else if (arg === "--model") opts.model = argv[++i];
    else if (arg === "--sandbox-mode") opts.sandboxMode = argv[++i];
    else if (arg === "--codex-home") opts.codexHome = argv[++i];
    else if (arg === "--marketplace") opts.marketplaceName = argv[++i];
    else if (arg === "-h" || arg === "--help") {
      console.log(`Usage: node scripts/setup.mjs [options]
Options:
  --uninstall            Remove managed roles, AGENTS.md block, and managed config blocks
  --no-config            Do not touch config.toml (roles and AGENTS.md are still installed)
  --model <name>         Pin a model for the 3 search roles (default: inherit parent model)
  --no-reasoning-effort  Omit model_reasoning_effort on roles (use if provider rejects low/high/xhigh)
  --sandbox-mode <mode>  Sandbox for search subagents (default: read-only)
  --codex-home <path>    Override CODEX_HOME for installation
  --marketplace <name>   Marketplace name for role mcp_servers merge note (default: codex-web-enhanced)
`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

function backupFile(file) {
  if (fs.existsSync(file)) {
    const dest = `${file}.bak.cwe-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(file, dest);
    return dest;
  }
  return null;
}

function upsertMarkedBlock(text, start, end, body) {
  const block = `${start}\n${body.trim()}\n${end}`;
  const startIdx = text.indexOf(start);
  if (startIdx !== -1) {
    const endIdx = text.indexOf(end, startIdx);
    if (endIdx !== -1) {
      return text.slice(0, startIdx) + block + text.slice(endIdx + end.length);
    }
  }
  return text.trimEnd() + (text.trim() ? "\n\n" : "") + block + "\n";
}

function removeMarkedBlock(text, start, end) {
  const startIdx = text.indexOf(start);
  if (startIdx === -1) return text;
  const endIdx = text.indexOf(end, startIdx);
  if (endIdx === -1) return text.slice(0, startIdx).trimEnd() + "\n";
  return (text.slice(0, startIdx).trimEnd() + "\n\n" + text.slice(endIdx + end.length).trimStart()).trim() + "\n";
}

function parseTomlScalar(value) {
  try {
    const trimmed = value.trim().replace(/\s+#.*$/, "");
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function setSectionEntries(toml, section, entries) {
  // Replace or append a single [section] block without leaving orphan keys behind.
  const lines = toml.split("\n");
  const header = `[${section}]`;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === header) { start = i; break; }
  }
  if (start !== -1) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    // Keep comments and keys we do not manage.
    const keep = lines.slice(start + 1, end).filter(l => {
      const t = l.trim();
      if (!t || t.startsWith("#")) return true;
      for (const key of Object.keys(entries)) {
        if (new RegExp(`^${key}\\s*=`).test(t)) return false;
      }
      return true;
    });
    const replacement = [header, ...keep.filter((l, i) => !(l.trim() === "" && (i === 0 || keep[i - 1].trim() === "")))];
    for (const [k, v] of Object.entries(entries)) replacement.push(`${k} = ${v}`);
    lines.splice(start, end - start, ...replacement);
    return lines.join("\n").replace(/\n{3,}/g, "\n\n");
  }
  // Append new section at end of file (always valid TOML).
  const body = Object.entries(entries).map(([k, v]) => `${k} = ${v}`).join("\n");
  return toml.trimEnd() + `\n\n${header}\n${body}\n`;
}

function removeSectionByHeader(toml, section) {
  const lines = toml.split("\n");
  const header = `[${section}]`;
  const start = lines.findIndex(l => l.trim() === header);
  if (start === -1) return toml;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  lines.splice(start, end - start);
  return lines.join("\n");
}

function runCodexPluginInstall(codexHome, fallbackMkt) {
  const marketplacePath = fs.existsSync(path.join(ROOT, ".agents", "plugins", "marketplace.json")) ? ROOT : null;
  if (!marketplacePath) return { ok: false, reason: "missing .agents/plugins/marketplace.json" };
  const env = { ...process.env, CODEX_HOME: codexHome };
  const r1 = spawnSync("codex", ["plugin", "marketplace", "add", ROOT], { env, encoding: "utf8" });
  if (r1.status !== 0) {
    return { ok: false, reason: (r1.stderr || r1.stdout || r1.error?.message || "codex CLI failed").trim() };
  }
  // Discover marketplace name from output ("Added marketplace `<name>` ...")
  const m = /Added marketplace `([^`]+)`/.exec(r1.stdout || "");
  const mktName = m ? m[1] : "codex-web-enhanced";
  const r2 = spawnSync("codex", ["plugin", "add", `codex-web-enhanced@${mktName}`], { env, encoding: "utf8" });
  if (r2.status !== 0) {
    return { ok: false, reason: (r2.stderr || r2.stdout || "").trim() };
  }
  return { ok: true, marketplace: mktName };
}

async function main() {
  const opts = parseArgs(process.argv);
  const codexHome = path.resolve(opts.codexHome);
  fs.mkdirSync(codexHome, { recursive: true });

  const agentsDir = path.join(codexHome, "agents");
  const agentsMdPath = path.join(codexHome, "AGENTS.md");
  const configPath = path.join(codexHome, "config.toml");
  const stableDir = path.join(codexHome, "web-enhanced");
  const stableLauncher = path.join(stableDir, "mcp-launcher.mjs");
  const stableServer = path.join(stableDir, "server.mjs");
  const routingText = fs.readFileSync(path.join(ROOT, "roles", "routing-instructions.md"), "utf8");

  if (opts.uninstall) {
    for (const name of ROLE_NAMES) {
      const p = path.join(agentsDir, `${name}.toml`);
      if (fs.existsSync(p)) {
        backupFile(p);
        fs.unlinkSync(p);
      }
    }
    if (fs.existsSync(agentsMdPath)) {
      const orig = fs.readFileSync(agentsMdPath, "utf8");
      if (orig.includes(AGENTS_START)) {
        backupFile(agentsMdPath);
        fs.writeFileSync(agentsMdPath, removeMarkedBlock(orig, AGENTS_START, AGENTS_END));
      }
    }
    if (fs.existsSync(configPath)) {
      const orig = fs.readFileSync(configPath, "utf8");
      let next = removeSectionByHeader(orig, "features.multi_agent_v2");
      const lines = next.split("\n");
      const firstTableIdx = lines.findIndex(x => /^\s*\[/.test(x));
      next = lines.filter((l, idx) => {
        const isTop = firstTableIdx === -1 || idx < firstTableIdx;
        return !(isTop && !l.trim().startsWith("#") && /^web_search\s*=\s*"disabled"\s*$/.test(l.trim()));
      }).join("\n").replace(/\n{3,}/g, "\n\n");
      if (next !== orig) {
        backupFile(configPath);
        fs.writeFileSync(configPath, next.trimEnd() + "\n");
      }
    }
    fs.rmSync(stableDir, { recursive: true, force: true });
    console.log(`Uninstalled codex-web-enhanced managed files from ${codexHome} (backups written as *.bak.cwe-*).`);
    return;
  }

  // 1. Copy stable server bundle and launcher so role TOML paths never go stale.
  fs.mkdirSync(stableDir, { recursive: true, mode: 0o700 });
  const distServer = path.join(ROOT, "dist", "server.mjs");
  if (!fs.existsSync(distServer)) {
    console.error(`Missing ${distServer}. Run "npm run build" (or use the repository which already commits dist/server.mjs).`);
    process.exit(1);
  }
  fs.copyFileSync(distServer, stableServer);
  fs.chmodSync(stableServer, 0o644);
  fs.copyFileSync(path.join(ROOT, "scripts", "launcher.mjs"), stableLauncher);
  fs.chmodSync(stableLauncher, 0o755);

  // 2. Generate and install roles into CODEX_HOME/agents/*.toml.
  fs.mkdirSync(agentsDir, { recursive: true });
  // Import generate-roles.mjs dynamically to reuse its rendering logic.
  const { buildRoles } = await import(path.join(ROOT, "scripts", "generate-roles.mjs"));
  const built = buildRoles({
    model: opts.model,
    reasoningEffort: opts.reasoningEffort,
    sandboxMode: opts.sandboxMode,
    mcpLauncherPath: stableLauncher,
  });
  for (const { name, content } of built) {
    const target = path.join(agentsDir, `${name}.toml`);
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target, "utf8");
      if (existing !== content) backupFile(target);
    }
    fs.writeFileSync(target, content, "utf8");
  }
  console.log(`Installed 3 agent roles into ${agentsDir}`);

  // 3. Install routing rules into CODEX_HOME/AGENTS.md (marked block, idempotent).
  const origAgentsMd = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, "utf8") : "";
  if (origAgentsMd && !origAgentsMd.includes(AGENTS_START)) backupFile(agentsMdPath);
  fs.writeFileSync(agentsMdPath, upsertMarkedBlock(origAgentsMd, AGENTS_START, AGENTS_END, routingText), "utf8");
  console.log(`Updated web-search routing block in ${agentsMdPath}`);

  // 4. Optional config.toml settings.
  if (opts.writeConfig) {
    let cfg = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    const hadFile = fs.existsSync(configPath);
    if (hadFile) backupFile(configPath);
    // Move top-level web_search = "disabled" into a clean top-level line if not already present,
    // and configure features via [features] and [features.multi_agent_v2] sections.
    cfg = removeMarkedBlock(cfg, CONFIG_MARKER_START, CONFIG_MARKER_END);
    // Strip a top-level web_search line if it exists (we will write our own in top-level position).
    cfg = cfg.split("\n").filter((l, idx, arr) => {
      const firstTable = arr.findIndex(x => /^\s*\[/.test(x));
      const isTopLevel = firstTable === -1 || idx < firstTable;
      return !(isTopLevel && !l.trim().startsWith("#") && /^web_search\s*=/.test(l.trim()));
    }).join("\n");

    cfg = setSectionEntries(cfg, "features", {
      multi_agent_v2: "true",
      default_mode_request_user_input: "true",
    });
    // Remove multi_agent_v2 = true from [features] and put it in [features.multi_agent_v2] table so
    // max_wait_timeout_ms / default_wait_timeout_ms can coexist without TOML duplicate-key errors.
    cfg = cfg.replace(/\n\s*multi_agent_v2\s*=\s*true/g, "");
    cfg = setSectionEntries(cfg, "features.multi_agent_v2", {
      enabled: "true",
      max_wait_timeout_ms: "900000",
      default_wait_timeout_ms: "300000",
    });

    // Insert top-level web_search = "disabled" before the first table header.
    const firstTableMatch = /^\s*\[/m.exec(cfg);
    if (firstTableMatch) {
      const idx = firstTableMatch.index;
      cfg = cfg.slice(0, idx).trimEnd() + `\nweb_search = "disabled"\n\n` + cfg.slice(idx).trimStart();
    } else {
      cfg = `web_search = "disabled"\n\n` + cfg.trimStart();
    }
    fs.writeFileSync(configPath, cfg.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
    console.log(`Updated ${configPath} (web_search="disabled", multi_agent_v2 enabled, default_mode_request_user_input=true, max_wait_timeout_ms=900000)`);
  }

  // 5. Register plugin with Codex CLI (so skills + plugin MCP entry are loaded globally).
  const pluginRes = runCodexPluginInstall(codexHome, opts.marketplaceName || "codex-web-enhanced");
  if (pluginRes.ok) {
    console.log(`Plugin registered: codex-web-enhanced@${pluginRes.marketplace}`);
  } else {
    console.warn(`Could not auto-run codex plugin commands (${pluginRes.reason}).`);
    console.warn(`Run manually:\n  codex plugin marketplace add <path-to-codex-web-enhanced>\n  codex plugin add codex-web-enhanced@codex-web-enhanced`);
  }

  const targetConfig = path.join(codexHome, "web-search-enhanced.json");
  if (!fs.existsSync(targetConfig)) {
    const example = path.join(ROOT, "config", "web-search-enhanced.example.json");
    if (fs.existsSync(example)) {
      fs.copyFileSync(example, targetConfig);
      fs.chmodSync(targetConfig, 0o600);
      console.log(`Created starter config at ${targetConfig} (zero-config Exa MCP + DuckDuckGo work out of the box; add API keys for more providers).`);
    }
  }

  console.log("\nDone! Restart Codex CLI (or open a new session) to load roles, AGENTS.md and MCP tools.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROLES = [
  {
    name: "websearcher",
    description: "Fast web fact retrieval: look up or verify specific facts, versions, prices, dates, people, events, and list or display sourced items. Reports what sources say; never constructs conclusions.",
    effort: "low",
    allowedTools: ["web_search", "get_search_content"],
    nicknameCandidates: ["Searcher", "Scout", "Lookup"],
  },
  {
    name: "websearcher_deep",
    description: "Deep iterative web research on ONE object or topic: vertical-style digging, round-by-round query refinement, aggregating what each round turns up into a corroborated profile. Does not survey a whole field.",
    effort: "high",
    allowedTools: ["web_search", "get_search_content", "fetch_content"],
    nicknameCandidates: ["DeepDiver", "Analyst", "Investigator"],
  },
  {
    name: "websearcher_max",
    description: "Deep multi-source web research for the most complex tasks needing BOTH broad source coverage AND deep comparative synthesis (surveys, field overviews, conflicting-account adjudication across providers). Spawned only on the user's explicit request. Returns confidence-ranked conclusions with conflicts flagged and every claim cited.",
    effort: "xhigh",
    allowedTools: ["web_search_enhanced", "web_search", "get_search_content", "fetch_content", "source_check"],
    nicknameCandidates: ["ResearchLead", "Synthesist", "Surveyor"],
  },
];

function tomlString(value) {
  return JSON.stringify(value);
}

function tomlMultiline(value) {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"""/g, '\\"\\"\\"')
    .replace(/\r/g, "");
  return `"""\n${escaped}"""`;
}

export function renderRoleToml(role, promptText, options = {}) {
  const lines = [
    `name = ${tomlString(role.name)}`,
    `description = ${tomlString(role.description)}`,
    `nickname_candidates = [${role.nicknameCandidates.map(tomlString).join(", ")}]`,
    `web_search = "disabled"`,
    `approval_policy = "never"`,
    `sandbox_mode = ${tomlString(options.sandboxMode || "read-only")}`,
  ];
  if (options.model) lines.push(`model = ${tomlString(options.model)}`);
  if (options.reasoningEffort !== false) lines.push(`model_reasoning_effort = ${tomlString(role.effort)}`);
  lines.push(`developer_instructions = ${tomlMultiline(promptText.trim())}`);
  if (options.mcpLauncherPath) {
    lines.push("");
    lines.push("[mcp_servers.web_enhanced]");
    lines.push(`command = "node"`);
    lines.push(`args = [${tomlString(options.mcpLauncherPath)}]`);
    lines.push(`enabled_tools = [${role.allowedTools.map(tomlString).join(", ")}]`);
    lines.push(`startup_timeout_sec = 60`);
    lines.push(`tool_timeout_sec = 600`);
  }
  return lines.join("\n") + "\n";
}

export function buildRoles(options = {}) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return ROLES.map((role) => {
    const prompt = fs.readFileSync(path.join(root, "roles", "prompts", `${role.name}.md`), "utf8");
    return { name: role.name, content: renderRoleToml(role, prompt, options), role };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const { name, content } of buildRoles()) {
    fs.writeFileSync(path.join(root, "roles", `${name}.toml`), content);
  }
  console.log("Generated 3 role TOML files in roles/");
}

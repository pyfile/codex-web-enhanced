---
name: web-search
description: Route fresh web lookups, fact verification, and deep web research to the websearcher, websearcher_deep, or websearcher_max subagents via web-enhanced MCP tools instead of calling search tools directly.
---

# Web Search Routing (Codex Web Enhanced)

Use this skill whenever a task needs current or external web information.

## Rules

1. Delegate fresh web lookups from the root agent. Do not call `web_search`, `web_search_enhanced`, `fetch_content`, or `source_check` directly for finding facts online.
2. Spawn subagents with `spawn_agent` (`fork_turns: "none"`, self-contained `message`, `agent_type` set to the role name):
   - `websearcher`: discrete facts, versions, prices, dates, claim verification, news/source lists. Only has `web_search` and `get_search_content`.
   - `websearcher_deep`: single-topic deep iterative digging (one product, incident, technology, or one element of a multi-element request). Has `web_search`, `get_search_content`, `fetch_content`.
   - `websearcher_max`: broad coverage AND deep comparative synthesis. Only when the user explicitly requests it. Has all 5 tools including `web_search_enhanced`.
3. Multi-element deep requests: split into 2-5 independent elements and spawn `websearcher_deep` for each in parallel, then merge by URL and claim yourself. If more than 5 elements (6+), ask the user first via `request_user_input` (or plain text if unavailable): either run N parallel `websearcher_deep` agents, or run one serial `websearcher_max` with explicit user authorization.
4. Keep `websearcher_max` strictly serial (never spawn two concurrently). A `wait_agent` timeout only ends the wait, not the subagent: call `wait_agent` again until the `websearcher_max` (or `websearcher_deep`) finishes. Never answer from a timed-out partial run.
5. Report answers with source URLs and confidence levels from the subagent reports. Never invent URLs or facts not returned by sources.

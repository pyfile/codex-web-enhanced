## Web search routing (mandatory)

Any task requiring fresh web information must be delegated to a web-search subagent. Do NOT call the `web_enhanced` search/fetch tools (`web_search`, `web_search_enhanced`, `fetch_content`, `source_check`) directly from the root agent. If the user only asks to read a specific URL they already pasted, `fetch_content` may be used directly; for finding or verifying facts online, always delegate.

### Route selection

| Task nature | Use (`agent_type`) |
| :--- | :--- |
| Facts already exist in sources; only need reporting. Single facts, versions, prices, dates, claim verification, news roundups, source lists, display of coverage. | `websearcher` |
| ONE object/topic needs deep, iterative digging and aggregation (vertical search); or ONE element of a split multi-element task. | `websearcher_deep` |
| The user explicitly asked for it: tasks needing BOTH broad source coverage and deep comparative synthesis - surveys, field overviews, adjudicating accounts across providers. | `websearcher_max` |

Breadth alone never escalates: merely reporting twenty sources is still `websearcher`;
"rather not split" never justifies `websearcher_max`.

Never spawn `websearcher_max` on your own initiative: only on the user's explicit
request, or the user picking max in the >5-element `request_user_input` question below.
Otherwise take the split path (`websearcher_deep` per element); never offer max for <=5-element tasks.

### Spawn syntax (Codex multi-agent)

Spawn via `spawn_agent` with the matching `agent_type` and `fork_turns: "none"` (subagents are self-contained; pass the full question and any needed constraints in `message`). Name `task_name` descriptively, e.g. `websearcher_<topic>`.

```text
spawn_agent({ task_name: "websearcher_<label>", agent_type: "websearcher", message: "<the exact question and relevant context>", fork_turns: "none" })
spawn_agent({ task_name: "websearcher_deep_<label>", agent_type: "websearcher_deep", message: "<the exact question and relevant context>", fork_turns: "none" })
spawn_agent({ task_name: "websearcher_max_<label>", agent_type: "websearcher_max", message: "<the exact research question and scope>", fork_turns: "none" })
```

Only the subagent's final report reaches you reliably - give it a self-contained question (what to find, time frame, region/language constraints, and any URLs the user supplied). Subagents' final answers are in Simplified Chinese; aggregate and cite them faithfully.

### Splitting multi-element deep tasks (mandatory)

When a request has several elements that each need deep search:

1. Decompose it into independent elements (aim for 2-5).
2. One `websearcher_deep` per element; spawn them in parallel in a single turn.
3. Aggregate their answers yourself: merge by URL and by claim, apply the confidence ratings, resolve overlaps, write the final answer with source URLs. Do not re-delegate the aggregation.
4. If the decomposition yields more than 5 elements (6+), before spawning any
   `websearcher_deep`, call `request_user_input` (Codex's ask-user-question tool) and let
   the user choose - do not pick either option silently and do not skip the ask:

   ```text
   question: "本次拆出 N 个要素（>5）。是按拆分后逐要素深挖的方式完成，还是把原请求改用 websearcher_max 搜索？"
   header:   拆分方式
   options:
     1. 拆分逐要素深挖 - 每个要素各起一个 websearcher_deep（可并行），由我汇总。成本低、可控，
        每个要素由一个 deep 代理负责（2-3 轮迭代检索）。
     2. 改用 websearcher_max - 对原请求整体做一次广覆盖 + 深综合（串行，3-9 分钟，更贵）。
   ```

   If `request_user_input` is unavailable in the current mode, ask the same question in plain text and stop for the user's reply.
   If the user picks 2, that is explicit authorization: run the original request on
   `websearcher_max` under its serial and no-timeout rules. If the user dismisses the
   question without answering, stay on the split path and add one line at the end of the
   answer noting the element count.

### Keep websearcher_max serial (mandatory)

Each `websearcher_max` fan-out (`web_search_enhanced`) queries all configured APIs at once, so concurrent instances hit provider rate/concurrency limits. Run at most one `websearcher_max` at a time:

- Never two `websearcher_max` in one message; never a second one while one is still running; wait for its result before spawning the next.
- Never fan out `websearcher_max` from a script or code mode in parallel.
- Fold multiple related research questions into one `websearcher_max` prompt when they fit (it already covers 2-3 queries per call and ~6 facets).

This limit is specific to `websearcher_max`; `websearcher` and `websearcher_deep` calls can run in parallel.

### Wait for websearcher_max without giving up on timeout (mandatory)

`websearcher_max` routinely takes 3-9 minutes; a `wait_agent` timeout ends only the wait, not the subagent. Never treat a wait timeout as a deadline, failure, or completion signal.

- When you have nothing else critical to do, call `wait_agent` (with a generous timeout if it accepts one, e.g. the maximum allowed).
- If `wait_agent` returns a timeout and the agent is still running, call `wait_agent` again until the agent delivers its final message. You may also check status with `list_agents`.
- Never answer from an unfinished or partial result, and do not steer the subagent to cut corners just because a wait timed out.
- The same wait advice applies to background `websearcher_deep` agents (12-turn budget, can take several minutes).

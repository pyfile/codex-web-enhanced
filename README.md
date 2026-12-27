# codex-web-enhanced

面向 **Codex CLI** 的多提供商 Web 搜索增强插件，通过 MCP 提供搜索与网页抓取工具，配合三级搜索子代理和全局强制路由规则，让子代理利用检索工具获取原始资料并汇总结果，为主代理节省上下文、实现更大范围和更精确的搜索。核心由三部分组成：

1. **5 个搜索/抓取工具（MCP Server）**：`web_search`、`web_search_enhanced`、`source_check`、`fetch_content`、`get_search_content`
   - 9 个搜索提供商：Exa、Tavily、Brave、AnySearch、TinyFish、SerpApi、Firecrawl、DuckDuckGo、Querit。
   - `web_search` 按权重抽样单 provider（带重试与 fallback 路由）；`web_search_enhanced` 全 provider 并发 fan-out。
   - 正文抽取支持 GitHub 仓库（自动 clone 提取 README/文件）与 PR/Issue、本地 PDF 解析（`unpdf` 内联打包，无需外网转换服务）、SSRF 防护、代理配置。
   - **`responseId` 跨进程持久化**：搜索结果（含 snippet）落盘索引到 `~/.codex/web-enhanced/search-index/`，抓取的网页正文缓存到 `~/.codex/web-enhanced/web-search-cache/`。因此搜索子代理返回的 `responseId` 可以被主代理或其他子代理直接读取。
2. **3 个搜索子代理角色（原生 Agent Role TOML）**：
   - `websearcher`（快查）：只开放 `web_search` + `get_search_content`，预算 8 轮，输出精简事实 + 置信度 + 来源。
   - `websearcher_deep`（单主题深挖）：开放 `web_search` + `get_search_content` + `fetch_content`，预算 12 轮，2-3 轮迭代检索 + 观点冲突裁决。
   - `websearcher_max`（广覆盖+深综合）：开放全部 5 个工具（含 `web_search_enhanced` 全平台扇出），预算 16 轮，最多 8 条置信度排序结论；仅在用户明确要求时使用。
   - 角色工具权限通过 Codex 原生 `[mcp_servers.web_enhanced] enabled_tools = [...]` 白名单强制执行（不是靠提示词自觉），并且默认 `sandbox_mode = "read-only"`、禁用原生 `web_search`。
3. **全局强制路由规则**：追加到 `~/.codex/AGENTS.md` 的 `## Web search routing (mandatory)` 标记块。
   - 主代理不直调搜索工具，必须按任务性质 `spawn_agent(agent_type = ...)` 委派。
   - 多要素任务拆分为 2–5 个并行 `websearcher_deep`；超过 5 个要素（6+）先用 `request_user_input` 询问用户。
   - `websearcher_max` 严格串行、只凭用户明确授权触发；`wait_agent` 超时不代表子代理结束，必须继续等待。
   - 插件同时附带 `skills/web-search/SKILL.md`，作为补充路由提示。

---

## 环境要求

- Codex CLI（已在 `0.180.0` 实测验证插件、角色 TOML、`enabled_tools` 白名单与 `multi_agent_v2`）。
- Node.js **>= 20.11**（`node` 在 `PATH` 中可用即可，**安装后无需执行 `npm install`**，因为 `dist/server.mjs` 已内联全部运行时依赖并提交到仓库）。
- 支持子代理（`spawn_agent`）的第三方模型。推荐使用支持 `multi_agent_v2` 的模型（本仓库不绑定 `model` 字段，三个角色默认继承你当前会话的模型）。

---

## 安装方式

### 方式 A：官方插件机制安装 + 子代理配置脚本（推荐）

上传本仓库到 GitHub 后（例如 `你的用户名/codex-web-enhanced`），仓库根目录已包含：

- `.agents/plugins/marketplace.json`（根目录自身就是 marketplace）
- `.codex-plugin/plugin.json` 与 `.mcp.json`

**步骤 1：安装插件（提供 MCP 工具和 Skill）**

```bash
# 直接从 GitHub 安装 marketplace（支持 owner/repo 或完整 Git URL）
codex plugin marketplace add 你的用户名/codex-web-enhanced
codex plugin add codex-web-enhanced@codex-web-enhanced

# 或者先 clone 到本地，再用本地路径安装
# git clone https://github.com/你的用户名/codex-web-enhanced.git
# codex plugin marketplace add ./codex-web-enhanced
# codex plugin add codex-web-enhanced@codex-web-enhanced
```

用 `codex mcp list` 检查，应该能看到 `web_enhanced`（enabled）。

**步骤 2：安装 3 个搜索角色与全局路由规则**

由于 Codex 0.180.0 的原生角色目录（`~/.codex/agents/*.toml`）和全局 `AGENTS.md` 不会由插件包自动写入，本仓库提供了一个零依赖的安装脚本（**执行前自动备份你的 `config.toml`、`AGENTS.md` 和同名角色文件为 `*.bak.cwe-<时间戳>`**）：

```bash
git clone https://github.com/你的用户名/codex-web-enhanced.git
cd codex-web-enhanced

node scripts/setup.mjs
```

脚本做了什么（全部幂等，可重复执行）：
- 把 `dist/server.mjs` 和稳定启动器复制到 `~/.codex/web-enhanced/`，避免角色里写死版本号缓存目录导致升级后失效。
- 在 `~/.codex/agents/` 下生成 `websearcher.toml`、`websearcher_deep.toml`、`websearcher_max.toml`（含 `enabled_tools` 工具白名单和稳定启动器路径）。
- 将 `roles/routing-instructions.md` 写入 `~/.codex/AGENTS.md` 的 `<!-- BEGIN codex-web-enhanced routing -->` 标记块中（不会覆盖你原有的 `AGENTS.md` 内容）。
- 修改 `~/.codex/config.toml`：
  - 顶层 `web_search = "disabled"`（关闭 OpenAI 原生托管搜索，避免第三方 provider 报错或模型绕过子代理直调原生工具）
  - 开启 `multi_agent_v2` 与 `default_mode_request_user_input`（`[features.multi_agent_v2]` 表含 `enabled = true`、`max_wait_timeout_ms = 900000`（15 分钟））
- 再次确保 `codex plugin marketplace add` + `codex plugin add` 已执行。
- 若 `~/.codex/web-search-enhanced.json` 不存在，从 `config/web-search-enhanced.example.json` 复制一份初始配置。

> 注意：执行完脚本后请**重启 Codex CLI 会话**，让新的 `AGENTS.md`、`config.toml` 和 `~/.codex/agents/*.toml` 生效。
> 如果你只想保留插件自带的 MCP 工具 + Skill（不想改 `AGENTS.md` 或 `config.toml`），只执行方式 A 的步骤 1 即可。

### 方式 B：不用插件机制，纯 MCP + 子代理（最简单直接）

如果你不想用 `codex plugin`，也可以用纯 MCP 方式挂载（MCP 工具功能完全一样，只是不加载插件自带的 Skill）：

```bash
git clone https://github.com/你的用户名/codex-web-enhanced.git
cd codex-web-enhanced
# 若你 clone 后修改了 src/，先 npm install && npm run build；不改则直接用仓库自带的 dist/server.mjs
node scripts/setup.mjs --no-config
codex mcp add web_enhanced -- node "$PWD/dist/server.mjs"
```

注意：`--no-config` 不会帮你开启 `multi_agent_v2`，请在 `~/.codex/config.toml` 自行确保：

```toml
web_search = "disabled"

[features]
default_mode_request_user_input = true

[features.multi_agent_v2]
enabled = true
max_wait_timeout_ms = 900000
default_wait_timeout_ms = 300000
```

---

## 搜索 API Key 配置

本插件只读取 Codex 自身的配置目录。配置文件路径查找顺序（命中即停止）：

1. 环境变量 `CODEX_WEB_ENHANCED_CONFIG` 指定的完整文件路径。
2. 环境变量 `CODEX_WEB_ENHANCED_CONFIG_DIR` 指定的目录下的 `web-search-enhanced.json`。
3. **`$CODEX_HOME/web-search-enhanced.json`**（默认 **`~/.codex/web-search-enhanced.json`**）。

若上述路径均不存在，则使用默认零配置源，默认配置文件位置为 `~/.codex/web-search-enhanced.json`。

配置文件为 JSON 格式，所有字段均可选。常用写法示例：

**基础示例（加权随机选择 provider）：**
```json
{
  "provider": [["exa", 60], ["brave", 30], ["tavily", 10]],
  "retry": 2,
  "exaApiKey": "exa-...",
  "braveApiKey": "BSA...",
  "tavilyApiKey": "tvly-..."
}
```

**完整字段示例：**
```json
{
  "provider": "auto",
  "retry": 2,
  "exaApiKey": "",
  "tavilyApiKey": "",
  "braveApiKey": "",
  "serpapiApiKey": "",
  "firecrawlApiKey": "",
  "tinyfishApiKey": "",
  "anysearchApiKey": "",
  "queritApiKey": "",
  "searchRouting": {
    "providers": ["exa", "brave", "tavily", "duckduckgo"],
    "fallbackOn": ["transient", "quota", "network"]
  },
  "fetchRouting": {
    "providers": ["http", "firecrawl"],
    "allowRemoteHostedProviders": false
  },
  "fetch": {
    "defaultMode": "readable",
    "allowedModes": ["readable", "raw"]
  },
  "webSearch": {
    "enabled": true,
    "allowedProviders": ["exa", "tavily", "brave", "duckduckgo"]
  },
  "maxInlineContentChars": 30000,
  "proxy": "http://127.0.0.1:7890"
}
```

常用字段说明：
- `provider`：搜索提供商。支持 `"auto"`、指定名称如 `"exa"`、非空数组同时搜索多个如 `["exa", "brave"]`，或加权列表 `[["exa", 60], ["brave", 30]]`（每次按权重抽样一个 provider）。可选提供商：`exa`、`tavily`、`brave`、`anysearch`、`tinyfish`、`serpapi`、`firecrawl`、`duckduckgo`、`querit`。
- `retry`：`web_search` 单次调用的最大尝试次数（每次重试会重新抽样权重 provider），配合 `searchRouting` 作为兜底。
- 各 provider 的 `*ApiKey`：对应平台的 API Key。也可以用环境变量传入：`EXA_API_KEY`、`BRAVE_API_KEY`、`TAVILY_API_KEY`、`FIRECRAWL_API_KEY`、`TINYFISH_API_KEY`、`SERPAPI_KEY`、`ANYSEARCH_API_KEY`、`QUERIT_API_KEY`。
- `searchRouting`：提供商轮转与兜底策略。`providers` 为按序尝试的 provider 列表；`fallbackOn` 为触发切换的错误类型（`transient`、`quota`、`network`、`invalid-response`、`unsupported`）。
- `fetchRouting`：网页抓取通道顺序，支持 `http`、`firecrawl`、`tinyfish`、`querit`；`allowRemoteHostedProviders` 控制第三方远程抓取是否处理非目标站页面。
- `fetch.defaultMode` / `fetch.allowedModes`：抓取模式，仅支持 `"readable"`（提取可读 Markdown 正文，PDF 直接返回解析正文）和 `"raw"`（直接 HTTP 原始文本体）。
- `webSearch.allowedProviders`：允许使用的搜索 provider 白名单。
- `maxInlineContentChars`：单次返回的最大正文字符数（默认 30000），超出部分可通过 `get_search_content` 分页读取。
- `proxy`：出站请求代理（`http://`、`socks5h://` 等），也可在每次工具调用时通过 `proxy` 参数单独指定。


- **零配置可用**：不配任何 key 时，Exa（零配置公共 MCP 端点）和 DuckDuckGo 默认可用（具体可用性受网络环境影响）。
- 支持的环境变量：`EXA_API_KEY`、`BRAVE_API_KEY`、`TAVILY_API_KEY`、`FIRECRAWL_API_KEY`、`TINYFISH_API_KEY`、`SERPAPI_KEY`、`ANYSEARCH_API_KEY`、`QUERIT_API_KEY`。
- **`fetch_content` 的两种模式**：`readable`（默认，提取可读 Markdown 正文，PDF 直接返回解析出的正文）和 `raw`（直接 HTTP 原始文本体）。子代理拿到页面正文后在自身会话中完成跨源比对与综合；若需要定位长页面中的特定内容，使用 `get_search_content` 的 `findText` 参数精准查找段落，或分页 `offset`/`limit` 读取。

---

## 自定义模型、推理档位与沙箱

生成角色时默认**不写 `model` 字段**（继承主代理当前模型，最不容易因模型名不存在而报错），并写入 `model_reasoning_effort = "low" / "high" / "xhigh"`。

如果你希望三个角色固定使用某个模型或关闭推理档位字段，可以重新运行：

```bash
# 指定角色专用模型（换成你 provider 中真实存在的模型名）
node scripts/setup.mjs --model "你的模型ID"

# 如果你的第三方 provider 不支持 low/high/xhigh 档位，关闭该字段
node scripts/setup.mjs --no-reasoning-effort
```

其他选项：`node scripts/setup.mjs --help`。

---

## 卸载

```bash
# 卸载脚本写入的角色、AGENTS.md 路由块、稳定副本和托管的 config.toml 项（保留备份与 web-search-enhanced.json）
node scripts/setup.mjs --uninstall

# 卸载 Codex 插件
codex plugin remove codex-web-enhanced@codex-web-enhanced
codex plugin marketplace remove codex-web-enhanced
```

---

## 开发与修改源码

```bash
npm install
npm run build     # 重新生成自包含的 dist/server.mjs（修改 src/ 后必须执行并一并提交）
npm run roles     # 重新生成仓库默认的 roles/*.toml
```

目录结构：

- `src/`：核心搜索与抓取引擎模块，外加 `server.ts`（MCP stdio JSON-RPC 服务）、`tools.ts`（5 个工具的纯逻辑实现）。
- `roles/`：默认角色 TOML、`prompts/`（从原 `websearcher*.md` 迁移的角色指令）与 `routing-instructions.md`（Codex 版路由规则）。
- `scripts/setup.mjs`：幂等安装/卸载脚本。
- `scripts/launcher.mjs`：稳定 MCP 启动器，优先运行 `~/.codex/web-enhanced/server.mjs`，兜底查找最新插件缓存版本。
- `dist/server.mjs`：已提交的单文件 bundle，确保安装即用。

## License

MIT，见 [LICENSE](./LICENSE)。

# codex-web-enhanced

面向 **Codex CLI** 的多提供商 Web 搜索与内容抓取插件，只通过 MCP 提供检索与网页提取工具。插件只负责工具部分，不安装任何子代理角色、不修改 `AGENTS.md`、不强制开启多代理特性；你可以让主代理直接调用这些工具，也可以在自定义子代理中按需挂载和限制它们。

## 提供的工具（MCP Server：`web_enhanced`）

- `web_search`：通用搜索。支持单 `query` 或多 `queries`（最多 3 个并发），按配置的权重抽样单个 provider（带重试与 fallback 路由），或通过路由列表搜索。
- `web_search_enhanced`：全 provider 并发 fan-out，返回各 provider 的结果与来源。
- `source_check`：对指定说法进行来源核查。
- `fetch_content`：抓取指定 URL 正文。支持 `readable`（默认，提取 Markdown 正文；PDF 直接返回解析正文）和 `raw`（原始 HTTP 文本体）两种模式，支持 GitHub 仓库（自动提取 README/文件）与 PR/Issue 链接。
- `get_search_content`：按 `responseId` 分页读取已缓存的搜索结果或抓取正文，支持 `queryIndex`（多查询索引）、`offset`/`limit` 分页和 `findText` 关键词定位。

**核心特性：**

- **9 个搜索提供商**：Exa、Tavily、Brave、AnySearch、TinyFish、SerpApi、Firecrawl、DuckDuckGo、Querit。
- **本地 PDF 解析**：`unpdf` 内联打包在 `dist/server.mjs` 中，安装后无需 `npm install` 即可运行。
- **安全防护与代理**：内置 SSRF 防护与出站代理支持。
- **`responseId` 跨进程持久化**：搜索结果（含 snippet）落盘索引到 `~/.codex/web-enhanced/search-index/`，抓取的网页正文缓存到 `~/.codex/web-enhanced/web-search-cache/`。不同会话或不同调用方拿到 `responseId` 后都可以读取对应内容。

---

## 环境要求

- Codex CLI（支持插件机制与 MCP 的版本；已在 `0.180.0` 验证）。
- Node.js **>= 20.11**（`node` 在 `PATH` 中可用即可）。

---

## 安装方式

### 方式 A：Codex 官方插件机制（推荐）

上传本仓库到 GitHub 后，仓库根目录已包含 `.agents/plugins/marketplace.json`、`.codex-plugin/plugin.json` 和 `.mcp.json`，直接安装即可：

```bash
# 使用你的 GitHub owner/repo 或完整 Git URL
codex plugin marketplace add <owner>/codex-web-enhanced
codex plugin add codex-web-enhanced@codex-web-enhanced
```

或者 clone 到本地后通过本地路径安装：

```bash
git clone https://github.com/<owner>/codex-web-enhanced.git
codex plugin marketplace add ./codex-web-enhanced
codex plugin add codex-web-enhanced@codex-web-enhanced
```

安装后重启 Codex CLI 会话。插件只加载一个 MCP Server `web_enhanced`，提供上述 5 个工具（工具名通常显示为 `mcp__web_enhanced__web_search` 等，具体前缀以当前会话工具列表为准）。不附带任何 Skill、子代理角色或系统提示词。可运行 `codex mcp list` 确认 `web_enhanced` 为启用状态。

### 方式 B：不使用插件机制，作为纯 MCP Server 挂载

如果你不想走 `codex plugin`，也可以直接把本仓库当作标准 MCP Server 挂载到 `~/.codex/config.toml`（提供的工具完全相同）：

```bash
git clone https://github.com/<owner>/codex-web-enhanced.git
# 仓库已自带构建好的 dist/server.mjs，无需 npm install
```

然后在 `~/.codex/config.toml` 中添加：

```toml
[mcp_servers.web_enhanced]
command = "node"
args = ["/path/to/codex-web-enhanced/dist/server.mjs"]
startup_timeout_sec = 60
tool_timeout_sec = 600
```

### 关闭 Codex 内置原生搜索（可选）

如果你使用第三方模型 provider，原生托管搜索 `web_search` 可能报错。可以在 `~/.codex/config.toml` **顶层**（所有 `[表头]` 之前）设置：

```toml
web_search = "disabled"
```

## 搜索 API Key 配置

本插件只读取 Codex 自身的配置路径，查找顺序如下（命中即停止）：

1. 环境变量 `CODEX_WEB_ENHANCED_CONFIG` 指定的完整文件路径。
2. 环境变量 `CODEX_WEB_ENHANCED_CONFIG_DIR` 指定的目录下的 `web-search-enhanced.json`。
3. **`$CODEX_HOME/web-search-enhanced.json`**（默认 **`~/.codex/web-search-enhanced.json`**）。

若上述路径均不存在，则使用默认零配置源（Exa 公共端点与 DuckDuckGo 默认可用，具体可用性受网络环境影响）。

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
- `fetch.defaultMode` / `fetch.allowedModes`：抓取模式，仅支持 `"readable"` 和 `"raw"`。
- `webSearch.allowedProviders`：允许使用的搜索 provider 白名单。
- `maxInlineContentChars`：单次返回的最大正文字符数（默认 30000），超出部分可通过 `get_search_content` 分页读取。
- `proxy`：出站请求代理（`http://`、`socks5h://` 等），也可在每次工具调用时通过 `proxy` 参数单独指定。

---

## 卸载

```bash
# 方式 A 安装的插件：
codex plugin remove codex-web-enhanced@codex-web-enhanced
codex plugin marketplace remove codex-web-enhanced

# 方式 B 手动配置的 MCP：从 ~/.codex/config.toml 中删除 [mcp_servers.web_enhanced] 段
```

插件不会向 `~/.codex/agents/` 或 `~/.codex/AGENTS.md` 写入任何内容；如果你之前手动放置过相关文件，需自行清理。

---

## 开发与修改源码

```bash
npm install
npm run build     # 重新生成自包含的 dist/server.mjs（修改 src/ 后必须执行并一并提交）
```

目录结构：

- `src/`：核心搜索与抓取引擎模块，`server.ts`（MCP stdio JSON-RPC 服务）与 `tools.ts`（5 个工具的实现）。
- `scripts/build.mjs`：esbuild 打包脚本。
- `dist/server.mjs`：已提交的单文件 bundle，确保安装即用。

## License

MIT，见 [LICENSE](./LICENSE)。

import pLimit from "p-limit";
import { extractContent, fetchAllContent, type ExtractedContent, type ExtractOptions } from "./extract.ts";
import { normalizeFetchContentParams } from "./fetch-params.ts";
import { resolveAuthFetchProfile, type AuthFetchProfile } from "./auth-fetch.ts";
import { findContent, type FindMode } from "./content-find.ts";
import {
	ALL_SEARCH_PROVIDERS,
	assertSearchProviderSelectionAllowed,
	getAllowedSearchProviders,
	normalizeSearchProviderSelection,
	providerLabel,
	RESOLVED_SEARCH_PROVIDERS,
	search,
	type SearchProvider,
	type SearchProviderSelection,
	type ResolvedSearchProvider,
	type ProviderSelectionMode,
} from "./search.ts";
import { parseProviderWeights } from "./search-provider-weights.ts";
import type { SearchResult } from "./search-types.ts";
import { getWebSearchConfigPath, runWithProxy } from "./utils.ts";
import {
	generateId,
	getResult,
	storeFetchedContentResult,
	storeResult,
	type QueryResultData,
	type StoredSearchData,
} from "./storage.ts";
import { parseStringifiedArrays } from "./tool-arguments.ts";
import {
	buildResearchArtifact,
	withClaimAssessment,
	storeResearchArtifact,
	getResearchArtifact,
	type RecencyFilter,
	type ResearchArtifact,
} from "./source-check.ts";

const WEB_SEARCH_CONFIG_PATH = getWebSearchConfigPath();
const SEARCH_QUERY_CONCURRENCY = 3;
const FETCH_MODES = ["readable", "raw"] as const;
type FetchMode = typeof FETCH_MODES[number];
const FETCH_MODE_DESCRIPTIONS: Record<FetchMode, string> = {
	readable: "extract readable content as markdown (including PDF body text)",
	raw: "return the exact textual body using direct HTTP only",
};

const DEFAULT_MAX_INLINE_CONTENT_CHARS = 30_000;
const MIN_INLINE_CONTENT_CHARS = 1_000;
const MAX_INLINE_CONTENT_CHARS = 200_000;

interface WebSearchConfig {
	provider?: unknown;
	searchProvider?: unknown;
	maxInlineContentChars?: unknown;
	fetch?: {
		defaultMode?: unknown;
		allowedModes?: unknown;
	};
	webSearch?: {
		enabled?: boolean;
		allowedProviders?: unknown;
	};
	tools?: Partial<Record<keyof ToolNames, { enabled?: boolean }>>;
	toolNames?: Partial<ToolNames>;
}

type ToolNames = {
	webSearch: string;
	webSearchEnhanced: string;
	sourceCheck: string;
	fetchContent: string;
	getSearchContent: string;
};

const DEFAULT_TOOL_NAMES: ToolNames = {
	webSearch: "web_search",
	webSearchEnhanced: "web_search_enhanced",
	sourceCheck: "source_check",
	fetchContent: "fetch_content",
	getSearchContent: "get_search_content",
};
const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }>;
}

export interface ToolRegistry {
	tools: ToolDefinition[];
	toolNames: ToolNames;
	rawToolNames: ToolNames;
	enabledTools: string[];
}

function textResult(text: string, isError = false): { content: Array<Record<string, unknown>>; isError?: boolean } {
	return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function loadConfig(): WebSearchConfig {
	const { readFileSync, existsSync } = requireFs();
	if (!existsSync(WEB_SEARCH_CONFIG_PATH)) return {};
	return JSON.parse(readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8")) as WebSearchConfig;
}

import { readFileSync, existsSync } from "node:fs";
function requireFs() {
	return { readFileSync, existsSync };
}

function resolveFetchModeConfig(config: WebSearchConfig): { defaultMode: FetchMode; allowedModes: FetchMode[] } {
	const configuredModes = config.fetch?.allowedModes ?? ["readable", "raw"];
	if (!Array.isArray(configuredModes) || configuredModes.length === 0 || configuredModes.some(mode => !FETCH_MODES.includes(mode as FetchMode))) {
		throw new Error(`fetch.allowedModes in ${WEB_SEARCH_CONFIG_PATH} must be a non-empty array containing only "readable" or "raw" ("answer" mode is not supported in Codex; use readable + get_search_content instead)`);
	}
	const allowedModes = configuredModes.filter((m, i, arr) => arr.indexOf(m) === i) as FetchMode[];
	const defaultMode = (config.fetch?.defaultMode as FetchMode | undefined) ?? "readable";
	if (!allowedModes.includes(defaultMode)) {
		throw new Error(`fetch.defaultMode in ${WEB_SEARCH_CONFIG_PATH} must be one of fetch.allowedModes`);
	}
	return { defaultMode, allowedModes };
}

function runSearchQueries<T>(queries: string[], run: (query: string, index: number) => Promise<T>): Promise<T[]> {
	const limit = pLimit(SEARCH_QUERY_CONCURRENCY);
	return Promise.all(queries.map((query, index) => limit(() => run(query, index))));
}

function stringEnum(values: readonly string[], description?: string): Record<string, unknown> {
	return { type: "string", enum: [...values], ...(description ? { description } : {}) };
}

function searchProviderSchema(description: string, allowedProviders: readonly ResolvedSearchProvider[]): Record<string, unknown> {
	return {
		anyOf: [
			stringEnum(["auto", "all", ...allowedProviders]),
			{ type: "array", items: stringEnum([...allowedProviders]), minItems: 1 },
		],
		description,
	};
}

function isToolEnabled(config: WebSearchConfig, key: keyof ToolNames): boolean {
	const override = config.tools?.[key]?.enabled
		?? (key === "webSearchEnhanced" ? config.tools?.webSearch?.enabled : undefined);
	if (typeof override === "boolean") return override;
	return key !== "webSearch" && key !== "webSearchEnhanced" && key !== "sourceCheck" || config.webSearch?.enabled !== false;
}

function joinToolNames(names: string[]): string {
	if (names.length === 0) return "stored content";
	if (names.length === 1) return names[0];
	if (names.length === 2) return `${names[0]} or ${names[1]}`;
	return `${names.slice(0, -1).join(", ")}, or ${names[names.length - 1]}`;
}

function resolveToolNames(config: WebSearchConfig): ToolNames {
	const names = { ...DEFAULT_TOOL_NAMES };
	for (const key of Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>) {
		const value = config.toolNames?.[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || !TOOL_NAME_PATTERN.test(value.trim())) {
			throw new Error(`Invalid toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH}`);
		}
		names[key] = value.trim();
	}
	return names;
}

function normalizeProviderInput(value: unknown, label = "provider"): SearchProviderSelection | undefined {
	if (value === undefined) return undefined;
	return normalizeSearchProviderSelection(value, label);
}

function resolveRequestedProvider(requested: unknown): SearchProviderSelection {
	const normalizedRequested = normalizeProviderInput(requested);
	if (normalizedRequested && normalizedRequested !== "auto") {
		assertSearchProviderSelectionAllowed(normalizedRequested, "Requested provider");
		return normalizedRequested;
	}
	const config = loadConfig();
	const configured = config.searchProvider ?? config.provider;
	if (parseProviderWeights(configured, RESOLVED_SEARCH_PROVIDERS) !== null) return "auto";
	const provider = normalizeProviderInput(configured, `provider in ${WEB_SEARCH_CONFIG_PATH}`) ?? "auto";
	assertSearchProviderSelectionAllowed(provider, `configured provider in ${WEB_SEARCH_CONFIG_PATH}`);
	return provider;
}

function toReportedProvider(provider: SearchProviderSelection): SearchProvider | undefined {
	if (Array.isArray(provider)) return "all";
	return provider === "auto" ? undefined : provider;
}

function normalizeRecencyFilter(value: unknown): RecencyFilter | undefined {
	return value === "day" || value === "week" || value === "month" || value === "year" ? value : undefined;
}

function normalizeQueryList(queryList: unknown[]): string[] {
	const normalized: string[] = [];
	for (const query of queryList) {
		if (typeof query !== "string") continue;
		const trimmed = query.trim();
		if (trimmed.length > 0) normalized.push(trimmed);
	}
	return normalized;
}

function expandQueryString(query: unknown): string[] {
	if (typeof query !== "string") return [];
	const trimmed = query.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === "string")) {
				return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
			}
		} catch {}
	}
	return [query];
}

function getMaxInlineContentChars(config = loadConfig()): number {
	const value = config.maxInlineContentChars;
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < MIN_INLINE_CONTENT_CHARS) {
		return DEFAULT_MAX_INLINE_CONTENT_CHARS;
	}
	return Math.min(value, MAX_INLINE_CONTENT_CHARS);
}

function stripThumbnails(results: ExtractedContent[]): ExtractedContent[] {
	return results.map(({ thumbnail, ...rest }) => rest);
}

function storeFetchResult(responseId: string, data: StoredSearchData & { type: "fetch"; urls: ExtractedContent[] }, authProfile?: AuthFetchProfile): boolean {
	if (authProfile?.cache === "off") return false;
	storeFetchedContentResult(responseId, data);
	return true;
}

function initialContentSlice(content: string, maxChars: number) {
	let endOffset = Math.min(content.length, maxChars);
	if (endOffset < content.length) {
		const lineBreak = content.lastIndexOf("\n", endOffset);
		if (lineBreak >= Math.floor(maxChars * 0.8)) endOffset = lineBreak + 1;
	}
	const text = content.slice(0, endOffset);
	return {
		text,
		endOffset,
		totalBytes: Buffer.byteLength(content),
		totalLines: content.length === 0 ? 0 : content.split("\n").length,
		shownBytes: Buffer.byteLength(text),
		shownLines: text.length === 0 ? 0 : text.split("\n").length,
	};
}

function normalizeFindQueries(value: string | string[]): string[] {
	const queries = (Array.isArray(value) ? value : [value]).map(query => query.trim()).filter(Boolean);
	if (queries.length === 0) throw new Error("findText must contain at least one non-empty string");
	return queries;
}

function normalizeFindMode(value: unknown): FindMode | undefined {
	if (value === undefined) return undefined;
	if (value === "exact" || value === "case-insensitive" || value === "fuzzy") return value;
	throw new Error('findMode must be "exact", "case-insensitive", or "fuzzy"');
}

function formatInputValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}

function formatSearchSummary(results: SearchResult[], answer: string): string {
	if (results.length === 0) {
		return answer ? `${answer}\n\n---\n\n**Sources:**\nNo sources returned.` : "No results found.";
	}
	let output = answer ? `${answer}\n\n---\n\n**Sources:**\n` : "";
	output += results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n");
	return output;
}

function formatSourceCheckResult(artifact: ResearchArtifact, getSearchContentTool: string | null): string {
	const assessment = artifact.claims?.[0];
	const lines = [`# Source check: ${artifact.query}`, ""];
	if (assessment) {
		lines.push(`**Status:** ${assessment.status} (confidence ${assessment.confidence.toFixed(2)})`);
		lines.push(`**Rationale:** ${assessment.rationale}`);
		if (assessment.supporting_passages.length > 0) lines.push(`**Supporting passages:** ${assessment.supporting_passages.join(", ")}`);
		if (assessment.contradicting_passages.length > 0) lines.push(`**Contradicting passages:** ${assessment.contradicting_passages.join(", ")}`);
		lines.push("");
	}
	if (artifact.sources.length > 0) {
		lines.push("## Sources");
		for (const source of artifact.sources) lines.push(`${source.rank}. [${source.quality}] ${source.title}\n   ${source.url}`);
		lines.push("");
	}
	if (artifact.errors?.length) lines.push(`Search errors: ${artifact.errors.map((entry) => `${entry.query}: ${entry.error}`).join("; ")}`);
	lines.push(getSearchContentTool
		? `Artifact responseId: ${artifact.id} (retrievable via ${getSearchContentTool}).`
		: `Artifact responseId: ${artifact.id}. Content retrieval is not registered.`);
	return lines.join("\n");
}

function hasFullInlineCoverage(urls: string[], inlineContent: ExtractedContent[] | undefined): boolean {
	if (!inlineContent || inlineContent.length === 0) return false;
	const coveredUrls = new Set(inlineContent.map(c => c.url));
	return urls.every(url => coveredUrls.has(url));
}

function formatFullResults(queryData: QueryResultData): string {
	let output = `## Results for: "${queryData.query}"\n\n`;
	const providers = queryData.providers ?? (queryData.provider ? [queryData.provider] : []);
	if (providers.length > 0) output += `**Provider${providers.length === 1 ? "" : "s"}:** ${providers.join(", ")}\n\n`;
	if (queryData.answer) output += `${queryData.answer}\n\n---\n\n`;
	for (const r of queryData.results) {
		output += `### ${r.title}\n${r.url}${r.snippet ? `\n\n${r.snippet}` : ""}\n\n`;
	}
	return output;
}

function boundSearchPresentation(text: string, guidance: string, truncationGuidance: string, maxChars: number) {
	const fullText = `${text}${guidance}`;
	if (fullText.length <= maxChars) {
		return { text: fullText, truncated: false, originalChars: text.length, returnedChars: text.length, omittedChars: 0 };
	}
	const marker = `\n\n---\n[Output truncated.]${truncationGuidance}`;
	const prefixLength = Math.max(0, maxChars - marker.length);
	const bounded = `${text.slice(0, prefixLength)}${marker}`;
	return {
		text: bounded,
		truncated: true,
		originalChars: text.length,
		returnedChars: prefixLength,
		omittedChars: text.length - prefixLength,
	};
}

function isAbortError(err: unknown): boolean {
	return (err instanceof Error ? err.message : String(err)).toLowerCase().includes("abort");
}

function withRegisteredFetchOptions(options: ExtractOptions | undefined, toolNames: ExtractOptions["toolNames"], proxy?: string): ExtractOptions {
	return { ...(options ?? {}), toolNames, ...(proxy !== undefined ? { proxy } : {}) };
}

const strProp = (description: string) => ({ type: "string", description });
const intProp = (description: string, min = 1, max?: number) => ({ type: "integer", minimum: min, ...(max !== undefined ? { maximum: max } : {}), description });
const strArrProp = (description: string) => ({ type: "array", items: { type: "string" }, description });

export function buildToolRegistry(): ToolRegistry {
	const initConfig = loadConfig();
	const fetchModeConfig = resolveFetchModeConfig(initConfig);
	const allowedSearchProviders = initConfig.webSearch?.allowedProviders === undefined ? RESOLVED_SEARCH_PROVIDERS : getAllowedSearchProviders();
	const allEligibleProviders = allowedSearchProviders.filter(provider => ALL_SEARCH_PROVIDERS.includes(provider));
	const allExcludedProviders = allowedSearchProviders.filter(provider => !ALL_SEARCH_PROVIDERS.includes(provider));
	const allPolicyDescription = allEligibleProviders.length === 0
		? "all has no eligible allowed providers"
		: allExcludedProviders.length > 0
			? `all searches eligible allowed providers (${allEligibleProviders.map(providerLabel).join(", ")}); explicit-only allowed providers remain excluded`
			: "all searches every eligible allowed provider";

	const rawToolNames = resolveToolNames(initConfig);
	const enabledFlags = {
		webSearch: isToolEnabled(initConfig, "webSearch"),
		webSearchEnhanced: isToolEnabled(initConfig, "webSearchEnhanced"),
		sourceCheck: isToolEnabled(initConfig, "sourceCheck"),
		fetchContent: isToolEnabled(initConfig, "fetchContent"),
		getSearchContent: isToolEnabled(initConfig, "getSearchContent"),
	};
	const getSearchContentEnabled = enabledFlags.getSearchContent;
	const toolNames: ToolNames = { ...rawToolNames };
	const registeredToolNames = {
		...(enabledFlags.webSearch ? { webSearch: rawToolNames.webSearch } : {}),
		...(enabledFlags.fetchContent ? { fetchContent: rawToolNames.fetchContent } : {}),
	};
	const storedContentSources = joinToolNames([
		...(enabledFlags.webSearch ? [rawToolNames.webSearch] : []),
		...(enabledFlags.webSearchEnhanced ? [rawToolNames.webSearchEnhanced] : []),
		...(enabledFlags.sourceCheck ? [rawToolNames.sourceCheck] : []),
		...(enabledFlags.fetchContent ? [rawToolNames.fetchContent] : []),
	]);
	const fetchContentStorageNote = getSearchContentEnabled
		? `Full original content is stored for retrieval with ${rawToolNames.getSearchContent}.`
		: "Full original content is stored internally, but the retrieval tool is not registered.";
	const fetchModeDescription = fetchModeConfig.allowedModes
		.map(mode => `${mode}${mode === fetchModeConfig.defaultMode ? " (default)" : ""}: ${FETCH_MODE_DESCRIPTIONS[mode]}`)
		.join("; ");

	const pendingFetches = new Map<string, Promise<void>>();

	function startBackgroundFetch(urls: string[], proxy?: string): string | null {
		if (urls.length === 0) return null;
		const fetchId = generateId();
		const controller = new AbortController();
		const task = runWithProxy(proxy, () => fetchAllContent(urls, controller.signal, withRegisteredFetchOptions(undefined, registeredToolNames, proxy)))
			.then((fetched) => {
				storeFetchedContentResult(fetchId, { id: fetchId, type: "fetch", timestamp: Date.now(), urls: stripThumbnails(fetched) });
			})
			.catch((err) => {
				storeResult(fetchId, { id: fetchId, type: "fetch", timestamp: Date.now(), urls: [{ url: urls[0], title: "", content: "", error: err instanceof Error ? err.message : String(err) }] });
			})
			.finally(() => { pendingFetches.delete(fetchId); });
		pendingFetches.set(fetchId, task);
		return fetchId;
	}

	function storeAndPublishSearch(results: QueryResultData[]): string {
		const id = generateId();
		storeResult(id, { id, type: "search", timestamp: Date.now(), queries: results });
		return id;
	}

	function buildSearchReturn(opts: {
		queryList: string[];
		results: QueryResultData[];
		urls: string[];
		includeContent: boolean;
		inlineContent?: ExtractedContent[];
		proxy?: string;
	}) {
		const sc = opts.results.filter(r => !r.error).length;
		const tr = opts.results.reduce((sum, r) => sum + r.results.length, 0);
		const maxInlineContentChars = getMaxInlineContentChars(initConfig);
		let output = "";
		const providerNames = opts.results.map(result => {
			const providers = result.providers ?? (result.provider ? [result.provider] : []);
			return providers.join(", ") || "unknown";
		});
		output += opts.results.length === 1
			? `**Provider:** ${providerNames[0]}\n\n`
			: `**Providers used:** ${providerNames.map((name, index) => `Query ${index + 1}: ${name}`).join("; ")}\n\n`;
		for (const { query, answer, results, error } of opts.results) {
			if (opts.queryList.length > 1) output += `## Query: "${query}"\n\n`;
			if (error) output += `Error: ${error}\n\n`;
			else output += formatSearchSummary(results, answer) + "\n\n";
		}

		const hasInlineReady = hasFullInlineCoverage(opts.urls, opts.inlineContent);
		let fetchId: string | null = null;
		if (hasInlineReady && opts.inlineContent) {
			fetchId = generateId();
			storeFetchedContentResult(fetchId, { id: fetchId, type: "fetch", timestamp: Date.now(), urls: stripThumbnails(opts.inlineContent) });
		} else if (opts.includeContent) {
			fetchId = startBackgroundFetch(opts.urls, opts.proxy);
		}

		const searchId = storeAndPublishSearch(opts.results);
		const forTruncation = `${searchId}`;
		const maxGuidanceLength = 300;
		const unboundedPresentation = `${output}`;
		const buildGuidance = (forTruncationOnly: boolean) => {
			let value = "\n";
			if (forTruncationOnly) {
				if (fetchId && pendingFetches.has(fetchId)) {
					value += `Background content fetch is running as responseId "${fetchId}" (may still be in progress). `;
				} else if (fetchId) {
					value += `Full fetched page content is stored as responseId "${fetchId}". `;
					if (getSearchContentEnabled) {
						value += `Use ${toolNames.getSearchContent}({ responseId: "${fetchId}", urlIndex: 0, offset: 0, limit: ${maxInlineContentChars} }) to retrieve the first bounded page.`;
					}
				}
			}
			if (getSearchContentEnabled || forTruncation) {
				value += `\n---\nFull search results (including snippets) are stored as responseId "${forTruncation}". `;
				if (getSearchContentEnabled) {
					value += `Use ${toolNames.getSearchContent}({ responseId: "${forTruncation}", queryIndex: 0, offset: 0, limit: ${maxInlineContentChars} }) to retrieve snippets and full results for query 0${opts.results.length > 1 ? `; repeat with queryIndex 1 through ${opts.results.length - 1}` : ""}.`;
				}
			}
			void maxGuidanceLength;
			return value;
		};
		const presentation = boundSearchPresentation(unboundedPresentation, buildGuidance(false), buildGuidance(true), maxInlineContentChars);
		return { text: presentation.text, responseId: searchId };
	}

	function createWebSearchDefinition(mode: ProviderSelectionMode): ToolDefinition {
		const enhanced = mode === "enhanced";
		return {
			name: enhanced ? rawToolNames.webSearchEnhanced : rawToolNames.webSearch,
			description: enhanced
				? `Search the web with every provider in the configured provider list at once, using ${allowedSearchProviders.map(providerLabel).join(", ")}. Returns bounded source-linked search results or provider answers, identifies the providers used, and stores full results for retrieval by responseId. For comprehensive research, prefer queries (plural) with 2-4 varied angles over a single query. This costs one search per provider, so prefer ${rawToolNames.webSearch} for routine lookups.`
				: `Search the web with ${allowedSearchProviders.map(providerLabel).join(", ")}. With a weighted provider list configured, each call samples one provider with probability weight/Σweight; otherwise the configured provider (or auto) is used. Returns bounded source-linked search results or provider answers, identifies the provider used, and stores full results for retrieval by responseId. For comprehensive research, prefer queries (plural) with 2-4 varied angles over a single query. Use ${rawToolNames.webSearchEnhanced} to query every configured provider at once.`,
			inputSchema: {
				type: "object",
				properties: {
					query: strProp("Single search query. For research tasks, prefer 'queries' with multiple varied angles instead."),
					queries: strArrProp("Multiple queries searched concurrently (up to three at a time), each returning source-linked search results or a provider answer. Vary phrasing, scope, and angle across 2-4 queries."),
					numResults: intProp("Results per query (default: 5, max: 20)", 1, 20),
					includeContent: { type: "boolean", description: "Fetch full page content in the background (retrievable later via responseId fetchId)" },
					recencyFilter: stringEnum(["day", "week", "month", "year"], "Filter by recency"),
					domainFilter: strArrProp("Limit to domains (prefix with - to exclude)"),
					provider: searchProviderSchema(`Search provider or non-empty list of allowed providers to search simultaneously; ${allPolicyDescription}; omit this field to use the configured provider, or use auto when none is configured`, allowedSearchProviders),
					proxy: strProp("http(s) or socks proxy URL used for outbound requests in this call. Empty string forces direct access."),
				},
			},
			async execute(rawArgs, signal) {
				const params = parseStringifiedArrays(rawArgs ?? {}, ["provider", "queries", "domainFilter"]) as Record<string, unknown>;
				return runWithProxy(typeof params.proxy === "string" ? params.proxy : undefined, async () => {
					const rawQueryList: unknown[] = Array.isArray(params.queries)
						? params.queries
						: (params.query !== undefined ? expandQueryString(params.query) : []);
					const queryList = normalizeQueryList(rawQueryList);
					const recencyFilter = normalizeRecencyFilter(params.recencyFilter);
					if (queryList.length === 0) return textResult("Error: No query provided. Use 'query' or 'queries' parameter.", true);

					const allUrls: string[] = [];
					const allInlineContent: ExtractedContent[] = [];
					const resolvedProvider = resolveRequestedProvider(params.provider);

					const queryResponses = await runSearchQueries(queryList, async (query) => {
						signal?.throwIfAborted();
						try {
							const { answer, results, inlineContent, provider, providerResponses } = await search(query, {
								provider: resolvedProvider,
								selectionMode: mode,
								numResults: typeof params.numResults === "number" ? params.numResults : undefined,
								recencyFilter,
								domainFilter: Array.isArray(params.domainFilter) ? params.domainFilter as string[] : undefined,
								includeContent: params.includeContent === true,
								signal,
							});
							const providers = providerResponses?.map(response => response.provider) ?? [provider];
							return { result: { query, answer, results, error: null, provider, providers } satisfies QueryResultData, inlineContent };
						} catch (err) {
							if (signal?.aborted || isAbortError(err)) throw err;
							const message = err instanceof Error ? err.message : String(err);
							const requestedProvider = toReportedProvider(resolvedProvider);
							return { result: { query, answer: "", results: [], error: message, provider: requestedProvider } satisfies QueryResultData, inlineContent: undefined };
						}
					});
					const searchResults = queryResponses.map(response => response.result);
					for (const response of queryResponses) {
						for (const result of response.result.results) {
							if (!allUrls.includes(result.url)) allUrls.push(result.url);
						}
						if (response.inlineContent) allInlineContent.push(...response.inlineContent);
					}
					const built = buildSearchReturn({
						queryList,
						results: searchResults,
						urls: allUrls,
						includeContent: params.includeContent === true,
						inlineContent: allInlineContent.length > 0 ? allInlineContent : undefined,
						proxy: typeof params.proxy === "string" ? params.proxy : undefined,
					});
					return { content: [{ type: "text", text: built.text }] };
				});
			},
		};
	}

	const sourceCheckTool: ToolDefinition = {
		name: rawToolNames.sourceCheck,
		description: "Gather web sources for a claim and return a bounded machine-readable research artifact with exact passage citations for manual review.",
		inputSchema: {
			type: "object",
			properties: {
				claim: strProp("The assertion to gather web sources for."),
				queries: strArrProp("Search queries (default: the claim)."),
				numResults: intProp("Results per query (default: 5, max: 20).", 1, 20),
				fetchContent: { type: "boolean", description: "Fetch up to 5 result pages for exact passage extraction." },
				recencyFilter: stringEnum(["day", "week", "month", "year"], "Filter by recency."),
				domainFilter: strArrProp("Limit to domains; prefix with - to exclude."),
				provider: searchProviderSchema("Search provider or non-empty list of allowed providers to search simultaneously.", allowedSearchProviders),
				proxy: strProp("http(s) or socks proxy URL used for every outbound request in this call."),
			},
			required: ["claim"],
		},
		async execute(params, signal) {
			return runWithProxy(typeof params.proxy === "string" ? params.proxy : undefined, async () => {
				const claim = typeof params.claim === "string" ? params.claim.trim() : "";
				if (!claim) return textResult("Error: 'claim' is required.", true);
				const requestedQueries = Array.isArray(params.queries)
					? params.queries.filter((query): query is string => typeof query === "string").map((query) => query.trim()).filter(Boolean)
					: [];
				const queries = (requestedQueries.length > 0 ? requestedQueries : [claim]).slice(0, 8);
				const numResults = typeof params.numResults === "number" && Number.isFinite(params.numResults)
					? Math.min(20, Math.max(1, Math.floor(params.numResults))) : 5;
				const domainFilter = Array.isArray(params.domainFilter)
					? params.domainFilter.filter((domain): domain is string => typeof domain === "string") : undefined;
				const recencyFilter = normalizeRecencyFilter(params.recencyFilter);
				const resultsByUrl = new Map<string, SearchResult>();
				const summaries: string[] = [];
				const errors: Array<{ query: string; error: string }> = [];
				let provider: string | undefined;

				for (const query of queries) {
					if (signal?.aborted) break;
					try {
						const response = await search(query, {
							provider: resolveRequestedProvider(params.provider),
							numResults,
							recencyFilter,
							domainFilter,
							signal,
						});
						if (signal?.aborted) break;
						provider ??= response.provider;
						if (response.answer) summaries.push(`${query}: ${response.answer}`);
						for (const result of response.results) {
							if (!resultsByUrl.has(result.url)) resultsByUrl.set(result.url, result);
						}
					} catch (err) {
						if (signal?.aborted || isAbortError(err)) break;
						errors.push({ query, error: err instanceof Error ? err.message : String(err) });
					}
				}
				const results = [...resultsByUrl.values()].slice(0, 20).map((result, index) => ({ ...result, rank: index + 1 }));
				let fetched: ExtractedContent[] = [];
				if (params.fetchContent && results.length > 0) {
					const urls = results.slice(0, 5).map((result) => result.url);
					try {
						fetched = await fetchAllContent(urls, signal, withRegisteredFetchOptions(undefined, registeredToolNames, typeof params.proxy === "string" ? params.proxy : undefined));
					} catch (err) {
						if (signal?.aborted || isAbortError(err)) throw err;
						fetched = urls.map((url) => ({ url, title: "", content: "", error: err instanceof Error ? err.message : String(err) }));
					}
				}
				const artifact = withClaimAssessment(buildResearchArtifact({
					query: claim,
					provider,
					summary: summaries.length > 0 ? summaries.join("\n\n") : undefined,
					results,
					fetched,
					recency: recencyFilter,
					domainFilter,
				}), [claim]);
				if (errors.length > 0) artifact.errors = errors;
				storeResearchArtifact(artifact);
				return textResult(formatSourceCheckResult(artifact, getSearchContentEnabled ? rawToolNames.getSearchContent : null));
			});
		},
	};

	const fetchModeEnum = fetchModeConfig.allowedModes;
	const fetchContentTool: ToolDefinition = {
		name: rawToolNames.fetchContent,
		description: `Fetch URL(s). Available modes: ${fetchModeDescription}. Direct image URLs return image content when supported by the selected mode. Supports GitHub repositories, GitHub PRs and issues, and PDFs. ${fetchContentStorageNote}`,
		inputSchema: {
			type: "object",
			properties: {
				url: strProp("Single URL to fetch"),
				urls: strArrProp("Multiple URLs (parallel)"),
				forceClone: { type: "boolean", description: "Force cloning large GitHub repositories that exceed the size threshold" },
				mode: stringEnum(fetchModeEnum, `Fetch mode. ${fetchModeDescription}.`),
				auth: { description: "Opt into an authFetch profile for local browser-cookie fetching. Use a profile name, or true only when exactly one profile exists.", anyOf: [{ type: "string" }, { type: "boolean" }] },
				proxy: strProp("http(s) or socks proxy URL used for this fetch. Empty string forces direct access."),
			},
		},
		async execute(params, signal) {
			let normalized: ReturnType<typeof normalizeFetchContentParams>;
			try {
				normalized = normalizeFetchContentParams(params);
			} catch (err) {
				return textResult(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
			}
			const { urlList, options } = normalized;
			const mode = options.mode ?? fetchModeConfig.defaultMode;
			if (!fetchModeConfig.allowedModes.includes(mode)) {
				return textResult(`Error: Fetch mode "${mode}" is disabled by fetch.allowedModes.`, true);
			}
			return runWithProxy(options.proxy, async () => {
				if (mode === "raw" && (options.forceClone === true || options.prompt)) {
					return textResult("Error: mode raw cannot be combined with forceClone or prompt.", true);
				}
				let authFetchProfile: AuthFetchProfile | undefined;
				if (options.auth !== undefined) {
					try {
						authFetchProfile = resolveAuthFetchProfile(options.auth);
					} catch (err) {
						return textResult(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
					}
				}
				if (urlList.length === 0) return textResult("Error: No URL provided.", true);

				const { auth: _auth, ...extractionOptions } = { ...options, mode };
				const fetchOptions = {
					...extractionOptions,
					...(authFetchProfile ? { authFetchProfile } : {}),
				};
				const presentedResults = await fetchAllContent(urlList, signal, withRegisteredFetchOptions(fetchOptions, registeredToolNames, options.proxy));
				const successful = presentedResults.filter((r) => !r.error).length;
				const totalChars = presentedResults.reduce((sum, r) => sum + r.content.length, 0);

				const responseId = generateId();
				const storedContent = storeFetchResult(responseId, {
					id: responseId,
					type: "fetch",
					timestamp: Date.now(),
					urls: stripThumbnails(presentedResults),
				}, authFetchProfile);

				if (urlList.length === 1) {
					const result = presentedResults[0];
					if (result.error) {
						return textResult(`Error: ${result.error}${storedContent ? `\n\nRaw content stored as responseId "${responseId}" (if available).` : ""}`, true);
					}
					const fullLength = result.content.length;
					const slice = initialContentSlice(result.content, getMaxInlineContentChars());
					const truncated = slice.endOffset < fullLength;
					let output = slice.text;
					if (truncated) {
						output += `\n\n---\nShowing ${slice.endOffset} of ${fullLength} chars, ${slice.shownBytes} of ${slice.totalBytes} bytes, and ${slice.shownLines} of ${slice.totalLines} lines. `;
						output += storedContent
							? getSearchContentEnabled
								? `Use ${toolNames.getSearchContent}({ responseId: "${responseId}", urlIndex: 0, offset: ${slice.endOffset} }) for the next slice.`
								: "Content retrieval is not registered."
							: "Authenticated fetch cache is off; repeat the fetch to read more.";
					}
					const content: Array<Record<string, unknown>> = [];
					if (result.thumbnail) content.push({ type: "image", data: result.thumbnail.data, mimeType: result.thumbnail.mimeType });
					content.push({ type: "text", text: output });
					return { content };
				}

				let output = "## Fetched URLs\n\n";
				for (const { url, title, content, error } of presentedResults) {
					if (error) output += `- ${url}: Error - ${error}\n`;
					else output += `- ${title || url} (${content.length} chars)\n`;
				}
				output += storedContent
					? getSearchContentEnabled
						? `\n---\nUse ${toolNames.getSearchContent}({ responseId: "${responseId}", urlIndex: 0 }) to retrieve bounded content slices.`
						: "\n---\nContent retrieval is not registered."
					: "\n---\nAuthenticated fetch cache is off; repeat the fetch to read content.";
				return textResult(output);
			});
		},
	};

	const maxInlineContentChars = getMaxInlineContentChars(initConfig);
	const getSearchContentTool: ToolDefinition = {
		name: rawToolNames.getSearchContent,
		description: `Retrieve bounded pages of full stored search results (snippets included) or fetched content, or find matching passages, from a previous ${storedContentSources} call. Results are shared across the session's agents via responseId.`,
		inputSchema: {
			type: "object",
			properties: {
				responseId: strProp(`The responseId from ${storedContentSources}`),
				query: strProp(`Get content for this query (${rawToolNames.webSearch})`),
				queryIndex: intProp("Get content for query at index", 0),
				url: strProp("Get content for this URL"),
				urlIndex: intProp("Get content for URL at index", 0),
				offset: intProp("Character offset in stored search or fetched URL content (default 0). Ignored when findText is supplied.", 0),
				limit: intProp(`Requested maximum stored-content characters (default and max ${maxInlineContentChars}). Ignored when findText is supplied.`, 1, maxInlineContentChars),
				findText: {
					anyOf: [
						{ type: "string", minLength: 1, maxLength: 500 },
						{ type: "array", items: { type: "string", minLength: 1, maxLength: 500 }, minItems: 1, maxItems: 10 },
					],
					description: "Text or texts to find in the selected stored content. When supplied, offset and limit are ignored.",
				},
				findMode: stringEnum(["exact", "case-insensitive", "fuzzy"], "Matching mode for findText (default: case-insensitive). Requires findText."),
			},
			required: ["responseId"],
		},
		async execute(rawParams) {
			const params = { ...(rawParams ?? {}) } as Record<string, unknown>;
			const responseId = typeof params.responseId === "string" ? params.responseId : "";
			let findMode: FindMode | undefined;
			try {
				findMode = normalizeFindMode(params.findMode);
			} catch (err) {
				return textResult(String(err instanceof Error ? err.message : err), true);
			}
			const findText = params.findText as string | string[] | undefined;
			if (findMode !== undefined && findText === undefined) {
				return textResult(`findMode ${formatInputValue(findMode)} requires findText; provide findText or omit findMode.`, true);
			}
			if (typeof params.query === "string" && params.query.trim() === "") delete params.query;
			if (typeof params.url === "string" && params.url.trim() === "") delete params.url;

			const data = getResult(responseId);
			if (!data) {
				return textResult(`Error: No stored results for responseId ${formatInputValue(responseId)}. Use a responseId returned by ${storedContentSources}.`, true);
			}

			if (data.type === "research") {
				const artifact = getResearchArtifact(responseId);
				if (!artifact) return textResult(`Error: stored research artifact for responseId ${formatInputValue(responseId)} was not found.`, true);
				const serialized = JSON.stringify(artifact, null, 2);
				if (findText !== undefined) {
					try {
						const { text } = findContent(serialized, normalizeFindQueries(findText), findMode ?? "case-insensitive");
						return textResult(text);
					} catch (err) {
						return textResult(`Unable to find ${formatInputValue(findText)} in research artifact for responseId ${formatInputValue(responseId)}: ${err instanceof Error ? err.message : String(err)}.`, true);
					}
				}
				const offset = (params.offset as number | undefined) ?? 0;
				const limit = (params.limit as number | undefined) ?? maxInlineContentChars;
				if (!Number.isInteger(offset) || offset < 0) return textResult(`Invalid offset: received ${formatInputValue(offset)}; offset must be a non-negative integer.`, true);
				if (!Number.isInteger(limit) || limit <= 0 || limit > maxInlineContentChars) return textResult(`Invalid limit: received ${formatInputValue(limit)}; limit must be an integer from 1 to ${maxInlineContentChars}.`, true);
				if (offset > serialized.length) return textResult(`Offset ${offset} is out of range for responseId ${formatInputValue(responseId)}. Valid range is 0-${serialized.length}.`, true);
				const endOffset = Math.min(offset + limit, serialized.length);
				return textResult(serialized.slice(offset, endOffset));
			}

			if (data.type === "search" && data.queries) {
				let queryData: QueryResultData | undefined;
				if (params.query !== undefined) {
					queryData = data.queries.find((q) => q.query === params.query);
					if (!queryData) {
						const available = data.queries.map((q) => `"${q.query}"`).join(", ");
						return textResult(`Query ${formatInputValue(params.query)} was not found for responseId ${formatInputValue(responseId)}. Available queries: ${available || "none"}.`, true);
					}
				} else if (params.queryIndex !== undefined) {
					queryData = data.queries[params.queryIndex as number];
					if (!queryData) {
						const available = data.queries.map((q, i) => `${i}: "${q.query}"`).join(", ");
						return textResult(`Query index ${formatInputValue(params.queryIndex)} is out of range for responseId ${formatInputValue(responseId)}. Valid indexes are 0-${data.queries.length - 1}. Available queries: ${available || "none"}.`, true);
					}
				} else {
					const available = data.queries.map((q, i) => `${i}: "${q.query}"`).join(", ");
					return textResult(`Specify query or queryIndex for responseId ${formatInputValue(responseId)}. Available queries: ${available || "none"}.`, true);
				}
				if (queryData.error) {
					return textResult(`Error retrieving query ${formatInputValue(queryData.query)} from responseId ${formatInputValue(responseId)}: ${queryData.error}`, true);
				}
				const fullResults = formatFullResults(queryData);
				if (findText !== undefined) {
					try {
						const { text } = findContent(fullResults, normalizeFindQueries(findText), findMode ?? "case-insensitive");
						return textResult(text);
					} catch (err) {
						return textResult(`Unable to find ${formatInputValue(findText)} in query ${formatInputValue(queryData.query)} for responseId ${formatInputValue(responseId)}: ${err instanceof Error ? err.message : String(err)}.`, true);
					}
				}
				const offset = (params.offset as number | undefined) ?? 0;
				const limit = (params.limit as number | undefined) ?? maxInlineContentChars;
				if (!Number.isInteger(offset) || offset < 0) return textResult(`Invalid offset: received ${formatInputValue(offset)}; offset must be a non-negative integer.`, true);
				if (!Number.isInteger(limit) || limit <= 0 || limit > maxInlineContentChars) return textResult(`Invalid limit: received ${formatInputValue(limit)}; limit must be an integer from 1 to ${maxInlineContentChars}.`, true);
				if (offset > fullResults.length) return textResult(`Offset ${offset} is out of range for query ${formatInputValue(queryData.query)} in responseId ${formatInputValue(responseId)}. Valid range is 0-${fullResults.length}.`, true);
				const queryIndex = data.queries.indexOf(queryData);
				let returnedChars = Math.min(limit, fullResults.length - offset);
				let endOffset = offset + returnedChars;
				let continuation = "";
				while (endOffset < fullResults.length) {
					continuation = `\n\n---\nShowing chars ${offset}-${endOffset} of ${fullResults.length}. Use ${toolNames.getSearchContent}({ responseId: "${responseId}", queryIndex: ${queryIndex}, offset: ${endOffset}, limit: ${limit} }) for the next slice.`;
					const overflow = returnedChars + continuation.length - maxInlineContentChars;
					if (overflow <= 0) break;
					returnedChars -= overflow;
					endOffset = offset + returnedChars;
				}
				const resultSlice = fullResults.slice(offset, endOffset);
				const hasMore = endOffset < fullResults.length;
				return textResult(`${resultSlice}${hasMore ? continuation : ""}`);
			}

			if (data.type === "fetch" && data.urls) {
				let urlData: ExtractedContent | undefined;
				if (params.url !== undefined) {
					urlData = data.urls.find((u) => u.url === params.url);
					if (!urlData) {
						const available = data.urls.map((u) => u.url).join("\n  ");
						return textResult(`URL ${formatInputValue(params.url)} was not found for responseId ${formatInputValue(responseId)}. Available URLs:\n  ${available || "  none"}`, true);
					}
				} else if (params.urlIndex !== undefined) {
					urlData = data.urls[params.urlIndex as number];
					if (!urlData) {
						const available = data.urls.map((u, i) => `${i}: ${u.url}`).join("\n  ");
						return textResult(`URL index ${formatInputValue(params.urlIndex)} is out of range for responseId ${formatInputValue(responseId)}. Valid indexes are 0-${data.urls.length - 1}. Available URLs:\n  ${available || "  none"}`, true);
					}
				} else {
					const available = data.urls.map((u, i) => `${i}: ${u.url}`).join("\n  ");
					return textResult(`Specify url or urlIndex for responseId ${formatInputValue(responseId)}. Available URLs:\n  ${available || "  none"}`, true);
				}
				if (urlData.error) {
					return textResult(`Error retrieving URL ${formatInputValue(urlData.url)} from responseId ${formatInputValue(responseId)}: ${urlData.error}`, true);
				}
				if (findText !== undefined) {
					try {
						const { text } = findContent(urlData.content, normalizeFindQueries(findText), findMode ?? "case-insensitive");
						return textResult(`# ${urlData.title || urlData.url}\n\n${text}`);
					} catch (err) {
						return textResult(`Unable to find ${formatInputValue(findText)} in URL ${formatInputValue(urlData.url)} for responseId ${formatInputValue(responseId)}: ${err instanceof Error ? err.message : String(err)}.`, true);
					}
				}
				const offset = (params.offset as number | undefined) ?? 0;
				const limit = (params.limit as number | undefined) ?? maxInlineContentChars;
				if (!Number.isInteger(offset) || offset < 0) return textResult(`Invalid offset: received ${formatInputValue(offset)}; offset must be a non-negative integer.`, true);
				if (!Number.isInteger(limit) || limit <= 0 || limit > maxInlineContentChars) return textResult(`Invalid limit: received ${formatInputValue(limit)}; limit must be an integer from 1 to ${maxInlineContentChars}.`, true);
				if (offset > urlData.content.length) return textResult(`Offset ${offset} is out of range for URL ${formatInputValue(urlData.url)} in responseId ${formatInputValue(responseId)}. Valid range is 0-${urlData.content.length}.`, true);
				const endOffset = Math.min(offset + limit, urlData.content.length);
				const slice = urlData.content.slice(offset, endOffset);
				const hasMore = endOffset < urlData.content.length;
				const urlIndex = data.urls.indexOf(urlData);
				const continuation = hasMore
					? `\n\n---\nShowing chars ${offset}-${endOffset} of ${urlData.content.length}. Use ${toolNames.getSearchContent}({ responseId: "${responseId}", urlIndex: ${urlIndex}, offset: ${endOffset}, limit: ${limit} }) for the next slice.`
					: "";
				return textResult(`${slice}${continuation}`);
			}

			return textResult(`Unsupported stored result type for responseId ${formatInputValue(responseId)}.`, true);
		},
	};

	const tools: ToolDefinition[] = [];
	if (enabledFlags.webSearch) tools.push(createWebSearchDefinition("balanced"));
	if (enabledFlags.webSearchEnhanced) tools.push(createWebSearchDefinition("enhanced"));
	if (enabledFlags.sourceCheck) tools.push(sourceCheckTool);
	if (enabledFlags.fetchContent) tools.push(fetchContentTool);
	if (getSearchContentEnabled) tools.push(getSearchContentTool);

	return {
		tools,
		toolNames,
		rawToolNames,
		enabledTools: tools.map(t => t.name),
	};
}

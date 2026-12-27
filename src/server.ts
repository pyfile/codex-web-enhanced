import { buildToolRegistry, type ToolRegistry } from "./tools.ts";

const PROTOCOL_FALLBACK = "2024-11-05";

function send(message: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

export function startServer(registry: ToolRegistry = buildToolRegistry()): void {
	const toolMap = new Map(registry.tools.map((tool) => [tool.name, tool]));
	const inFlight = new Map<string | number, AbortController>();

	async function handle(message: Record<string, unknown>): Promise<void> {
		const method = typeof message.method === "string" ? message.method : "";
		const id = message.id as string | number | undefined;

		if (method === "notifications/cancelled") {
			const params = (message.params ?? {}) as Record<string, unknown>;
			const requestId = params.requestId as string | number | undefined;
			if (requestId !== undefined) inFlight.get(requestId)?.abort();
			return;
		}
		if (id === undefined || method.startsWith("notifications/")) return;

		if (method === "initialize") {
			const params = (message.params ?? {}) as Record<string, unknown>;
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_FALLBACK,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "web-enhanced", version: "1.0.0" },
				},
			});
			return;
		}
		if (method === "ping") {
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		if (method === "tools/list") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					tools: registry.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
				},
			});
			return;
		}
		if (method === "tools/call") {
			const params = (message.params ?? {}) as Record<string, unknown>;
			const name = typeof params.name === "string" ? params.name : "";
			const tool = toolMap.get(name);
			if (!tool) {
				send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true } });
				return;
			}
			const controller = new AbortController();
			inFlight.set(id, controller);
			try {
				const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
				const result = await tool.execute(args, controller.signal);
				send({ jsonrpc: "2.0", id, result });
			} catch (err) {
				const text = `Error executing ${name}: ${err instanceof Error ? err.message : String(err)}`;
				send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } });
			} finally {
				inFlight.delete(id);
			}
			return;
		}

		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	}

	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		let newlineIndex: number;
		while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (!line) continue;
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				void handle(parsed);
			} catch (err) {
				process.stderr.write(`[web-enhanced] invalid JSON-RPC line: ${err instanceof Error ? err.message : String(err)}\n`);
			}
		}
	});
	process.stdin.on("end", () => process.exit(0));
	process.on("SIGINT", () => process.exit(0));
	process.on("SIGTERM", () => process.exit(0));
}

startServer();

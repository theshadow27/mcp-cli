/**
 * Minimal MCP server in a Bun Worker, for exercising the postMessage transports.
 */
import { Server } from "@modelcontextprotocol/server";
import { WorkerServerTransport } from "../packages/daemon/src/worker-transport";

declare const self: Worker;

const server = new Server({ name: "echo-worker", version: "0.1.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [{ name: "echo", inputSchema: { type: "object" as const } }],
}));

server.setRequestHandler("tools/call", async (req) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ args: req.params.arguments, meta: req.params._meta }) }],
}));

await server.connect(new WorkerServerTransport(self));
// Messages posted before the handler above exists are lost; "ready" is what a domain link expects.
self.postMessage({ type: "ready" });

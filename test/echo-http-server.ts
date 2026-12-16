/**
 * Minimal HTTP (Streamable HTTP) MCP server for integration testing.
 *
 * Same tools as echo-server.ts (echo, add, fail) but served over HTTP
 * using WebStandardStreamableHTTPServerTransport.
 *
 * Prints the listening port to stdout so the test harness can discover it.
 */
import { type ListToolsResult, Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";

const mcpServer = new Server({ name: "echo-http-server", version: "0.1.0" }, { capabilities: { tools: {} } });

mcpServer.setRequestHandler(
  "tools/list",
  async (): Promise<ListToolsResult> => ({
    tools: [
      {
        name: "echo",
        description: "Returns the input message",
        inputSchema: {
          type: "object" as const,
          properties: { message: { type: "string", description: "Message to echo" } },
          required: ["message"],
        },
      },
      {
        name: "add",
        description: "Adds two numbers",
        inputSchema: {
          type: "object" as const,
          properties: {
            a: { type: "number", description: "First operand" },
            b: { type: "number", description: "Second operand" },
          },
          required: ["a", "b"],
        },
      },
      {
        name: "fail",
        description: "Always fails (for error-handling tests)",
        inputSchema: { type: "object" as const, properties: {} },
      },
    ],
  }),
);

mcpServer.setRequestHandler("tools/call", async (req) => {
  const { name, arguments: args } = req.params;

  switch (name) {
    case "echo":
      return {
        content: [{ type: "text", text: String((args as Record<string, unknown>)?.message ?? "") }],
      };

    case "add": {
      const a = Number((args as Record<string, unknown>)?.a);
      const b = Number((args as Record<string, unknown>)?.b);
      return { content: [{ type: "text", text: String(a + b) }] };
    }

    case "fail":
      return {
        isError: true,
        content: [{ type: "text", text: "intentional failure" }],
      };

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

// Single stateful transport — handles one session at a time (sufficient for testing)
const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
await mcpServer.connect(transport);

const httpServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    if (new URL(req.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
    return transport.handleRequest(req);
  },
});

process.stdout.write(`${httpServer.port}\n`);

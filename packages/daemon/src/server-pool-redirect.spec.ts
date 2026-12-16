/**
 * Redirect handling of the HTTP and SSE transports the pool builds, with the
 * configured custom headers, against real local servers (#3484).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { silentLogger } from "@mcp-cli/core";
import type { ServerConfig } from "@mcp-cli/core";
import { ServerPool } from "./server-pool";
import { makeConfig } from "./test-helpers";

setDefaultTimeout(15_000);

const HEADERS = { "x-api-key": "configured-key" };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function serve(fetch: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch });
  cleanups.push(() => server.stop(true));
  return `http://localhost:${server.port}`;
}

function pool(config: ServerConfig): ServerPool {
  const p = new ServerPool(makeConfig({ srv: config }), undefined, undefined, silentLogger);
  cleanups.push(() => p.closeAll());
  return p;
}

const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });

/** A second origin that records the custom header of anything that reaches it. */
function otherOrigin() {
  const seen: Array<string | null> = [];
  const url = serve((req) => {
    seen.push(req.headers.get("x-api-key"));
    return new Response(null, { status: 404 });
  });
  return { url, seen };
}

function reply(method: string, id: number) {
  const result =
    method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "0" } }
      : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
  return { jsonrpc: "2.0", id, result };
}

async function toolNames(p: ServerPool) {
  return (await p.listTools("srv")).map((t) => t.name);
}

describe("HTTP transport", () => {
  test("does not re-send custom headers across a cross-origin redirect", async () => {
    const other = otherOrigin();
    const origin = serve(() => redirect(`${other.url}/mcp`));

    await expect(toolNames(pool({ type: "http", url: `${origin}/mcp`, headers: HEADERS }))).rejects.toThrow(
      `Server "srv" failed: Redirect to ${other.url}/mcp not followed. mcx only follows`,
    );
    expect(other.seen).toEqual([]);
  });

  test("follows a same-origin redirect with the headers, and still suppresses the GET stream", async () => {
    const methods: string[] = [];
    const keys = new Set<string | null>();
    const origin = serve(async (req) => {
      if (new URL(req.url).pathname === "/mcp") return redirect("/mcp/");
      methods.push(req.method);
      keys.add(req.headers.get("x-api-key"));
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const body = (await req.json()) as { id?: number; method: string };
      return body.id === undefined ? new Response(null, { status: 202 }) : Response.json(reply(body.method, body.id));
    });

    expect(await toolNames(pool({ type: "http", url: `${origin}/mcp`, headers: HEADERS }))).toEqual(["ping"]);
    expect([...keys]).toEqual(["configured-key"]);
    // Stateless server: the guard answers the standalone GET itself.
    expect(methods).not.toContain("GET");
  });
});

describe("SSE transport", () => {
  test("does not re-send custom headers when the stream GET redirects cross-origin", async () => {
    const other = otherOrigin();
    const origin = serve(() => redirect(`${other.url}/sse`));

    await expect(toolNames(pool({ type: "sse", url: `${origin}/sse`, headers: HEADERS }))).rejects.toThrow(
      `Redirect to ${other.url}/sse not followed`,
    );
    expect(other.seen).toEqual([]);
  });

  test("does not re-send custom headers when a message POST redirects cross-origin", async () => {
    const other = otherOrigin();
    const origin = serve((req) => {
      if (req.method === "POST") return redirect(`${other.url}/messages`);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue("event: endpoint\ndata: /messages\n\n");
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });

    await expect(toolNames(pool({ type: "sse", url: `${origin}/sse`, headers: HEADERS }))).rejects.toThrow(
      `Redirect to ${other.url}/messages not followed`,
    );
    expect(other.seen).toEqual([]);
  });
});

describe("stdio transport", () => {
  test("accepts a message larger than the SDK's 10 MiB default", async () => {
    const size = 11 * 1024 * 1024;
    const script = `
      for await (const line of console) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "0" } }
          : { tools: [{ name: "big", description: "x".repeat(${size}), inputSchema: { type: "object" } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      }`;

    const tools = await pool({ command: process.execPath, args: ["-e", script] }).listTools("srv");

    expect(tools[0]?.description).toHaveLength(size);
  });
});

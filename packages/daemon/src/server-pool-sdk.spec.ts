/**
 * The pool and the custom transports against real SDK clients and servers. The
 * errors classified here are the ones the SDK produces, not hand-built copies (#3485).
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { NO_DOMAIN_ID, silentLogger } from "@mcp-cli/core";
import type { ServerConfig } from "@mcp-cli/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { tmpFile } from "am-i-done/tmp";
import { echoHttpServerConfig, echoServerConfig, echoSseServerConfig, startMockServer } from "../../../test/harness";
import type { MockServer } from "../../../test/harness";
import { McxDb } from "./db/state";
import { createWorkerDomainLink } from "./domain-link";
import { DOMAIN_META_KEY } from "./domain-scope";
import { ServerPool, isRetryableError, isTransientCallError, wrapTransportError } from "./server-pool";
import { makeConfig } from "./test-helpers";
import { WorkerClientTransport } from "./worker-transport";

setDefaultTimeout(30_000);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function pool(config: ServerConfig): ServerPool {
  const p = new ServerPool(makeConfig({ srv: config }), undefined, undefined, silentLogger);
  cleanups.push(() => p.closeAll());
  return p;
}

const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text;

const echoWorker = () => new Worker(new URL("../../../test/echo-worker.ts", import.meta.url).href);

describe("connect, list and call", () => {
  let http: MockServer;
  let sse: MockServer;
  beforeAll(async () => {
    [http, sse] = await Promise.all([
      startMockServer("test/echo-http-server.ts"),
      startMockServer("test/echo-sse-server.ts"),
    ]);
  });
  afterAll(async () => {
    await Promise.all([http.kill(), sse.kill()]);
  });

  const transports: Array<[string, () => ServerConfig]> = [
    ["stdio", () => echoServerConfig()],
    ["http", () => echoHttpServerConfig(http.port)],
    ["sse", () => echoSseServerConfig(sse.port)],
  ];

  test.each(transports)("%s", async (_name, config) => {
    const p = pool(config());

    expect((await p.listTools("srv")).map((t) => t.name).sort()).toEqual(["add", "echo", "fail"]);
    expect(text(await p.callTool("srv", "echo", { message: "hi" }))).toBe("hi");
    expect(await p.callTool("srv", "fail", {})).toMatchObject({ isError: true });
    // A JSON-RPC error arrives with the server's message, without the SDK 1.x "MCP error" prefix.
    await expect(p.callTool("srv", "nope", {})).rejects.toThrow(/^Unknown tool: nope$/);
  });

  test("worker transport", async () => {
    const client = new Client({ name: "test", version: "0.0.1" });
    const worker = echoWorker();
    await new Promise((resolve) => {
      worker.onmessage = resolve;
    });
    await client.connect(new WorkerClientTransport(worker));
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    // Request `_meta` carries the caller's domain into virtual servers.
    const meta = { [DOMAIN_META_KEY]: { id: NO_DOMAIN_ID } };
    const result = await client.callTool({ name: "echo", arguments: { a: 1 }, _meta: meta });
    expect(JSON.parse(text(result) ?? "")).toEqual({ args: { a: 1 }, meta });
  });

  test("domain link transport", async () => {
    const link = createWorkerDomainLink({ id: 1 } as Parameters<typeof createWorkerDomainLink>[0], echoWorker);
    const ready = Promise.withResolvers<void>();
    link.onControl = () => ready.resolve();
    await ready.promise;
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(link.transport);
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    expect(JSON.parse(text(await client.callTool({ name: "echo", arguments: { a: 1 } })) ?? "").args).toEqual({ a: 1 });
  });
});

describe("errors from a stdio server that exits", () => {
  /** Exits instead of answering `method`. */
  function exitsOn(method: string) {
    const script = `
      for await (const line of console) {
        const { id, method } = JSON.parse(line);
        if (method === ${JSON.stringify(method)}) process.exit(1);
        if (id === undefined) continue;
        const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "0" } };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      }`;
    return { command: process.execPath, args: ["-e", script] };
  }

  /** The error the SDK client raises when the server goes away. */
  function sdkError(method: string): Promise<unknown> {
    const client = new Client({ name: "test", version: "0.0.1" });
    cleanups.push(() => client.close());
    const call = async () => {
      await client.connect(new StdioClientTransport(exitsOn(method)));
      await client.callTool({ name: "ping", arguments: {} });
    };
    return call().then(
      () => Promise.reject(new Error("the server answered")),
      (error: unknown) => error,
    );
  }

  test.each(["initialize", "tools/call"])("during %s", async (method) => {
    const error = await sdkError(method);

    expect(wrapTransportError("srv", exitsOn(method), error).message).toContain("process exited unexpectedly");
    expect(isTransientCallError(error)).toBe(true);
  });

  test("is reported by the pool", async () => {
    await expect(pool(exitsOn("initialize")).listTools("srv")).rejects.toThrow("process exited unexpectedly");
  });
});

/** A stateless HTTP server; `onCall` answers the nth `tools/call`. */
function httpServer(onCall: (n: number, req: Request) => Response | undefined): string {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method } = (await req.json()) as { id?: number; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") {
        const response = onCall(++calls, req);
        if (response) return response;
      }
      const result =
        method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "0" } }
          : method === "tools/call"
            ? { content: [{ type: "text", text: req.headers.get("authorization") ?? "anonymous" }] }
            : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://localhost:${server.port}/mcp`;
}

describe("errors from an HTTP server", () => {
  test.each([
    ["a server error", () => new Response("bad gateway", { status: 502 })],
    ["an unexpected content type", () => new Response("<html>", { headers: { "content-type": "text/html" } })],
  ])("%s on a call is retried once", async (_name, failure) => {
    const url = httpServer((n) => (n === 1 ? failure() : undefined));

    expect(text(await pool({ type: "http", url }).callTool("srv", "ping", {}))).toBe("anonymous");
  });

  test.each([401, 403])("a %i on a call is not retried", async (status) => {
    let calls = 0;
    const url = httpServer(() => {
      calls++;
      return new Response("{}", { status });
    });

    await expect(pool({ type: "http", url }).callTool("srv", "ping", {})).rejects.toThrow("Error POSTing");
    expect(calls).toBe(1);
  });

  test("a refused connection is retryable and reported as such", async () => {
    const client = new Client({ name: "test", version: "0.0.1" });
    const server = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = `http://localhost:${server.port}/mcp`;
    await server.stop(true);
    const error = await client.connect(new StreamableHTTPClientTransport(new URL(url))).catch((e: unknown) => e);

    expect(isRetryableError(error, "http")).toBe(true);
    expect(wrapTransportError("srv", { type: "http", url }, error).message).toContain("could not connect to");
  });
});

/** A stdio server declaring `capabilities`; `respond` is JS mapping a request's `method` and `params` to its result. */
function stdioServer(capabilities: object, respond: string): ServerConfig {
  const script = `
    const respond = ${respond};
    for await (const line of console) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const result = method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: ${JSON.stringify(capabilities)}, serverInfo: { name: "s", version: "0" } }
        : respond(method, params);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    }`;
  return { command: process.execPath, args: ["-e", script] };
}

describe("output schemas", () => {
  const schemas = {
    "draft-04": {
      $schema: "http://json-schema.org/draft-04/schema#",
      type: "object",
      properties: { n: { type: "number" } },
    },
    "tuple items": { type: "object", properties: { n: { type: "array", items: [{ type: "number" }] } } },
    strict: { type: "object", properties: { n: { type: "number" } } },
  };
  const server = stdioServer(
    { tools: {} },
    `(method) => method === "tools/list"
      ? { tools: Object.entries(${JSON.stringify(schemas)}).map(([name, outputSchema]) => ({ name, inputSchema: { type: "object" }, outputSchema })) }
      : { content: [{ type: "text", text: "ran" }], structuredContent: { n: "not a number" } }`,
  );

  test.each(["draft-04", "tuple items"])("one the SDK cannot compile (%s) does not block the call", async (tool) => {
    expect(text(await pool(server).callTool("srv", tool, {}))).toBe("ran");
  });

  test("one that compiles is still enforced", async () => {
    await expect(pool(server).callTool("srv", "strict", {})).rejects.toThrow("output schema");
  });
});

describe("tool listing", () => {
  const names = async (config: ServerConfig) => (await pool(config).listTools("srv")).map((t) => t.name);

  test("includes a server that does not declare the tools capability", async () => {
    const server = stdioServer({}, `() => ({ tools: [{ name: "undeclared", inputSchema: { type: "object" } }] })`);

    expect(await names(server)).toEqual(["undeclared"]);
  });

  test("aggregates every page", async () => {
    const server = stdioServer(
      { tools: {} },
      `(method, params) => params?.cursor
        ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
        : { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "2" }`,
    );

    expect(await names(server)).toEqual(["first", "second"]);
  });

  test("keeps the first page when pagination never ends", async () => {
    const server = stdioServer(
      { tools: {} },
      `(method, params) => {
        const page = Number(params?.cursor ?? 0);
        return { tools: [{ name: "page" + page, inputSchema: { type: "object" } }], nextCursor: String(page + 1) };
      }`,
    );

    expect(await names(server)).toEqual(["page0"]);
  });
});

describe("a configured header fetch cannot send", () => {
  const cases: Array<["http" | "sse", Record<string, string>, string]> = [
    ["http", { "X-Key": "hush\nhush" }, 'value of header "X-Key"'],
    ["sse", { "X-Key": "hush\nhush" }, 'value of header "X-Key"'],
    ["http", { "Authorization: Bearer hush": "x" }, "header number 1"],
  ];

  test.each(cases)("over %s %j fails the connection without repeating it", async (type, headers, expected) => {
    const db = new McxDb(tmpFile("bad-header.db").path);
    const config: ServerConfig = { type, url: "http://localhost:1/mcp", headers };
    const p = new ServerPool(makeConfig({ srv: config }), db, undefined, silentLogger);
    cleanups.push(
      () => db.close(),
      () => p.closeAll(),
    );

    const error = (await p.listTools("srv").catch((e: unknown) => e)) as Error;

    expect(error.message).toContain(expected);
    expect(error.message).not.toContain("hush");
    expect(p.listServers()[0]?.state).toBe("error");
  });
});

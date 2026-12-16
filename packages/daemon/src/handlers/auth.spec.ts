import { describe, expect, test } from "bun:test";
import { IPC_ERROR } from "@mcp-cli/core";
import type { IpcMethod } from "@mcp-cli/core";
import type { RequestHandler } from "../handler-types";
import { AuthHandlers } from "./auth";

function invoke(map: Map<IpcMethod, RequestHandler>, method: IpcMethod): RequestHandler {
  const h = map.get(method);
  if (!h) throw new Error(`Handler "${method}" not registered`);
  return h;
}

function mockPool(overrides: Record<string, unknown> = {}) {
  return {
    listServers: () => [],
    getServerUrl: () => null,
    getDb: () => null,
    getServerConfig: () => null,
    getCachedTools: () => [],
    callTool: async () => ({ content: [] }),
    listTools: async () => [],
    restart: async () => {},
    ...overrides,
  } as never;
}

const mockLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as never;

function buildHandlers(pool = mockPool()): Map<IpcMethod, RequestHandler> {
  const map = new Map<IpcMethod, RequestHandler>();
  new AuthHandlers(pool).register(map);
  return map;
}

describe("AuthHandlers – triggerAuth", () => {
  test("throws SERVER_NOT_FOUND when no serverUrl and no auth tool", async () => {
    const map = buildHandlers(
      mockPool({
        getServerUrl: () => null,
        listTools: async () => [{ name: "search", description: "" }],
      }),
    );
    const err = await invoke(map, "triggerAuth")({ server: "myserver" }, {} as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(IPC_ERROR.SERVER_NOT_FOUND);
  });

  test("calls callTool('auth') when no serverUrl but has auth tool", async () => {
    let calledWith: unknown;
    const map = buildHandlers(
      mockPool({
        getServerUrl: () => null,
        listTools: async () => [{ name: "auth", description: "" }],
        callTool: async (server: string, tool: string, args: unknown) => {
          calledWith = { server, tool, args };
          return { content: [{ type: "text", text: "authenticated" }], isError: false };
        },
      }),
    );
    const result = (await invoke(map, "triggerAuth")({ server: "myserver" }, {} as never)) as {
      ok: boolean;
      message: string;
    };
    expect(result.ok).toBe(true);
    expect(result.message).toBe("authenticated");
    expect((calledWith as { tool: string }).tool).toBe("auth");
  });

  test("throws INTERNAL_ERROR when auth tool returns isError=true", async () => {
    const map = buildHandlers(
      mockPool({
        getServerUrl: () => null,
        listTools: async () => [{ name: "auth", description: "" }],
        callTool: async () => ({ content: [{ type: "text", text: "bad creds" }], isError: true }),
      }),
    );
    const err = await invoke(map, "triggerAuth")({ server: "myserver" }, {} as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(IPC_ERROR.INTERNAL_ERROR);
  });

  // Regression: the interactive `mcx auth` flow must NEVER borrow the read-only
  // Claude Code keychain token. Borrowing it meant a revoked keychain
  // refresh_token drove the SDK into a failed refresh (invalid_grant) whose
  // recovery opened a SECOND browser window (and an abandoned callback timed out
  // into a DCR-retry THIRD). The handler must always pass skipKeychainTokens:true
  // so exactly one browser opens — independent of --force.
  describe("always skips the keychain token in the interactive flow", () => {
    function remotePool() {
      return mockPool({
        getServerUrl: () => "https://mcp.example.com/v1/mcp",
        getDb: () => ({
          getTokens: () => null,
          deleteTokens: () => {},
        }),
        getServerConfig: () => null,
        restart: async () => {},
      });
    }

    for (const force of [false, true]) {
      test(`skipKeychainTokens=true when force=${force}`, async () => {
        let capturedOpts: { skipKeychainTokens?: boolean } | undefined;
        const spyFlow = (async (
          _server: string,
          _url: string,
          _db: unknown,
          opts: { skipKeychainTokens?: boolean },
        ) => {
          capturedOpts = opts;
          return "authenticated" as const;
        }) as unknown as typeof import("../auth/oauth-retry").runOAuthFlowWithDcrRetry;

        const map = new Map<IpcMethod, RequestHandler>();
        const { AuthHandlers } = await import("./auth");
        new AuthHandlers(remotePool(), spyFlow).register(map);

        const result = (await invoke(map, "triggerAuth")({ server: "myserver", force }, {} as never)) as {
          ok: boolean;
        };
        expect(result.ok).toBe(true);
        expect(capturedOpts?.skipKeychainTokens).toBe(true);
      });
    }
  });

  test("reports a failed code exchange as such, without blaming the stored credential", async () => {
    const { CodeExchangeError } = await import("../auth/oauth-retry");
    const { AuthHandlers } = await import("./auth");
    const pool = mockPool({
      getServerUrl: () => "https://mcp.example.com/v1/mcp",
      getDb: () => ({ getTokens: () => null }),
      getServerConfig: () => null,
    });
    const failingFlow = (async () => {
      throw new CodeExchangeError("myserver", new Error("Invalid PKCE code_verifier"));
    }) as unknown as typeof import("../auth/oauth-retry").runOAuthFlowWithDcrRetry;
    const map = new Map<IpcMethod, RequestHandler>();
    new AuthHandlers(pool, failingFlow).register(map);

    const err = (await invoke(map, "triggerAuth")({ server: "myserver" }, {} as never).catch(
      (e: unknown) => e,
    )) as Error & { code?: number };

    expect(err.code).toBe(IPC_ERROR.INTERNAL_ERROR);
    expect(err.message).toContain("Invalid PKCE code_verifier");
    expect(err.message).toContain("Stored tokens were not changed");
    expect(err.message).not.toContain("The stored credential");
  });
});

describe("AuthHandlers – authStatus", () => {
  test("returns all servers when no server filter", async () => {
    const map = buildHandlers(
      mockPool({
        listServers: () => [
          { name: "s1", transport: "stdio", toolCount: 0 },
          { name: "s2", transport: "stdio", toolCount: 0 },
        ],
        getServerUrl: () => null,
        getCachedTools: () => [],
      }),
    );
    const result = (await invoke(map, "authStatus")(undefined, {} as never)) as { servers: { server: string }[] };
    expect(result.servers).toHaveLength(2);
    expect(result.servers.map((s) => s.server)).toEqual(["s1", "s2"]);
  });

  test("throws SERVER_NOT_FOUND for unknown server", async () => {
    const map = buildHandlers(
      mockPool({
        listServers: () => [{ name: "s1", transport: "stdio", toolCount: 0 }],
      }),
    );
    const err = await invoke(map, "authStatus")({ server: "unknown" }, {} as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(IPC_ERROR.SERVER_NOT_FOUND);
  });

  test("returns auth_tool support for stdio server with auth tool cached", async () => {
    const map = buildHandlers(
      mockPool({
        listServers: () => [{ name: "s1", transport: "stdio", toolCount: 1 }],
        getServerUrl: () => null,
        getCachedTools: () => [{ name: "auth", description: "" }],
      }),
    );
    const result = (await invoke(map, "authStatus")({ server: "s1" }, {} as never)) as {
      servers: { server: string; authSupport: string; status: string }[];
    };
    expect(result.servers[0].authSupport).toBe("auth_tool");
    expect(result.servers[0].status).toBe("unknown");
  });

  test("returns none authSupport for stdio server without auth tool", async () => {
    const map = buildHandlers(
      mockPool({
        listServers: () => [{ name: "s1", transport: "stdio", toolCount: 1 }],
        getServerUrl: () => null,
        getCachedTools: () => [{ name: "search", description: "" }],
      }),
    );
    const result = (await invoke(map, "authStatus")({ server: "s1" }, {} as never)) as {
      servers: { authSupport: string }[];
    };
    expect(result.servers[0].authSupport).toBe("none");
  });
});

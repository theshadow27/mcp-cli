/**
 * MCP SDK 1.31+ binds stored OAuth credentials to the authorization server that
 * issued them (#3484). These run the real SDK transport and auth flow, the real
 * provider and the real SQLite schema against local HTTP servers.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { IPC_ERROR, type IpcMethod, type ServerConfig, silentLogger } from "@mcp-cli/core";
import { Client, IssuerMismatchError, StreamableHTTPClientTransport, auth } from "@modelcontextprotocol/client";
import { tmpFile } from "am-i-done/tmp";
import { McxDb } from "../db/state";
import type { RequestHandler } from "../handler-types";
import { AuthHandlers } from "../handlers/auth";
import { ServerPool } from "../server-pool";
import { makeConfig } from "../test-helpers";
import { McpOAuthProvider, type OAuthProviderOpts } from "./oauth-provider";
import { _resetActiveAuthFlows, runOAuthFlowWithDcrRetry } from "./oauth-retry";

setDefaultTimeout(15_000);
afterEach(() => _resetActiveAuthFlows());

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function serve(fetch: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch });
  cleanups.push(() => server.stop(true));
  return `http://localhost:${server.port}`;
}

/** An authorization server that records every token and registration request. */
function authServer(
  options: { tokenEndpoint?: (params: URLSearchParams) => Response; metadata?: Record<string, unknown> } = {},
) {
  const tokenRequests: URLSearchParams[] = [];
  const registrations: unknown[] = [];
  const url: string = serve(async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: url,
        authorization_endpoint: `${url}/authorize`,
        token_endpoint: `${url}/token`,
        registration_endpoint: `${url}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        ...options.metadata,
      });
    }
    if (pathname === "/token") {
      const params = new URLSearchParams(await req.text());
      tokenRequests.push(params);
      if (options.tokenEndpoint) return options.tokenEndpoint(params);
      const n = tokenRequests.length;
      return Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer" });
    }
    if (pathname === "/register") {
      const body = (await req.json()) as Record<string, unknown>;
      registrations.push(body);
      return Response.json({ ...body, client_id: "fresh-client" }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  });
  return { url, tokenRequests, registrations };
}

/** A stateless MCP server that accepts only `bearer` and points at `issuer`. */
function resourceServer(issuer: () => string, bearer: () => string) {
  const url: string = serve(async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${url}/mcp`, authorization_servers: [issuer()] });
    }
    if (pathname !== "/mcp") return new Response(null, { status: 404 });
    if (req.headers.get("authorization") !== `Bearer ${bearer()}`) {
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer realm=test" } });
    }
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const body = (await req.json()) as { id?: number; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result =
      body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "r", version: "0" } }
        : { tools: [] };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  return `${url}/mcp`;
}

/** Write credentials in the shape a pre-v11 (SDK 1.29) daemon left them, then migrate. */
function legacyDb(accessToken: string): McxDb {
  const path = tmpFile("oauth-binding.db").path;
  const seed = new McxDb(path);
  const raw = seed.getDatabase();
  raw.exec("ALTER TABLE auth_tokens DROP COLUMN issuer");
  raw.run("UPDATE schema_versions SET version = 10 WHERE name = 'state'");
  raw.run(
    "INSERT INTO auth_tokens (server_name, access_token, refresh_token, token_type) VALUES ('srv', ?, 'old-refresh', 'Bearer')",
    [accessToken],
  );
  seed.saveClientInfo("srv", { client_id: "old-client" });
  seed.close();
  const db = new McxDb(path);
  cleanups.push(() => db.close());
  return db;
}

function provider(db: McxDb, serverUrl: string, opts?: OAuthProviderOpts) {
  return new McpOAuthProvider("srv", serverUrl, db, { readKeychain: async () => null, ...opts });
}

async function listTools(db: McxDb, serverUrl: string, opts?: OAuthProviderOpts) {
  const client = new Client({ name: "test", version: "0.0.1" });
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
    authProvider: provider(db, serverUrl, opts),
  });
  try {
    await client.connect(transport);
    return await client.listTools();
  } finally {
    await client.close();
  }
}

const storedIssuer = (db: McxDb) => db.getClientInfo("srv")?.issuer;

describe("credentials stored before issuer binding", () => {
  test("a still-valid access token is used as is", async () => {
    const as = authServer();
    const url = resourceServer(
      () => as.url,
      () => "old-access",
    );
    const db = legacyDb("old-access");

    await listTools(db, url);

    expect(as.tokenRequests).toHaveLength(0);
    expect(as.registrations).toHaveLength(0);
  });

  test("an expired token refreshes without re-registering, and both records get bound", async () => {
    const as = authServer();
    let bearer = "access-1";
    const url = resourceServer(
      () => as.url,
      () => bearer,
    );
    const db = legacyDb("expired");

    await listTools(db, url);

    expect(as.registrations).toHaveLength(0);
    expect(as.tokenRequests.map((p) => [p.get("client_id"), p.get("refresh_token")])).toEqual([
      ["old-client", "old-refresh"],
    ]);
    expect(db.getTokens("srv")?.issuer).toBe(as.url);
    expect(storedIssuer(db)).toBe(as.url);

    // The stamped records must still be accepted on the next refresh.
    bearer = "access-2";
    await listTools(db, url);
    expect(as.tokenRequests[1]?.get("refresh_token")).toBe("refresh-1");
    expect(as.registrations).toHaveLength(0);
  });
});

describe("credentials bound to another authorization server", () => {
  test("the refresh token and client id are not sent to the new one", async () => {
    const first = authServer();
    const second = authServer();
    let issuer = first.url;
    const url = resourceServer(
      () => issuer,
      () => "access-1",
    );
    const db = legacyDb("expired");
    await listTools(db, url); // binds everything to `first`

    issuer = second.url;
    db.getDatabase().run("DELETE FROM oauth_discovery"); // force rediscovery
    db.getDatabase().run("UPDATE auth_tokens SET access_token = 'expired'");

    expect(await auth(provider(db, url), { serverUrl: url })).toBe("REDIRECT");
    expect(second.tokenRequests).toHaveLength(0);
    expect(second.registrations).toHaveLength(1);
  });
});

describe("configured client credentials", () => {
  test("a refresh does not copy the configured client secret into the database", async () => {
    const as = authServer();
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    const db = legacyDb("expired");
    db.deleteClientInfo("srv");

    await listTools(db, url, { clientId: "configured", clientSecret: "configured-secret" });

    expect(as.tokenRequests).toHaveLength(1);
    expect(db.getClientInfo("srv")).toBeUndefined();
  });
});

describe("cross-origin redirect of the token endpoint", () => {
  test("the refresh token is not re-sent", async () => {
    const elsewhere: string[] = [];
    const other = serve(async (req) => {
      elsewhere.push(await req.text());
      return new Response(null, { status: 404 });
    });
    const as = authServer({
      tokenEndpoint: () => new Response(null, { status: 307, headers: { location: `${other}/token` } }),
    });
    const url = resourceServer(
      () => as.url,
      () => "never",
    );
    const db = legacyDb("expired");

    // The SDK treats the failed refresh as a ServerError and starts a new authorization.
    expect(await auth(provider(db, url), { serverUrl: url })).toBe("REDIRECT");
    expect(as.tokenRequests).toHaveLength(1);
    expect(elsewhere).toEqual([]);
  });
});

describe("Keychain client credentials", () => {
  test("follow Claude Code to a new client after it re-authorizes", async () => {
    // Refresh token → the client it was issued to; anything else is invalid_grant.
    const grants = new Map([["kc-refresh-1", "kc-client-1"]]);
    const as = authServer({
      tokenEndpoint: (params) => {
        const clientId = params.get("client_id") ?? "";
        if (grants.get(params.get("refresh_token") ?? "") !== clientId) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const refresh_token = `${clientId}-rotated`;
        grants.set(refresh_token, clientId);
        return Response.json({ access_token: "a", refresh_token, token_type: "Bearer" });
      },
    });
    const url = resourceServer(
      () => as.url,
      () => "a",
    );
    const db = new McxDb(tmpFile("oauth-keychain.db").path);
    cleanups.push(() => db.close());
    let keychain = { accessToken: "expired", refreshToken: "kc-refresh-1", clientId: "kc-client-1" };
    const opts = { readKeychain: async () => keychain };

    expect(await auth(provider(db, url, opts), { serverUrl: url })).toBe("AUTHORIZED");
    expect(db.getTokens("srv")?.issuer).toBe(as.url);
    expect(db.getClientInfo("srv")).toBeUndefined();

    // Claude Code re-authorizes: new client, and the old client's grants are revoked.
    grants.clear();
    grants.set("kc-refresh-2", "kc-client-2");
    keychain = { accessToken: "expired", refreshToken: "kc-refresh-2", clientId: "kc-client-2" };

    expect(await auth(provider(db, url, opts), { serverUrl: url })).toBe("AUTHORIZED");
    expect(db.getTokens("srv")?.refresh_token).toBe("kc-client-2-rotated");
  });
});

describe("tokens stamped by SDK 1.x with the discovery URL", () => {
  test("survive a metadata issuer that names the server differently", async () => {
    // 1.x did not compare the metadata's issuer with the URL it came from, and cached both.
    const issuer = "https://issuer.example";
    const as = authServer({ metadata: { issuer } });
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    const db = legacyDb("expired");
    db.saveClientInfo("srv", { client_id: "old-client", issuer: as.url });
    db.saveTokens("srv", {
      access_token: "expired",
      refresh_token: "old-refresh",
      token_type: "Bearer",
      issuer: as.url,
    });
    db.saveDiscoveryState("srv", {
      authorizationServerUrl: as.url,
      authorizationServerMetadata: {
        issuer,
        authorization_endpoint: `${as.url}/authorize`,
        token_endpoint: `${as.url}/token`,
        response_types_supported: ["code"],
      },
    });

    await listTools(db, url);

    expect(as.registrations).toHaveLength(0);
    expect(as.tokenRequests.map((p) => p.get("refresh_token"))).toEqual(["old-refresh"]);
    expect(db.getTokens("srv")?.issuer).toBe(issuer);
  });

  test("load when the stamp differs only by a trailing slash", async () => {
    const as = authServer();
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    const db = legacyDb("expired");
    db.saveTokens("srv", {
      access_token: "e",
      refresh_token: "old-refresh",
      token_type: "Bearer",
      issuer: `${as.url}/`,
    });

    await listTools(db, url);

    expect(as.registrations).toHaveLength(0);
    expect(as.tokenRequests.map((p) => p.get("refresh_token"))).toEqual(["old-refresh"]);
  });
});

describe("Keychain tokens", () => {
  test("are not copied into the database when the SDK stamps them", async () => {
    const as = authServer();
    const url = resourceServer(
      () => as.url,
      () => "never",
    );
    const db = new McxDb(tmpFile("oauth-kc-tokens.db").path);
    cleanups.push(() => db.close());
    const opts = { readKeychain: async () => ({ accessToken: "kc-access", clientId: "kc-client" }) };

    expect(await auth(provider(db, url, opts), { serverUrl: url })).toBe("REDIRECT");

    expect(db.getTokens("srv")).toBeUndefined();
    expect(db.getClientInfo("srv")).toBeUndefined();
  });

  test("re-saving an expired token keeps its expiry", () => {
    const db = legacyDb("expired");
    const expiry = Date.now() - 60_000;
    db.getDatabase().run("UPDATE auth_tokens SET expires_at = ?", [expiry]);
    const tokens = db.getTokens("srv");
    if (!tokens) throw new Error("no tokens");

    db.saveTokens("srv", { ...tokens, issuer: "https://issuer.example" });

    expect(db.getTokenExpiry("srv")).toBe(expiry);
  });
});

/**
 * `mcx auth` end to end: real `auth()`, the real callback server, and a "browser" that
 * follows the authorization URL straight back to it.
 */
async function runFlow(
  db: McxDb,
  url: string,
  issuer: string,
  opts: OAuthProviderOpts & { skipIssuerMetadataValidation?: boolean } = {},
) {
  return runOAuthFlowWithDcrRetry(
    "srv",
    url,
    db,
    { readKeychain: async () => null, ...opts },
    {
      authFn: (p, authOpts) => {
        p.redirectToAuthorization = async (authorizationUrl: URL) => {
          const callback = new URL(authorizationUrl.searchParams.get("redirect_uri") ?? "");
          callback.search = new URLSearchParams({ code: "the-code", iss: issuer }).toString();
          await fetch(callback);
        };
        return auth(p, authOpts);
      },
    },
  );
}

describe("mcx auth flow", () => {
  test("passes the callback's iss to a server that advertises it", async () => {
    const as = authServer({ metadata: { authorization_response_iss_parameter_supported: true } });
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    const db = new McxDb(tmpFile("oauth-iss.db").path);
    cleanups.push(() => db.close());

    expect(await runFlow(db, url, as.url)).toBe("authenticated");
    expect(db.getTokens("srv")?.issuer).toBe(as.url);
  });

  test("an invalid_grant from the token endpoint falls back to the browser", async () => {
    const as = authServer({
      tokenEndpoint: (params) =>
        params.get("grant_type") === "refresh_token"
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({ access_token: "new-access", token_type: "Bearer" }),
    });
    const url = resourceServer(
      () => as.url,
      () => "new-access",
    );
    const db = new McxDb(tmpFile("oauth-invalid-grant.db").path);
    cleanups.push(() => db.close());
    const readKeychain = async () => ({ accessToken: "old", refreshToken: "revoked", clientId: "kc-client" });

    expect(await runFlow(db, url, as.url, { readKeychain })).toBe("authenticated");

    // The SDK retries the refresh once by itself before the flow drops the Keychain tokens.
    expect(as.tokenRequests.map((p) => p.get("grant_type"))).toEqual([
      "refresh_token",
      "refresh_token",
      "authorization_code",
    ]);
    expect(db.getTokens("srv")?.access_token).toBe("new-access");
  });
});

describe("a configured Authorization header", () => {
  test("is sent instead of a stored OAuth token", async () => {
    const as = authServer();
    const url = resourceServer(
      () => as.url,
      () => "configured",
    );
    const db = legacyDb("stored");
    const pool = new ServerPool(
      makeConfig({ srv: { type: "http", url, headers: { Authorization: "Bearer configured" } } }),
      db,
      undefined,
      silentLogger,
    );
    cleanups.push(() => pool.closeAll());

    await pool.listTools("srv");
    // The server answers `tools/list` only to the configured bearer, so an empty list is success.
    expect(pool.listServers()[0]?.state).toBe("connected");
  });
});

function freshDb(): McxDb {
  const db = new McxDb(tmpFile("oauth-fresh.db").path);
  cleanups.push(() => db.close());
  return db;
}

function poolFor(db: McxDb, config: ServerConfig): ServerPool {
  const pool = new ServerPool(makeConfig({ srv: config }), db, undefined, silentLogger);
  cleanups.push(() => pool.closeAll());
  return pool;
}

const EXTERNAL_ISSUER = "https://issuer.example";
const OPT_IN = '"skipIssuerMetadataValidation": true';

describe("metadata that names another issuer", () => {
  function setup() {
    const as = authServer({ metadata: { issuer: EXTERNAL_ISSUER } });
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    return { as, url };
  }

  test.each(["http", "sse"] as const)("is refused by default over %s, naming the setting", async (type) => {
    const { as, url } = setup();
    const db = legacyDb("expired");

    await expect(poolFor(db, { type, url }).listTools("srv")).rejects.toThrow(OPT_IN);

    expect(as.tokenRequests).toHaveLength(0);
    expect(as.registrations).toHaveLength(0);
  });

  test.each(["http", "sse"] as const)("is accepted over %s when the server's config opts in", async (type) => {
    const { as, url } = setup();
    const pool = poolFor(legacyDb("expired"), { type, url, skipIssuerMetadataValidation: true });

    // The fake speaks only Streamable HTTP, so the SSE connect still fails afterwards.
    await Promise.allSettled([pool.listTools("srv")]);

    expect(as.tokenRequests.map((p) => p.get("grant_type"))).toEqual(["refresh_token"]);
  });

  test("is refused by the mcx auth flow unless opted in", async () => {
    const { url } = setup();

    await expect(runFlow(freshDb(), url, EXTERNAL_ISSUER)).rejects.toBeInstanceOf(IssuerMismatchError);
    expect(await runFlow(freshDb(), url, EXTERNAL_ISSUER, { skipIssuerMetadataValidation: true })).toBe(
      "authenticated",
    );
  });

  test.each([false, true])("reaches the auth handler's flow with opt-in=%p", async (skip) => {
    const { url } = setup();
    const config: ServerConfig = { type: "http", url, skipIssuerMetadataValidation: skip };
    const pool = {
      getServerUrl: () => url,
      getDb: () => legacy,
      getServerConfig: () => config,
      restart: async () => {},
    } as unknown as ServerPool;
    const legacy = legacyDb("expired");
    const handlers = new Map<IpcMethod, RequestHandler>();
    new AuthHandlers(pool, (server, serverUrl, db, opts) =>
      runOAuthFlowWithDcrRetry(server, serverUrl, db, { ...opts, readKeychain: async () => null }),
    ).register(handlers);
    const result = handlers.get("triggerAuth")?.({ server: "srv" }, {} as never);

    if (skip) {
      expect(await result).toMatchObject({ ok: true });
    } else {
      await expect(result).rejects.toMatchObject({
        code: IPC_ERROR.INTERNAL_ERROR,
        message: expect.stringContaining(OPT_IN),
      });
    }
  });

  test("is explained when a token expires during a session", async () => {
    let bearer = "access-0";
    let issuer = "";
    const honest = authServer();
    const other = setup().as;
    issuer = honest.url;
    const url = resourceServer(
      () => issuer,
      () => bearer,
    );
    const db = freshDb();
    db.saveTokens("srv", { access_token: "access-0", refresh_token: "r", token_type: "Bearer" });
    const pool = poolFor(db, { type: "http", url });
    await pool.listTools("srv");

    bearer = "revoked";
    issuer = other.url;

    await expect(pool.callTool("srv", "any", {})).rejects.toThrow(OPT_IN);
  });
});

describe("a plain-http token endpoint on another host", () => {
  test("is refused with a message that says why", async () => {
    const as = authServer({ metadata: { token_endpoint: "http://auth.example/token" } });
    const url = resourceServer(
      () => as.url,
      () => "access-1",
    );
    const db = legacyDb("expired");

    await expect(poolFor(db, { type: "http", url }).listTools("srv")).rejects.toThrow(
      'the token endpoint "http://auth.example/token" is plain HTTP',
    );
    expect(db.getTokens("srv")?.access_token).toBe("expired");
  });
});

describe("a client registration still waiting for tokens", () => {
  test("is not persisted when only the stored tokens are re-saved", () => {
    const db = freshDb();
    const tokens = { access_token: "a", refresh_token: "r", token_type: "Bearer" };
    db.saveTokens("srv", tokens);
    const p = provider(db, "http://localhost/mcp");
    p.saveClientInformation({ client_id: "pending" });

    // The SDK re-saving what it already holds, stamped with an issuer, proves nothing about the new client.
    p.saveTokens({ ...tokens, issuer: EXTERNAL_ISSUER });
    expect(db.getClientInfo("srv")).toBeUndefined();

    p.saveTokens({ ...tokens, access_token: "b", issuer: EXTERNAL_ISSUER });
    expect(db.getClientInfo("srv")?.client_id).toBe("pending");
  });
});

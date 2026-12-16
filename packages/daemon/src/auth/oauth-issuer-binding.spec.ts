/**
 * MCP SDK 1.31+ binds stored OAuth credentials to the authorization server that
 * issued them (#3484). These run the real SDK transport and auth flow, the real
 * provider and the real SQLite schema against local HTTP servers.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { tmpFile } from "am-i-done/tmp";
import { McxDb } from "../db/state";
import { McpOAuthProvider, type OAuthProviderOpts } from "./oauth-provider";

setDefaultTimeout(15_000);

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
function authServer(options: { tokenEndpoint?: (params: URLSearchParams) => Response } = {}) {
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

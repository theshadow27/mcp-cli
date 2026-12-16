/**
 * `mcx auth` against a local authorization server that verifies PKCE, using the real SDK `auth()`,
 * while background connection attempts for the same server run alongside it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { auth } from "@modelcontextprotocol/client";
import { tmpFile } from "am-i-done/tmp";
import { McxDb } from "../db/state";
import type { CallbackServer } from "./callback-server";
import { McpOAuthProvider } from "./oauth-provider";
import { _resetActiveAuthFlows, runOAuthFlowWithDcrRetry } from "./oauth-retry";

const SERVER = "srv";

interface FakeAuthServer {
  url: string;
  tokenRequests: URLSearchParams[];
  /** Act as the signed-in user: turn an authorization URL into a code bound to its PKCE challenge. */
  authorize: (authorizationUrl: string) => string;
  stop: () => void;
}

/** Resource and authorization server in one. `rejectCode` refuses every code exchange. */
function startAuthServer(opts: { rejectCode?: string } = {}): FakeAuthServer {
  const challenges = new Map<string, string>();
  const tokenRequests: URLSearchParams[] = [];
  let registrations = 0;
  const invalidGrant = (description: string) =>
    Response.json({ error: "invalid_grant", error_description: description }, { status: 400 });

  const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    async fetch(req) {
      const { pathname, origin: url } = new URL(req.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: url, authorization_servers: [url] });
      }
      if (pathname.startsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: url,
          authorization_endpoint: `${url}/authorize`,
          token_endpoint: `${url}/token`,
          registration_endpoint: `${url}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (pathname === "/register") {
        const metadata = (await req.json()) as Record<string, unknown>;
        return Response.json({ ...metadata, client_id: `client-${++registrations}` }, { status: 201 });
      }
      if (pathname === "/token") {
        const params = new URLSearchParams(await req.text());
        tokenRequests.push(params);
        if (params.get("grant_type") === "refresh_token") return invalidGrant("refresh token revoked");
        if (opts.rejectCode) return invalidGrant(opts.rejectCode);
        const verifier = params.get("code_verifier") ?? "";
        const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
        if (challenges.get(params.get("code") ?? "") !== challenge) return invalidGrant("Invalid PKCE code_verifier");
        return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", token_type: "Bearer" });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  return {
    url: `http://localhost:${server.port}`,
    tokenRequests,
    authorize(authorizationUrl) {
      const code = `code-${challenges.size + 1}`;
      challenges.set(code, new URL(authorizationUrl).searchParams.get("code_challenge") ?? "");
      return code;
    },
    stop: () => server.stop(true),
  };
}

describe("interactive OAuth flow", () => {
  let as: FakeAuthServer | undefined;
  let db: McxDb;
  let dbPath: string;
  let errorSpy: ReturnType<typeof spyOn<Console, "error">>;
  let warnSpy: ReturnType<typeof spyOn<Console, "warn">>;

  beforeEach(() => {
    _resetActiveAuthFlows();
    dbPath = tmpFile("mcp-cli-oauth-flow.db").path;
    db = new McxDb(dbPath);
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    as?.stop();
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkSync(`${dbPath}${suffix}`);
        // doing-it-wrong-ignore test-empty-catch: best-effort cleanup — resource may already be gone (#3465)
      } catch {
        // ignore
      }
    }
  });

  function passiveProvider(url: string): McpOAuthProvider {
    return new McpOAuthProvider(SERVER, url, db, { readKeychain: async () => null });
  }

  /** Run `mcx auth`; `whileBrowserOpen` happens between the redirect and the callback. */
  async function login(server: FakeAuthServer, whileBrowserOpen: () => Promise<unknown> = async () => {}) {
    const opened: string[] = [];
    const redirect = Promise.withResolvers<string>();
    const callback: CallbackServer = {
      url: "http://localhost:9999/callback",
      port: 9999,
      waitForCode: redirect.promise,
      stop: () => {},
    };
    const outcome = await runOAuthFlowWithDcrRetry(
      SERVER,
      server.url,
      db,
      { readKeychain: async () => null, skipKeychainTokens: true },
      {
        startCallbackServer: () => callback,
        openBrowser: (url) => {
          opened.push(url);
          whileBrowserOpen().then(() => redirect.resolve(server.authorize(url)), redirect.reject);
        },
      },
    ).then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error: error as Error }),
    );
    return { ...outcome, opened };
  }

  test("completes while background connection attempts run", async () => {
    as = startAuthServer();
    const { url } = as;
    const background = async () => {
      for (let i = 0; i < 2; i++) {
        expect(await auth(passiveProvider(url), { serverUrl: url })).toBe("REDIRECT");
      }
    };

    const { result, error, opened } = await login(as, background);

    expect(error).toBeUndefined();
    expect(result).toBe("authenticated");
    expect(opened).toHaveLength(1);
    expect(db.getTokens(SERVER)?.access_token).toBe("fresh-access");
  });

  // `mcx auth` saving its result, while a background attempt is waiting on the server.
  const logIn = () =>
    db.saveClientInfoAndTokens(
      SERVER,
      { client_id: "login-client" },
      { access_token: "login-access", refresh_token: "login-refresh", token_type: "Bearer" },
    );

  async function staleBackgroundProvider(): Promise<McpOAuthProvider> {
    db.saveTokens(SERVER, { access_token: "old-access", refresh_token: "old-refresh", token_type: "Bearer" });
    const provider = passiveProvider("https://api.example.com");
    await provider.tokens({ issuer: "https://api.example.com" });
    return provider;
  }

  test("a background rejection of the old refresh token keeps the login's tokens", async () => {
    const provider = await staleBackgroundProvider();
    logIn();

    provider.invalidateCredentials("tokens");
    provider.invalidateCredentials("all");

    expect(db.getTokens(SERVER)?.access_token).toBe("login-access");
  });

  test("a background refresh of the old grant does not overwrite the login's tokens", async () => {
    const provider = await staleBackgroundProvider();
    logIn();

    provider.saveTokens({ access_token: "old-refreshed", refresh_token: "old-rotated", token_type: "Bearer" });

    expect(db.getTokens(SERVER)?.access_token).toBe("login-access");
  });

  test("a background attempt still saves and invalidates the tokens it read itself", async () => {
    const provider = await staleBackgroundProvider();

    provider.saveTokens({ access_token: "refreshed", refresh_token: "rotated", token_type: "Bearer" });
    expect(db.getTokens(SERVER)?.access_token).toBe("refreshed");

    provider.invalidateCredentials("tokens");
    expect(db.getTokens(SERVER)).toBeUndefined();
  });

  test("a background attempt's unconfirmed client gives way to the one the login saved", async () => {
    const provider = passiveProvider("https://api.example.com");
    provider.saveClientInformation({ client_id: "background-client" });

    logIn();

    expect((await provider.clientInformation())?.client_id).toBe("login-client");
  });

  test("a background attempt fills missing discovery state but never replaces it", async () => {
    const provider = passiveProvider("https://api.example.com");

    await provider.saveDiscoveryState({ authorizationServerUrl: "https://first.example.com" });
    await provider.saveDiscoveryState({ authorizationServerUrl: "https://other.example.com" });

    expect(db.getDiscoveryState(SERVER)?.authorizationServerUrl).toBe("https://first.example.com");
  });

  test("each provider keeps its own PKCE verifier", () => {
    const first = passiveProvider("https://api.example.com");
    const second = passiveProvider("https://api.example.com");
    first.setRedirectUrl("http://localhost:1/callback");
    second.setRedirectUrl("http://localhost:2/callback");

    first.saveCodeVerifier("first-verifier");
    second.saveCodeVerifier("second-verifier");

    expect(first.codeVerifier()).toBe("first-verifier");
  });

  test("a rejected code exchange fails once and leaves stored tokens alone", async () => {
    as = startAuthServer({ rejectCode: "code expired" });
    // A token with no refresh_token: the flow goes straight to the browser.
    db.saveTokens(SERVER, { access_token: "stored-access", token_type: "Bearer" });

    const { error, opened } = await login(as);

    expect(error?.message).toContain("code expired");
    expect(opened).toHaveLength(1);
    expect(as.tokenRequests).toHaveLength(1);
    expect(db.getTokens(SERVER)?.access_token).toBe("stored-access");
    expect(errorSpy.mock.calls.join("\n")).not.toContain("refresh token");
  });
});

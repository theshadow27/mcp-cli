/**
 * OAuth flow orchestration with DCR retry on callback timeout.
 *
 * When the callback server times out without receiving an authorization code
 * (which may indicate a provider-side 5xx on the authorize endpoint), the
 * cached client registration is discarded and the flow retries once with a
 * fresh DCR. Atlassian and some other providers burn client_ids after a small
 * number of unused authorize attempts.
 */

import { type OAuthClientProvider, OAuthError, OAuthErrorCode, auth } from "@modelcontextprotocol/client";
import type { McxDb } from "../db/state";
import { metrics } from "../metrics";
import { type CallbackServer, OAuthCallbackTimeoutError, startCallbackServer } from "./callback-server";
import { explainOAuthConfigError } from "./oauth-config-errors";
import { DEFAULT_OAUTH_SCOPE, McpOAuthProvider, type OAuthProviderOpts } from "./oauth-provider";

/** Tracks servers with an in-progress auth flow (intra-process async guard). */
const activeAuthFlows = new Set<string>();

export class AuthFlowInProgressError extends Error {
  constructor(server: string) {
    super(`Another auth flow is already in progress for server "${server}" — wait for it to complete or cancel it`);
    this.name = "AuthFlowInProgressError";
  }
}

/** The authorization code could not be exchanged for tokens. Stored tokens are left as they were. */
export class CodeExchangeError extends Error {
  constructor(server: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Authentication for "${server}" failed: the authorization code could not be exchanged for tokens: ${detail}\nStored tokens were not changed. Retry with: mcx auth ${server}`,
      { cause },
    );
    this.name = "CodeExchangeError";
  }
}

/**
 * The SDK answers a rejected code exchange by deleting the stored tokens and sending the
 * spent code again. A plain Error thrown from the fetch stops it before either.
 */
async function failOnRejectedCodeExchange(url: string | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  const body = init?.body;
  if (res.status < 400 || !(body instanceof URLSearchParams) || body.get("grant_type") !== "authorization_code") {
    return res;
  }
  throw new Error(`token endpoint answered ${res.status}: ${await res.text()}`);
}

/** @internal Reset for test isolation. */
export function _resetActiveAuthFlows(): void {
  activeAuthFlows.clear();
}

/**
 * True when the error is an OAuth `invalid_grant` — i.e. the refresh_token
 * was rejected (revoked/rotated/expired).
 */
function isInvalidGrantError(err: unknown): boolean {
  return err instanceof OAuthError && err.code === OAuthErrorCode.InvalidGrant;
}

/** What one `auth()` pass is given: the start of a flow, or the redirect that completes it. */
interface AuthPassOptions {
  serverUrl: string;
  scope?: string;
  authorizationCode?: string;
  iss?: string;
  skipIssuerMetadataValidation?: boolean;
  fetchFn?: typeof failOnRejectedCodeExchange;
}

/** Provider options, plus the server's opt-out from the `auth()` issuer check. */
type OAuthFlowOptions = Pick<
  OAuthProviderOpts,
  "clientId" | "clientSecret" | "callbackPort" | "scope" | "readKeychain" | "skipKeychainTokens"
> & { skipIssuerMetadataValidation?: boolean };

export interface OAuthRetryDeps {
  authFn?: (provider: OAuthClientProvider, authOpts: AuthPassOptions) => Promise<string>;
  startCallbackServer?: (port?: number) => CallbackServer;
  openBrowser?: OAuthProviderOpts["openBrowser"];
}

/**
 * Run the OAuth authorization_code flow, retrying once with a fresh DCR if
 * the callback server times out (post-hoc detection that the authorize
 * endpoint may have returned 5xx).
 *
 * Returns "already_authorized" when the provider's cached tokens are still
 * valid, or "authenticated" after a successful code exchange.
 */
export async function runOAuthFlowWithDcrRetry(
  server: string,
  serverUrl: string,
  db: McxDb,
  opts: OAuthFlowOptions,
  deps?: OAuthRetryDeps,
): Promise<"already_authorized" | "authenticated"> {
  if (activeAuthFlows.has(server)) {
    throw new AuthFlowInProgressError(server);
  }
  activeAuthFlows.add(server);
  try {
    return await _runFlow(server, serverUrl, db, opts, deps);
  } finally {
    activeAuthFlows.delete(server);
  }
}

async function _runFlow(
  server: string,
  serverUrl: string,
  db: McxDb,
  opts: OAuthFlowOptions,
  deps?: OAuthRetryDeps,
): Promise<"already_authorized" | "authenticated"> {
  const doAuth =
    deps?.authFn ?? ((provider: OAuthClientProvider, authOpts: AuthPassOptions) => auth(provider, authOpts));
  const makeCallback = deps?.startCallbackServer ?? startCallbackServer;
  const skipIssuerMetadataValidation = opts.skipIssuerMetadataValidation === true;

  // Two independent one-shot recoveries: a DCR timeout burns the keychain
  // client_id; an invalid_grant burns the keychain tokens. Each gets its own
  // budget (a shared counter would let one starve the other), so a server that
  // needs both can recover from both. Total attempts are still bounded to
  // initial + one retry per cause.
  let skipKeychainClientId = false;
  let skipKeychainTokens = opts.skipKeychainTokens ?? false;
  let dcrRetried = false;
  let invalidGrantRetried = false;
  const MAX_ATTEMPTS = 3;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const callback = makeCallback(opts.callbackPort);
    try {
      const provider = new McpOAuthProvider(server, serverUrl, db, {
        ...opts,
        skipKeychainClientId,
        skipKeychainTokens,
        openBrowser: deps?.openBrowser,
      });
      provider.setRedirectUrl(callback.url);
      const authScope = provider.getEffectiveScope() ?? DEFAULT_OAUTH_SCOPE;

      const result = await doAuth(provider, { serverUrl, scope: authScope, skipIssuerMetadataValidation });
      if (result === "AUTHORIZED") {
        return "already_authorized";
      }

      // result === "REDIRECT" — browser opened; wait for the authorization code
      const code = await callback.waitForCode;
      // The SDK refuses a code without `iss` from a server that advertises it (RFC 9207).
      try {
        await doAuth(provider, {
          serverUrl,
          authorizationCode: code,
          iss: callback.iss,
          skipIssuerMetadataValidation,
          fetchFn: failOnRejectedCodeExchange,
        });
      } catch (err) {
        if (explainOAuthConfigError(server, err)) throw err;
        throw new CodeExchangeError(server, err);
      }
      if (dcrRetried) {
        metrics.counter("oauth_dcr_retry_total", { server, outcome: "success" }).inc();
      }
      if (invalidGrantRetried) {
        metrics.counter("oauth_refresh_retry_total", { server, outcome: "success" }).inc();
      }
      return "authenticated";
    } catch (err) {
      const isTimeout = err instanceof OAuthCallbackTimeoutError;
      if (isTimeout && !dcrRetried) {
        console.error(
          "[auth] OAuth callback timed out (possibly 5xx on authorize) — deleting cached client registration and retrying...",
        );
        dcrRetried = true;
        skipKeychainClientId = true;
        db.deleteClientInfo(server);
        continue;
      }
      if (isTimeout) {
        metrics.counter("oauth_dcr_retry_total", { server, outcome: "double_timeout" }).inc();
        throw new Error(
          "OAuth callback timed out twice; no recovery available — authorization failed after DCR retry",
          { cause: err },
        );
      }
      if (isInvalidGrantError(err) && !invalidGrantRetried) {
        console.error(
          `[auth] refresh token for "${server}" was rejected (invalid_grant) — clearing stored tokens and retrying via browser...`,
        );
        // Delete SQLite tokens; the retry provider skips the keychain fallback
        // so the revoked refresh_token is not re-served (would loop otherwise).
        new McpOAuthProvider(server, serverUrl, db).invalidateCredentials("tokens");
        invalidGrantRetried = true;
        skipKeychainTokens = true;
        metrics.counter("oauth_refresh_retry_total", { server, outcome: "triggered" }).inc();
        continue;
      }
      throw err;
    } finally {
      callback.stop();
    }
  }

  // Unreachable — loop always returns or throws
  throw new Error("runOAuthFlowWithDcrRetry: unexpected loop exit");
}

/**
 * MCP OAuth client provider backed by SQLite + macOS Keychain.
 *
 * Token resolution order:
 * 1. SQLite (our own tokens from previous auth flows)
 * 2. macOS Keychain (Claude Code's tokens — read-only)
 * 3. undefined → triggers SDK auth flow
 *
 * DCR client info is staged in memory until token exchange succeeds,
 * then persisted to SQLite atomically with tokens. Keychain is read-only.
 *
 * A provider without setRedirectUrl() belongs to a background connection attempt.
 * Those run alongside `mcx auth`, so they must not replace state it depends on.
 */

import type {
  OAuthClientInformationContext,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthTokens,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { McxDb } from "../db/state";
import { type KeychainTokens, readKeychainTokens } from "./keychain";

/** Return the platform-appropriate command to open a URL in a browser. */
export function getBrowserCommand(url: string): string[] {
  if (process.platform === "darwin") {
    return ["open", url];
  }
  if (process.platform === "win32") {
    return ["cmd.exe", "/c", "start", "", url];
  }
  // Linux — prefer wslview when running under WSL
  if (process.env.WSL_DISTRO_NAME) {
    return ["wslview", url];
  }
  return ["xdg-open", url];
}

/** Default fallback scope for OIDC-compatible providers (matches mcp-remote). */
export const DEFAULT_OAUTH_SCOPE = "openid email profile";

export interface OAuthProviderOpts {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  /** OAuth scope from per-server config (highest priority in scope resolution). */
  scope?: string;
  readKeychain?: (url: string) => Promise<KeychainTokens | null>;
  /**
   * When true, skip the macOS Keychain fallback in clientInformation().
   * Used by the DCR-retry path so a burned keychain client_id is not
   * restored after deleteClientInfo() clears the SQLite row.
   */
  skipKeychainClientId?: boolean;
  /**
   * When true, skip the macOS Keychain fallback in tokens().
   * Used by the refresh-retry path so a revoked keychain refresh_token is
   * not re-served after invalidateCredentials("tokens") clears the SQLite
   * row — otherwise the retry would loop on the same invalid_grant.
   */
  skipKeychainTokens?: boolean;
  /**
   * The server config sets its own `Authorization` header. The SDK would replace it
   * with the OAuth token, so the per-request token read reports none.
   */
  configuredAuthorization?: boolean;
  /** Opens the authorization URL. Defaults to the platform browser; injectable for tests. */
  openBrowser?: (url: string) => void;
}

function spawnBrowser(url: string): void {
  // doing-it-wrong-ignore no-raw-spawn: fire-and-forget browser open — no output to capture, process is not awaited (#3465)
  Bun.spawn(getBrowserCommand(url), { stdout: "ignore", stderr: "ignore" });
}

export class McpOAuthProvider implements OAuthClientProvider {
  private serverName: string;
  private serverUrl: string;
  private db: McxDb;
  private _redirectUrl: string | undefined;
  private keychainCache: KeychainTokens | null | undefined; // undefined = not loaded
  private opts: OAuthProviderOpts;
  private pendingClientInfo: OAuthClientInformationMixed | undefined;
  /** PKCE verifier of this provider's own authorization request — never shared. */
  private verifier: string | undefined;
  /** The token row as `auth()` last saw it, to detect a login that happened since. */
  private seenTokenRow: string | undefined;

  constructor(serverName: string, serverUrl: string, db: McxDb, opts?: OAuthProviderOpts) {
    this.serverName = serverName;
    this.serverUrl = serverUrl;
    this.db = db;
    this.opts = opts ?? {};
  }

  /** Get the configured callback port (if any) */
  get callbackPort(): number | undefined {
    return this.opts.callbackPort;
  }

  /** Set the redirect URL (callback server URL) before starting auth flow */
  setRedirectUrl(url: string): void {
    this._redirectUrl = url;
  }

  get redirectUrl(): string | URL {
    // Always return a URL so the SDK (1.27.1+) treats this as an interactive
    // (authorization_code) flow rather than a non-interactive flow.
    //
    // SDK 1.27.1 added: nonInteractiveFlow = !provider.redirectUrl
    // When nonInteractiveFlow=true the SDK calls fetchToken() which requires
    // prepareTokenRequest() — bypassing the refresh_token path entirely.
    // Returning a default here keeps nonInteractiveFlow=false so that the
    // SDK correctly tries refresh_token when the access_token has expired.
    return this._redirectUrl ?? "http://localhost/callback";
  }

  get clientMetadata(): OAuthClientMetadata {
    const meta: OAuthClientMetadata = {
      redirect_uris: [this._redirectUrl ?? "http://localhost/callback"],
      client_name: "mcp-cli",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
    // Only include scope in clientMetadata when explicitly configured per-server.
    // A hardcoded fallback here would break non-OIDC servers on dynamic registration
    // (RFC 7591) and token exchange (SDK reads clientMetadata.scope directly in fetchToken).
    if (this.opts.scope?.trim()) {
      meta.scope = this.opts.scope;
    }
    return meta;
  }

  /**
   * Return the explicitly-configured OAuth scope, or undefined.
   *
   * When undefined, the SDK's own cascade handles scope discovery:
   *   resourceMetadata.scopes_supported → clientMetadata.scope
   *
   * The DEFAULT_OAUTH_SCOPE fallback is only used at the call-site when
   * the SDK cascade also produces nothing (no scopes_supported in metadata).
   */
  getEffectiveScope(): string | undefined {
    if (this.opts.scope?.trim()) {
      return this.opts.scope;
    }
    return undefined;
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    // 0. Config-level credentials take priority (from mcx add --client-id)
    if (this.opts.clientId) {
      const info: OAuthClientInformationMixed = { client_id: this.opts.clientId };
      if (this.opts.clientSecret) info.client_secret = this.opts.clientSecret;
      return info;
    }

    // 1. Check in-memory staging (DCR result not yet confirmed by token exchange).
    //    A background attempt can never confirm its own, so a client that `mcx auth`
    //    has saved since wins: the stored tokens belong to that one.
    if (this.pendingClientInfo && (this._redirectUrl || !this.db.getClientInfo(this.serverName))) {
      return this.pendingClientInfo;
    }

    // 2. Check SQLite (confirmed client from a previous successful flow)
    const dbInfo = this.db.getClientInfo(this.serverName);
    if (dbInfo) return this.rebindIssuer(dbInfo, ctx);

    // 3. Check Keychain (Claude Code may have registered a client)
    //    Skipped when skipKeychainClientId is set (DCR retry path — the
    //    keychain entry may hold a burned client_id we just invalidated).
    if (!this.opts.skipKeychainClientId) {
      const kc = await this.loadKeychain();
      if (kc) {
        return { client_id: kc.clientId };
      }
    }

    // 4. No client info → SDK will attempt dynamic registration
    return undefined;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    // The SDK calls this after a refresh to bind unstamped client info to its
    // authorization server. Credentials from the server config live in the config
    // only — never copy a configured client secret into SQLite.
    if (this.opts.clientId) return;
    // Same for a Keychain client, which belongs to Claude Code and is replaced when it
    // re-authorizes: a copy in SQLite would pin the old id against its new tokens.
    if (info.client_id === this.keychainCache?.clientId && !this.db.getClientInfo(this.serverName)) return;

    // Stage in memory — only persist to SQLite once saveTokens() confirms
    // the client can complete a flow. Prevents zombie client_ids from
    // poisoning future auth attempts when the flow is abandoned mid-way.
    this.pendingClientInfo = info;
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    // The transport reads the request's bearer token without a context; `auth()` passes one.
    if (!ctx && this.opts.configuredAuthorization) return undefined;

    // Only `auth()` passes a context, and only it goes on to write or delete tokens.
    if (ctx) this.seenTokenRow = this.tokenRow();

    // 1. Check SQLite (our own tokens, most recent)
    const dbTokens = this.db.getTokens(this.serverName);
    if (dbTokens) return this.rebindIssuer(dbTokens, ctx);

    // 2. Check Keychain (Claude Code tokens)
    //    Skipped when skipKeychainTokens is set (refresh-retry path — the
    //    keychain entry may hold a revoked refresh_token we just invalidated).
    if (this.opts.skipKeychainTokens) return undefined;
    const kc = await this.loadKeychain();
    if (kc) {
      const tokens: OAuthTokens = {
        access_token: kc.accessToken,
        token_type: "Bearer",
      };
      if (kc.refreshToken) tokens.refresh_token = kc.refreshToken;
      if (kc.scope) tokens.scope = kc.scope;
      if (kc.expiresAt) {
        const remainingSec = Math.floor((kc.expiresAt - Date.now()) / 1000);
        if (remainingSec > 0) tokens.expires_in = remainingSec;
      }
      return tokens;
    }

    return undefined;
  }

  saveTokens(tokens: OAuthTokens): void {
    if (this.tokensReplacedSinceRead()) return;
    // The SDK also saves tokens just to stamp the issuer on them, before any exchange.
    const stored = this.db.getTokens(this.serverName);
    const unchanged = (access?: string, refresh?: string) =>
      tokens.access_token === access && tokens.refresh_token === refresh;
    // Keychain tokens belong to Claude Code: a copy would shadow the ones it issues next.
    if (!stored && unchanged(this.keychainCache?.accessToken, this.keychainCache?.refreshToken)) return;

    // A stamp confirms nothing about a client that is still pending.
    if (this.pendingClientInfo && !(stored && unchanged(stored.access_token, stored.refresh_token))) {
      this.db.saveClientInfoAndTokens(this.serverName, this.pendingClientInfo, tokens);
      this.pendingClientInfo = undefined;
    } else {
      this.db.saveTokens(this.serverName, tokens);
    }
    this.seenTokenRow = this.tokenRow();
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (!this._redirectUrl) {
      // Not in explicit auth mode (setRedirectUrl was never called — this is a
      // background connection attempt, not a user-initiated mcx auth flow).
      // Suppress the browser open; the transport will get 'REDIRECT' → UnauthorizedError
      // and the server will show as "error" until the user runs: mcx auth <server>
      console.error(`[auth] "${this.serverName}" needs re-authorization. Run: mcx auth ${this.serverName}`);
      return;
    }
    const urlStr = authorizationUrl.toString();
    console.error(`[auth] Opening browser for ${this.serverName}: ${urlStr}`);
    (this.opts.openBrowser ?? spawnBrowser)(urlStr);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error(`No PKCE code verifier found for "${this.serverName}"`);
    return this.verifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    // The code exchange is checked against the stored discovery: a background attempt only fills a gap.
    if (!this._redirectUrl && this.db.getDiscoveryState(this.serverName)) return;
    this.db.saveDiscoveryState(this.serverName, state);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    // 1. SQLite
    const dbState = this.db.getDiscoveryState(this.serverName);
    if (dbState) return dbState;

    // 2. Keychain
    const kc = await this.loadKeychain();
    return kc?.discoveryState;
  }

  /**
   * Accept the server's advertised resource URL if it shares the same origin.
   *
   * The SDK default rejects resources whose path doesn't prefix-match the
   * configured server URL (e.g. Asana advertises `/v2` but the SSE endpoint
   * is `/sse`). Same-origin is sufficient — the server is authoritative about
   * which resource it protects.
   */
  async validateResourceURL(serverUrl: string | URL, resource?: string): Promise<URL | undefined> {
    if (!resource) return undefined;

    const server = new URL(typeof serverUrl === "string" ? serverUrl : serverUrl.href);
    const resourceUrl = new URL(resource);

    if (server.origin !== resourceUrl.origin) {
      throw new Error(`Protected resource ${resource} origin does not match server ${server.origin}`);
    }

    return resourceUrl;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    switch (scope) {
      case "all":
        this.deleteStoredTokens();
        this.pendingClientInfo = undefined;
        this.keychainCache = undefined;
        break;
      case "tokens":
        this.deleteStoredTokens();
        this.keychainCache = undefined;
        break;
      case "client":
        this.pendingClientInfo = undefined;
        break;
      case "verifier":
        // Verifier is ephemeral, no need to explicitly clear
        break;
      case "discovery":
        // No cached state to clear — discovery is fetched on demand
        break;
    }
  }

  // -- Internal --

  private tokenRow(): string {
    const row = this.db.getTokens(this.serverName);
    return JSON.stringify([row?.access_token, row?.refresh_token]);
  }

  /**
   * True for a background attempt whose tokens were replaced while it was talking to the
   * server: what it got back, or saw rejected, concerns the old ones.
   */
  private tokensReplacedSinceRead(): boolean {
    return !this._redirectUrl && this.seenTokenRow !== undefined && this.seenTokenRow !== this.tokenRow();
  }

  private deleteStoredTokens(): void {
    if (this.tokensReplacedSinceRead()) return;
    this.db.deleteTokens(this.serverName);
    this.seenTokenRow = this.tokenRow();
  }

  /**
   * SDK 1.x stamped credentials with the authorization server's discovery URL; 2.x
   * compares the stamp with the metadata's `issuer`. Where the cached discovery shows
   * that both name the same server, present the stored value under the issuer.
   */
  private async rebindIssuer<T extends { issuer?: string }>(
    stored: T,
    ctx: OAuthClientInformationContext | undefined,
  ): Promise<T> {
    if (!ctx || !stored.issuer || stored.issuer === ctx.issuer) return stored;
    const state = await this.discoveryState();
    const sameServer =
      state?.authorizationServerUrl === stored.issuer && state.authorizationServerMetadata?.issuer === ctx.issuer;
    return sameServer ? { ...stored, issuer: ctx.issuer } : stored;
  }

  private async loadKeychain(): Promise<KeychainTokens | null> {
    if (this.keychainCache !== undefined) return this.keychainCache;
    const reader = this.opts.readKeychain ?? readKeychainTokens;
    this.keychainCache = await reader(this.serverUrl);
    return this.keychainCache;
  }
}

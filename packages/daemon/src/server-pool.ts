/**
 * ServerPool — manages multiplexed MCP server connections.
 *
 * Connections are lazy: established on first tool call, cached, and
 * disconnected after idle timeout.
 */

import type {
  JsonSchema,
  Logger,
  PlanCapability,
  PlanProtocolCapability,
  ResolvedConfig,
  ResolvedServer,
  ServerConfig,
  ServerRateLimitStatus,
  ServerStatus,
  ToolInfo,
} from "@mcp-cli/core";
import {
  IPC_ERROR,
  RateLimiter,
  consoleLogger,
  formatToolSignature,
  parseRateLimit,
  rateLimitSource,
} from "@mcp-cli/core";
import {
  CONNECT_INITIAL_DELAY_MS,
  CONNECT_MAX_DELAY_MS,
  CONNECT_MAX_RETRIES,
  CONNECT_TIMEOUT_MS,
  MCP_TOOL_TIMEOUT_MS,
  STDIO_CONNECT_MAX_RETRIES,
  getTransportType,
  isHttpConfig,
  isSseConfig,
  isStdioConfig,
} from "@mcp-cli/core";
import {
  Client,
  SSEClientTransport,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { OAuthClientProvider, Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { explainOAuthConfigError } from "./auth/oauth-config-errors";
import { McpOAuthProvider } from "./auth/oauth-provider";
import type { McxDb } from "./db/state";
import { createHttpStreamGuard } from "./http-stream-guard";
import { lenientSchemaValidator } from "./lenient-schema-validator";
import { metrics } from "./metrics";
import { getProcessStartTime } from "./process-identity";
import { killPid } from "./process-util";
import { safeSetTimeout } from "./safe-timers";
import { StderrRingBuffer } from "./stderr-buffer";

type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

interface ServerConnection {
  name: string;
  resolved: ResolvedServer;
  client: Client | null;
  transport: Transport | null;
  tools: Map<string, ToolInfo>;
  state: ConnectionState;
  lastUsed: number;
  /** Calls in flight, including ones still queued for a rate-limit slot. */
  inflight: number;
  lastError?: string;
  connectingPromise?: Promise<ServerConnection>;
  stderrCleanup?: () => void;
  /** Virtual servers are not managed by config and survive updateConfig(). */
  virtual?: boolean;
  /** Plan protocol capabilities detected from tool names, if any. */
  planCapabilities?: PlanProtocolCapability;
  /** Cached stdio child PID — set at connect time, cleared on disconnect. */
  cachedChildPid?: number | null;
  /** Start time of cachedChildPid (epoch ms), for PID-recycling protection. */
  cachedChildPidStartTime?: number | null;
  /** When cachedChildPid was recorded (epoch ms) — used to skip jittery isOurProcess for fresh caches. */
  cachedChildPidAt?: number;
}

/**
 * Factory that creates and connects a client+transport pair for a server.
 * Tests inject a mock implementation to avoid real MCP connections.
 */
export type ConnectFn = (
  name: string,
  config: ServerConfig,
  authProvider?: OAuthClientProvider,
  signal?: AbortSignal,
) => Promise<{
  client: Client;
  transport: Transport;
  /**
   * Stdio child PID captured synchronously after transport.start() resolves,
   * before any further event-loop yields. Consumers should prefer this over
   * reading transport.pid later — the close handler may have already cleared
   * _process by then (see #2135).
   */
  childPid?: number | null;
}>;

export class ServerPool {
  private connections = new Map<string, ServerConnection>();
  private reconnecting = new Map<string, Promise<void>>();
  private pendingServers = new Map<string, Promise<void>>();
  private config: ResolvedConfig;
  private db: McxDb | null;
  private stderrBuffer = new StderrRingBuffer();
  /** Per-server tool-call limiters, keyed by name and invalidated when the spec string changes. */
  private rateLimiters = new Map<string, { source: string; limiter: RateLimiter | null; error?: Error }>();
  private connectFn: ConnectFn;
  private connectTimeoutMs: number;
  private logger: Logger;
  /** Set to true by closeAll() to prevent re-registration during shutdown. */
  private stopped = false;

  constructor(config: ResolvedConfig, db?: McxDb, connectFn?: ConnectFn, logger?: Logger, connectTimeoutMs?: number) {
    this.config = config;
    this.db = db ?? null;
    this.connectFn = connectFn ?? defaultConnect;
    this.connectTimeoutMs = connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.logger = logger ?? consoleLogger;
    // Pre-populate connection entries (disconnected, with cached tools if available)
    for (const [name, resolved] of config.servers) {
      const cachedTools = new Map<string, ToolInfo>();
      if (db) {
        for (const tool of db.getCachedTools(name)) {
          cachedTools.set(tool.name, tool);
        }
      }
      this.connections.set(name, {
        name,
        resolved,
        client: null,
        transport: null,
        tools: cachedTools,
        state: "disconnected",
        lastUsed: 0,
        inflight: 0,
      });
    }
  }

  /**
   * Register a pre-connected virtual server (e.g., _aliases).
   * Virtual servers survive updateConfig() and are reported with transport "virtual".
   */
  registerVirtualServer(name: string, client: Client, transport: Transport, tools?: Map<string, ToolInfo>): void {
    // Bail out if the pool is shutting down — closeAll() owns cleanup from here.
    // This prevents a double-close race where a crash-restarted virtual server
    // tries to close the old client while shutdown is also closing it (#691).
    if (this.stopped) return;

    // Disconnect existing connection if present
    const existing = this.connections.get(name);
    if (existing) {
      existing.client
        ?.close()
        .catch((e) => this.logger.warn(`[pool] client.close() failed replacing virtual server "${name}": ${e}`));
    }

    const toolMap = tools ?? new Map();
    this.connections.set(name, {
      name,
      resolved: { name, config: { command: "__virtual__" }, source: { file: "built-in", scope: "mcp-cli" } },
      client,
      transport,
      tools: toolMap,
      state: "connected",
      lastUsed: Date.now(),
      inflight: 0,
      virtual: true,
      planCapabilities: detectPlanCapabilities(toolMap),
    });
  }

  /**
   * Remove a virtual server from the pool without closing its client.
   * Use this when the virtual server's own stop() method handles cleanup,
   * so that closeAll() won't attempt a redundant close.
   */
  unregisterVirtualServer(name: string): void {
    const conn = this.connections.get(name);
    if (conn?.virtual) {
      this.connections.delete(name);
    }
  }

  /**
   * Register a virtual server that is still starting up.
   * The promise resolves when the server is ready and registered via registerVirtualServer().
   * Commands that need this server will await the promise; others proceed immediately.
   *
   * If the startup promise does not settle within `timeoutMs` (default 30s), the pending
   * entry is removed so the idle timer can proceed normally. The underlying startup may
   * still complete later and call registerVirtualServer() successfully.
   */
  registerPendingVirtualServer(name: string, startPromise: Promise<void>, timeoutMs = 30_000): void {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`startup timed out after ${timeoutMs}ms`)), timeoutMs);
      // Don't let the timer keep the process alive if everything else has exited
      (timer as NodeJS.Timeout).unref?.();
    });
    const tracked = Promise.race([startPromise, timeout])
      .catch((err) => {
        this.logger.error(`[pool] Pending virtual server "${name}" failed: ${err}`);
        // Create a placeholder connection so listServers() shows the error state
        this.connections.set(name, {
          name,
          resolved: { name, config: { command: "" }, source: { file: "built-in", scope: "mcp-cli" } },
          client: null,
          transport: null,
          tools: new Map(),
          state: "error",
          lastUsed: 0,
          inflight: 0,
          lastError: err instanceof Error ? err.message : String(err),
          virtual: true,
        });
      })
      .finally(() => {
        clearTimeout(timer);
        this.pendingServers.delete(name);
      });
    this.pendingServers.set(name, tracked);
  }

  /** Wait for all pending virtual server startups to settle (resolve or reject). */
  async awaitPendingServers(): Promise<void> {
    if (this.pendingServers.size > 0) {
      await Promise.allSettled([...this.pendingServers.values()]);
    }
  }

  /** Returns true if any virtual servers are still starting up. */
  hasPendingServers(): boolean {
    return this.pendingServers.size > 0;
  }

  /** Update config (e.g., after file change). Returns names of changed/added/removed servers. */
  updateConfig(config: ResolvedConfig): { added: string[]; removed: string[]; changed: string[] } {
    this.config = config;
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];

    // Add new servers, detect changed configs
    for (const [name, resolved] of config.servers) {
      const existing = this.connections.get(name);
      if (!existing) {
        added.push(name);
        this.connections.set(name, {
          name,
          resolved,
          client: null,
          transport: null,
          tools: new Map(),
          state: "disconnected",
          lastUsed: 0,
          inflight: 0,
        });
      } else if (!Bun.deepEquals(existing.resolved.config, resolved.config)) {
        changed.push(name);
        existing.resolved = resolved;
        // Reconnect if currently connected (skip if already reconnecting)
        if (existing.state === "connected" && !this.reconnecting.has(name)) {
          const reconnectPromise = this.disconnect(name)
            .then(() => {
              this.logger.info(`[pool] Reconnecting "${name}" after config change`);
              return this.ensureConnected(name);
            })
            .then(() => {})
            .catch((err) => {
              this.logger.error(`[pool] Failed to reconnect "${name}" after config change: ${err}`);
            })
            .finally(() => {
              this.reconnecting.delete(name);
            });
          this.reconnecting.set(name, reconnectPromise);
        }
      }
    }

    // Remove servers no longer in config (skip virtual servers)
    for (const [name, conn] of this.connections) {
      if (conn.virtual) continue;
      if (!config.servers.has(name)) {
        removed.push(name);
        this.disconnect(name).catch((e) =>
          this.logger.warn(`[pool] disconnect failed for removed server "${name}": ${e}`),
        );
        this.connections.delete(name);
      }
    }

    return { added, removed, changed };
  }

  /** Get or establish connection to a server */
  private async ensureConnected(name: string): Promise<ServerConnection> {
    // Wait for pending virtual server startup if not yet registered
    const pending = this.pendingServers.get(name);
    if (pending) await pending;

    const conn = this.connections.get(name);
    if (!conn) throw Object.assign(new Error(`Server "${name}" not found`), { code: IPC_ERROR.SERVER_NOT_FOUND });

    // Virtual servers cannot be reconnected via config — they must be
    // re-registered by the daemon code that manages them (e.g., ClaudeServer, AliasServer).
    if (conn.virtual && !conn.client) {
      const detail = conn.lastError ?? "server was disconnected and cannot be auto-reconnected";
      throw new Error(`Virtual server "${name}" failed to start: ${detail}`);
    }

    if (conn.state === "connected" && conn.client) {
      conn.lastUsed = Date.now();
      return conn;
    }

    // Deduplicate concurrent connection attempts
    if (conn.connectingPromise) return conn.connectingPromise;

    conn.connectingPromise = (async () => {
      conn.state = "connecting";

      // Auth provider is reusable across retries — create once
      let authProvider: OAuthClientProvider | undefined;
      const config = conn.resolved.config;
      if (this.db && (isSseConfig(config) || isHttpConfig(config))) {
        const { clientId, clientSecret, callbackPort, scope, headers } = config;
        // A plain key scan: `new Headers()` throws on a bad entry, and this is outside the try.
        const configuredAuthorization = Object.keys(headers ?? {}).some((key) => key.toLowerCase() === "authorization");
        authProvider = new McpOAuthProvider(name, config.url, this.db, {
          clientId,
          clientSecret,
          callbackPort,
          scope,
          configuredAuthorization,
        });
      }

      let lastErr: Error = new Error("Connection failed");
      const transportType = getTransportType(config);
      const maxRetries = transportType === "stdio" ? STDIO_CONNECT_MAX_RETRIES : CONNECT_MAX_RETRIES;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          // Connect with timeout to prevent permanent hang on unresponsive servers.
          // The AbortController force-closes the transport when the timeout fires,
          // which is critical for SSE (EventSource retries internally and never rejects).
          const ac = new AbortController();
          const timeoutMs = this.connectTimeoutMs;
          const timer = safeSetTimeout(() => ac.abort(), timeoutMs);
          // Register timeout rejection BEFORE connectFn so it wins the race
          // when both fire on the same abort event.
          const timeoutPromise = new Promise<never>((_, reject) => {
            ac.signal.addEventListener("abort", () =>
              reject(new Error(`Connection to "${name}" timed out after ${timeoutMs}ms`)),
            );
          });
          let result!: Awaited<ReturnType<ConnectFn>>;
          const connectPromise = this.connectFn(name, config, authProvider, ac.signal);
          try {
            result = await Promise.race([connectPromise, timeoutPromise]);
          } finally {
            clearTimeout(timer);
            // Suppress unhandled rejection from the abandoned connectFn promise.
            // When the timeout wins the race, connectFn's promise may later reject
            // (e.g. when transport.close() triggers an error in client.connect()).
            // Without this, each timed-out attempt leaks a promise + unhandled rejection.
            connectPromise.catch(() => {
              /* abandoned connect attempt; its late rejection is intentionally dropped, see above */
            });
          }
          const { client, transport, childPid: connectFnPid } = result;

          // Attach stderr capture (Node streams buffer in paused mode, so no data is lost)
          this.attachStderrCapture(name, transport, conn);

          conn.client = client;
          conn.transport = transport;
          conn.state = "connected";
          conn.lastUsed = Date.now();
          conn.lastError = undefined;

          // Cache stdio child PID so disconnect() can kill it even if the transport's
          // _process is cleared by a close event first.
          //
          // Prefer connectFnPid (captured synchronously inside connectFn before any
          // further await) over reading transport.pid here. By the time this line
          // executes there has been at least one event-loop yield (the Promise.race
          // resolution), during which the child may have exited and the SDK's close
          // handler may have cleared _process → pid becomes null (#2135).
          if (transport instanceof StdioClientTransport) {
            const pid = connectFnPid !== undefined ? connectFnPid : transport.pid;
            if (pid == null) {
              this.logger.warn(
                `[pool] Server "${name}": stdio child PID unavailable at connect time — process cleanup may be incomplete`,
              );
            }
            conn.cachedChildPid = pid;
            conn.cachedChildPidStartTime = pid != null ? getProcessStartTime(pid) : null;
            conn.cachedChildPidAt = pid != null ? Date.now() : undefined;
          }

          // Detect server crashes / transport close to reset stale "connected" state
          this.attachTransportLifecycle(name, transport, conn);

          // Cache tools on connect
          await this.refreshTools(conn);

          return conn;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err), { cause: err });

          if (attempt < maxRetries && isRetryableError(err, transportType)) {
            const delay = Math.min(CONNECT_INITIAL_DELAY_MS * 2 ** attempt, CONNECT_MAX_DELAY_MS);
            this.logger.warn(
              `[mcpd] Connection to "${name}" failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms: ${lastErr.message}`,
            );
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          break;
        }
      }

      conn.state = "error";
      const wrapped = wrapTransportError(name, conn.resolved.config, lastErr);
      conn.lastError = wrapped.message;
      throw wrapped;
    })().finally(() => {
      conn.connectingPromise = undefined;
    });

    return conn.connectingPromise;
  }

  /** Refresh cached tool list for a connection */
  private async refreshTools(conn: ServerConnection): Promise<void> {
    if (!conn.client) return;
    try {
      const tools = await this.fetchTools(conn.name, conn.client);
      conn.tools.clear();
      const { allowedTools, disabledTools } = conn.resolved.config;
      for (const tool of tools) {
        if (!isToolAllowed(tool.name, allowedTools, disabledTools)) continue;
        const inputSchema = (tool.inputSchema as Record<string, unknown>) ?? {};
        conn.tools.set(tool.name, {
          name: tool.name,
          server: conn.name,
          description: tool.description ?? "",
          inputSchema,
          signature: formatToolSignature(tool.name, inputSchema as JsonSchema),
        });
      }
      // Persist to SQLite cache
      if (this.db) {
        this.db.cacheTools(conn.name, [...conn.tools.values()]);
      }
      // Detect plan protocol capabilities from tool names
      conn.planCapabilities = detectPlanCapabilities(conn.tools);
    } catch (err) {
      this.logger.error(`[pool] Failed to list tools for "${conn.name}": ${err}`);
    }
  }

  /**
   * The tools a server offers. `Client.listTools()` sends nothing to a server
   * that did not declare the capability, and discards every page when the
   * pagination never ends; both cases ask for the first page directly.
   */
  private async fetchTools(name: string, client: Client) {
    if (client.getServerCapabilities()?.tools) {
      try {
        return (await client.listTools()).tools;
      } catch (err) {
        if (!(err instanceof SdkError && err.code === SdkErrorCode.ListPaginationExceeded)) throw err;
        this.logger.warn(`[pool] Server "${name}": tools/list pagination did not end, keeping the first page`);
      }
    }
    return (await client.request({ method: "tools/list" })).tools;
  }

  /** Attach a stderr listener to a stdio transport for capture and forwarding. */
  private attachStderrCapture(name: string, transport: Transport, conn: ServerConnection): void {
    // Only StdioClientTransport exposes a stderr stream
    const stdio = transport as unknown as { stderr: import("node:stream").Readable | null };
    if (typeof stdio.stderr?.on !== "function") return;

    const stream = stdio.stderr;
    let partial = "";

    const onData = (chunk: Buffer | string) => {
      const text = partial + chunk.toString();
      const lines = text.split("\n");
      // Last element is a partial line (or empty if text ended with \n)
      partial = lines.pop() ?? "";

      for (const line of lines) {
        if (line === "") continue;
        const entry = this.stderrBuffer.push(name, line);
        safeStderrWrite(`[${name}] ${line}\n`);
        this.db?.insertServerLog(name, line, entry.timestamp);
      }
    };

    stream.on("data", onData);

    conn.stderrCleanup = () => {
      stream.removeListener("data", onData);
      // Flush any remaining partial line
      if (partial) {
        const entry = this.stderrBuffer.push(name, partial);
        safeStderrWrite(`[${name}] ${partial}\n`);
        this.db?.insertServerLog(name, partial, entry.timestamp);
        partial = "";
      }
    };
  }

  /** Attach onclose/onerror handlers to detect server crashes and reset state. */
  private attachTransportLifecycle(name: string, transport: Transport, conn: ServerConnection): void {
    const reset = (reason: string) => {
      if (conn.state === "connected") {
        this.logger.warn(`[pool] Server "${name}" transport ${reason}, resetting connection state`);
        conn.state = "disconnected";
        conn.client = null;
        conn.transport = null;
      }
    };

    transport.onclose = () => reset("closed");
    transport.onerror = (err: Error) => {
      conn.lastError = err.message;
      reset(`error: ${err.message}`);
    };
  }

  /** Get recent stderr lines for a server from the in-memory ring buffer. */
  getStderrLines(server: string, limit?: number): Array<{ timestamp: number; line: string }> {
    return this.stderrBuffer.getLines(server, limit);
  }

  /** Subscribe to new stderr lines across all servers. Returns an unsubscribe function. */
  subscribeStderr(fn: (server: string, entry: { timestamp: number; line: string }) => void): () => void {
    return this.stderrBuffer.subscribe(fn);
  }

  /**
   * Rate-limit status for the status report. A malformed spec is reported as an
   * error rather than thrown — `mcx status` must never fail on bad config, but
   * it must not render a server whose every call is failing as unthrottled.
   */
  private rateLimitStatus(serverName: string): ServerRateLimitStatus | undefined {
    let limiter: RateLimiter | null;
    try {
      limiter = this.rateLimiter(serverName);
    } catch (err) {
      const configured = this.connections.get(serverName)?.resolved.config.rateLimit;
      return {
        limit: rateLimitSource(serverName, configured),
        utilization: 0,
        queueDepth: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!limiter) return undefined;
    return {
      limit: limiter.spec.source,
      utilization: limiter.utilization(),
      queueDepth: limiter.queueDepth,
      maxQueue: limiter.maxQueue,
    };
  }

  /** List all configured servers with status */
  listServers(): ServerStatus[] {
    const servers: ServerStatus[] = [...this.connections.values()].map((conn) => {
      const recent = this.stderrBuffer.getLines(conn.name, 3);
      const recentStderr = recent.length > 0 ? recent.map((l) => l.line) : undefined;
      return {
        name: conn.name,
        transport: conn.virtual ? ("virtual" as const) : getTransportType(conn.resolved.config),
        state: conn.state,
        toolCount: conn.tools.size,
        lastUsed: conn.lastUsed || undefined,
        lastError: conn.lastError,
        source: conn.resolved.source.file,
        recentStderr,
        planCapabilities: conn.planCapabilities,
        rateLimit: this.rateLimitStatus(conn.name),
      };
    });

    // Include pending virtual servers that haven't registered yet
    for (const name of this.pendingServers.keys()) {
      if (!this.connections.has(name)) {
        servers.push({
          name,
          transport: "virtual",
          state: "connecting",
          toolCount: 0,
          source: "built-in",
        });
      }
    }

    return servers;
  }

  /** List tools for a specific server. Returns cached tools if available, connects only if no cache. */
  async listTools(serverName?: string): Promise<ToolInfo[]> {
    if (serverName) {
      // Wait for pending virtual server startup before checking connections
      const pending = this.pendingServers.get(serverName);
      if (pending) await pending;

      const conn = this.connections.get(serverName);
      if (!conn)
        throw Object.assign(new Error(`Server "${serverName}" not found`), { code: IPC_ERROR.SERVER_NOT_FOUND });

      // Return cached tools if we have any (from connect or SQLite)
      if (conn.tools.size > 0) return [...conn.tools.values()];

      // No cache — must connect to discover tools
      const connected = await this.ensureConnected(serverName);
      return [...connected.tools.values()];
    }

    // Wait for any pending virtual servers before listing all tools
    await this.awaitPendingServers();

    // List all — return cached tools, connect only servers with no cache
    const results: ToolInfo[] = [];
    const needConnect: string[] = [];

    for (const [name, conn] of this.connections) {
      if (conn.tools.size > 0) {
        results.push(...conn.tools.values());
      } else {
        needConnect.push(name);
      }
    }

    if (needConnect.length > 0) {
      const settled = await Promise.allSettled(needConnect.map((name) => this.ensureConnected(name)));
      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i];
        if (outcome.status === "fulfilled") {
          results.push(...outcome.value.tools.values());
        }
        // Silently skip connection failures — we already have tools from other servers
      }
    }

    return results;
  }

  /** Get info for a specific tool */
  async getToolInfo(serverName: string, toolName: string): Promise<ToolInfo> {
    const conn = await this.ensureConnected(serverName);
    const tool = conn.tools.get(toolName);
    if (!tool) {
      const available = [...conn.tools.keys()].join(", ");
      throw new Error(`Tool "${toolName}" not found on server "${serverName}". Available: ${available}`);
    }
    return tool;
  }

  /**
   * Limiter enforcing this server's configured tool-call rate, or null when
   * unlimited. Throws when the configured spec is malformed — a typo should be
   * loud rather than silently unthrottled.
   */
  private rateLimiter(serverName: string): RateLimiter | null {
    const configured = this.connections.get(serverName)?.resolved.config.rateLimit;
    const source = rateLimitSource(serverName, configured);
    const cached = this.rateLimiters.get(serverName);
    if (cached && cached.source === source) {
      if (cached.error) throw cached.error;
      return cached.limiter;
    }

    if (source === "") {
      this.rateLimiters.set(serverName, { source, limiter: null });
      return null;
    }

    try {
      const limiter = new RateLimiter(parseRateLimit(source), { label: `"${serverName}"` });
      this.rateLimiters.set(serverName, { source, limiter });
      return limiter;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(`[pool] server "${serverName}": ${error.message}`);
      this.rateLimiters.set(serverName, { source, limiter: null, error });
      throw error;
    }
  }

  /**
   * Wait for this server's rate-limit slot, if one is configured. One slot is
   * spent per logical callTool: the reconnect retry deliberately does not
   * re-acquire, since it is a resend of a call already accounted for. That is
   * also why a queued waiter's connection must not be reaped underneath it —
   * the resulting reconnect would be a second transmission on one slot.
   *
   * The wait lives inside the caller's deadline and is abortable, so a call the
   * caller has already given up on is never performed — a late write to an
   * external system silently duplicates whatever the caller's retry did.
   */
  private async awaitRateLimit(
    serverName: string,
    options: { deadlineMs: number; signal?: AbortSignal; onWait?: (waitedMs: number) => void },
  ): Promise<void> {
    const limiter = this.rateLimiter(serverName);
    if (!limiter) return;

    const waitedMs = await limiter.acquire({ deadlineMs: options.deadlineMs, signal: options.signal });
    if (waitedMs <= 0) return;

    const labels = { server: serverName };
    metrics.counter("mcpd_rate_limit_throttled_total", labels).inc();
    metrics.histogram("mcpd_rate_limit_wait_ms", labels).observe(waitedMs);
    options.onWait?.(waitedMs);
  }

  /** Call a tool on a server. Auto-retries once on transient errors (connection lost, timeout). */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs: number = MCP_TOOL_TIMEOUT_MS,
    options: {
      onRateLimitWait?: (waitedMs: number) => void;
      signal?: AbortSignal;
      /**
       * MCP `_meta` for this request. Out-of-band request context that the caller's
       * `arguments` cannot reach — used to carry the resolved domain into virtual servers
       * (see `DOMAIN_META_KEY`). Never populated from session-supplied input.
       */
      meta?: Record<string, unknown>;
    } = {},
  ): Promise<unknown> {
    // One deadline spans the queued rate-limit wait *and* the call itself, so
    // a timeout bounds the whole operation the caller is blocked on.
    const deadlineMs = Date.now() + timeoutMs;
    const conn = await this.ensureConnected(serverName);
    if (!conn.client) throw new Error(`Not connected to "${serverName}"`);
    // Connect is inside the deadline on purpose — the caller is blocked for the
    // whole operation, so a cold stdio server that burns the budget must make
    // the call fail, not dispatch late. Checked here (rather than only at the
    // dispatch below) so the error names connect as what consumed it.
    callBudgetMs(deadlineMs, serverName, toolName, "connecting to the server");

    // Marks the server busy for the whole operation including the queued wait,
    // so an idle sweep cannot reap the connection out from under a waiter: the
    // reconnect path would then run without a slot of its own.
    conn.inflight++;
    try {
      await this.awaitRateLimit(serverName, {
        deadlineMs,
        signal: options.signal,
        onWait: options.onRateLimitWait,
      });

      // The signal is never handed to the SDK, so this is the last point at
      // which an abort that landed during the queued wait is still observable.
      if (options.signal?.aborted) {
        throw new Error(`Caller aborted before "${toolName}" was sent to "${serverName}" — call not made`);
      }
      // Re-read the client: a config reload can disconnect the server during a
      // wait that now lasts as long as the caller's budget.
      const client = conn.client;
      if (!client) throw new Error(`Not connected to "${serverName}" — disconnected while queued`);
      const budgetMs = callBudgetMs(deadlineMs, serverName, toolName, "queued for a rate-limit slot");

      const callParams = { name: toolName, arguments: args, ...(options.meta ? { _meta: options.meta } : {}) };

      try {
        return await client.callTool(callParams, { timeout: budgetMs });
      } catch (err) {
        const explained = explainOAuthConfigError(serverName, err);
        if (explained) throw explained;
        // Surface non-transient errors immediately (auth, config, etc.)
        if (!isTransientCallError(err)) throw err;

        this.logger.error(
          `[mcpd] callTool "${toolName}" on "${serverName}" failed with transient error, reconnecting: ${err instanceof Error ? err.message : String(err)}`,
        );

        // Attempt one reconnect + retry
        await this.disconnect(serverName);
        const reconnected = await this.ensureConnected(serverName);
        if (!reconnected.client) throw new Error(`Reconnect to "${serverName}" failed`);

        return await reconnected.client.callTool(callParams, {
          timeout: callBudgetMs(deadlineMs, serverName, toolName, "reconnecting after a transient failure"),
        });
      }
    } finally {
      conn.inflight--;
      conn.lastUsed = Date.now();
    }
  }

  /** Search tools across all servers by pattern (case-insensitive substring) */
  async grepTools(pattern: string): Promise<ToolInfo[]> {
    const allTools = await this.listTools();
    const regex = searchRegex(pattern);
    return allTools.filter((t) => regex.test(t.name) || regex.test(t.description));
  }

  /** Disconnect a specific server */
  async disconnect(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) return;

    // Use the PID cached at connect time — avoids reading conn.transport.pid after
    // the transport's close event may have already cleared _process (setting pid → null).
    // Use !== undefined (not ??) so a cached null (process died before PID was readable)
    // does NOT fall through to the live transport.pid read, which would also return null.
    // undefined = PID was never cached (non-stdio or connection never established).
    // null     = PID was cached but was null at cache time (process died during startup).
    const childPid =
      conn.cachedChildPid !== undefined
        ? conn.cachedChildPid
        : conn.transport instanceof StdioClientTransport
          ? conn.transport.pid
          : null;
    const pidStartTime =
      conn.cachedChildPidStartTime !== undefined
        ? conn.cachedChildPidStartTime
        : childPid != null
          ? getProcessStartTime(childPid)
          : null;
    const cachedAtMs = conn.cachedChildPidAt;

    // Flush and detach stderr listener
    if (conn.stderrCleanup) {
      conn.stderrCleanup();
      conn.stderrCleanup = undefined;
    }

    try {
      await conn.client?.close();
    } catch {
      // ignore close errors
    }

    // Kill stdio child process if it's still alive after transport close.
    // StdioClientTransport closes stdin/stdout but children with active timers
    // (e.g. keepalive intervals) won't exit, causing process leaks (#940).
    // Uses SIGTERM → poll → SIGKILL escalation with PID ownership verification.
    if (childPid != null) {
      await killPid(childPid, this.logger, { pidStartTime, cachedAtMs });
    } else if (isStdioConfig(conn.resolved.config) && !conn.virtual) {
      this.logger.warn(`[pool] Server "${name}": no PID available — cannot verify stdio child cleanup`);
    }

    conn.client = null;
    conn.transport = null;
    conn.cachedChildPid = null;
    conn.cachedChildPidStartTime = null;
    conn.cachedChildPidAt = undefined;
    conn.state = "disconnected";
    conn.tools.clear();
  }

  /** Restart a server (disconnect + reconnect) */
  async restart(name?: string): Promise<void> {
    if (name) {
      await this.disconnect(name);
      await this.ensureConnected(name);
    } else {
      // Restart all connected non-virtual servers in parallel.
      // Virtual servers cannot be reconnected via config — they must be
      // re-registered by the daemon code that manages them.
      const connected = [...this.connections.entries()].filter(([, c]) => c.state === "connected" && !c.virtual);
      const results = await Promise.allSettled(
        connected.map(async ([serverName]) => {
          await this.disconnect(serverName);
          await this.ensureConnected(serverName);
        }),
      );
      for (const [i, result] of results.entries()) {
        if (result.status === "rejected") {
          this.logger.error(`[pool] Failed to restart "${connected[i][0]}": ${result.reason}`);
        }
      }
    }
  }

  /** Disconnect all servers */
  async closeAll(): Promise<void> {
    this.stopped = true;
    for (const name of this.connections.keys()) {
      await this.disconnect(name);
    }
  }

  /** Get cached tools for a server without connecting. Returns undefined if server not found. */
  getCachedTools(name: string): ToolInfo[] | undefined {
    const conn = this.connections.get(name);
    if (!conn) return undefined;
    return [...conn.tools.values()];
  }

  /** Get the URL of a remote server, or undefined for stdio */
  getServerUrl(name: string): string | undefined {
    const conn = this.connections.get(name);
    if (!conn) return undefined;
    const config = conn.resolved.config;
    if (isSseConfig(config) || isHttpConfig(config)) return config.url;
    return undefined;
  }

  /** Get the McxDb instance */
  getDb(): McxDb | null {
    return this.db;
  }

  /** Get the resolved config for a server by name */
  getServerConfig(name: string): ServerConfig | undefined {
    return this.connections.get(name)?.resolved.config;
  }

  /**
   * Get names of servers idle longer than the threshold. A server with calls in
   * flight is never idle, even when `lastUsed` is stale — `lastUsed` only
   * advances when a call finishes, so a long call (or a long rate-limit wait)
   * would otherwise look idle and get its connection reaped mid-flight.
   *
   * `transports` narrows the sweep to specific transport types. Virtual servers
   * are never returned: they are owned by daemon code, not by config, and
   * `ensureConnected` cannot rebuild one (see the guard in `ensureConnected`).
   */
  getIdleServers(thresholdMs: number, transports?: ReadonlySet<"stdio" | "http" | "sse">): string[] {
    const now = Date.now();
    return [...this.connections.entries()]
      .filter(([, c]) => {
        if (c.state !== "connected" || c.inflight !== 0 || c.lastUsed <= 0) return false;
        if (now - c.lastUsed <= thresholdMs) return false;
        if (!transports) return true;
        if (c.virtual) return false;
        return transports.has(getTransportType(c.resolved.config));
      })
      .map(([name]) => name);
  }

  /**
   * Disconnect HTTP servers that have been idle past the threshold.
   *
   * Nothing consumes the connection while it is idle — `ensureConnected()` runs
   * at the head of every `callTool`/`listTools`, so the next call reconnects
   * transparently. Holding the socket open buys nothing and costs a live
   * notification stream against the remote server (#3447).
   *
   * Scoped to `http` deliberately: a stdio server is a child process whose
   * respawn cost is real and whose liveness is genuinely meaningful, and `sse`
   * has different reconnect semantics that this change does not cover.
   *
   * @returns the names actually disconnected.
   */
  async reapIdleHttpServers(thresholdMs: number): Promise<string[]> {
    const idle = this.getIdleServers(thresholdMs, HTTP_ONLY);
    const reaped: string[] = [];
    for (const name of idle) {
      try {
        await this.disconnect(name);
        // `disconnect()` clears the in-memory tool map. An idle reap is meant to
        // be invisible, so put the cached tools back — otherwise `mcx ls` reports
        // 0 tools for a server that is merely asleep. The db cache is the same
        // source the constructor pre-populates from.
        this.restoreCachedTools(name);
        reaped.push(name);
        this.logger.debug(`[pool] Disconnected idle HTTP server "${name}" (idle > ${thresholdMs}ms)`);
      } catch (e) {
        this.logger.warn(`[pool] Failed to disconnect idle server "${name}": ${e}`);
      }
    }
    if (reaped.length > 0) metrics.counter("mcpd_idle_http_disconnects_total").inc(reaped.length);
    return reaped;
  }

  /** Repopulate a disconnected server's tool map from the persistent cache. */
  private restoreCachedTools(name: string): void {
    const conn = this.connections.get(name);
    if (!conn || !this.db) return;
    for (const tool of this.db.getCachedTools(name)) {
      conn.tools.set(tool.name, tool);
    }
  }
}

/** Transport filter for the idle sweep — see `reapIdleHttpServers`. */
const HTTP_ONLY: ReadonlySet<"stdio" | "http" | "sse"> = new Set(["http"] as const);

/** Smallest budget worth dispatching an MCP call with. */
const MIN_CALL_BUDGET_MS = 1;

/**
 * Thrown when the caller's deadline is gone before the call could be sent. The
 * caller has already timed out, so dispatching would write to the upstream
 * server after a retry had been issued.
 */
export class CallDeadlineExceededError extends Error {
  constructor(
    readonly serverName: string,
    readonly toolName: string,
    readonly overshootMs: number,
    spentOn: string,
  ) {
    super(
      `Deadline for "${toolName}" on "${serverName}" was exhausted ${Math.round(overshootMs)}ms ago while ${spentOn} — call not made`,
    );
    this.name = "CallDeadlineExceededError";
  }
}

/**
 * Milliseconds left before an absolute deadline, for use as an MCP call timeout.
 *
 * Refuses rather than floors. Flooring at a positive value ("just give it 1ms")
 * inverts the intent: the SDK arms its timer *before* writing to the transport,
 * so a 1ms timeout still delivers the request upstream and only then reports a
 * timeout to the caller — the exact duplicate-write this deadline exists to
 * prevent. An exhausted budget is an error, not a very short call.
 */
function callBudgetMs(deadlineMs: number, serverName: string, toolName: string, spentOn: string): number {
  const remaining = deadlineMs - Date.now();
  if (remaining < MIN_CALL_BUDGET_MS) {
    throw new CallDeadlineExceededError(serverName, toolName, -remaining, spentOn);
  }
  return remaining;
}

// -- Stderr safety --

/**
 * Write to stderr, silently swallowing EPIPE when the parent terminal has disconnected.
 * @internal Exported for testing only.
 */
export function safeStderrWrite(data: string): void {
  try {
    process.stderr.write(data);
  } catch {
    // EPIPE: parent terminal disconnected — don't crash the daemon
  }
}

// -- Retry classification --

const RETRYABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENOTFOUND",
  "EPIPE",
  "EAI_AGAIN",
]);

/**
 * Classify whether a connection error is transient and worth retrying.
 *
 * When `transport` is "stdio", process crashes during startup (exit code,
 * killed, spawn errors) are considered retryable — transient issues like
 * `npx -y` download failures may succeed on retry. Permanent failures
 * (ENOENT, EACCES) are still excluded.
 */
export function isRetryableError(err: unknown, transport?: "stdio" | "http" | "sse"): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  const code = (err as NodeJS.ErrnoException).code;

  // System-level transient network errors
  if (code && RETRYABLE_CODES.has(code)) return true;

  // Fetch-style network errors (no system code)
  if (msg.includes("fetch failed") || msg.includes("socket hang up")) return true;

  // NOT retryable: auth failures, bad config, command not found, permission denied
  if (code === "ENOENT" || code === "EACCES") return false;
  if (msg.includes("401") || msg.includes("403") || msg.includes("not found") || msg.includes("permission denied")) {
    return false;
  }

  // Stdio-specific: process crash during startup is worth one retry
  if (transport === "stdio") {
    if (
      msg.includes("exited") ||
      msg.includes("exit code") ||
      msg.includes("killed") ||
      msg.includes("spawn") ||
      msg.includes("crashed") ||
      msg.includes("signal")
    ) {
      return true;
    }
  }

  return false;
}

// -- Environment allowlist --

/**
 * Minimal set of environment variables passed to stdio child processes.
 * Only these vars are inherited from the daemon's process.env — all others
 * (AWS_*, GITHUB_TOKEN, SSH_AUTH_SOCK, etc.) are excluded unless explicitly
 * configured in the server's `env` block.
 */
export const BASE_ENV_ALLOWLIST: ReadonlyArray<string> = [
  "PATH",
  "HOME",
  "TERM",
  "LANG",
  "SHELL",
  "USER",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
];

/**
 * Build the environment object for a stdio child process.
 *
 * Returns only: (a) allowlisted base vars from `parentEnv`, plus
 * (b) explicitly configured vars from `configuredEnv`. This prevents
 * leaking secrets (AWS credentials, GitHub tokens, etc.) to child servers.
 *
 * @internal Exported for testing only.
 */
export function buildChildEnv(
  parentEnv: Record<string, string | undefined>,
  configuredEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};

  // (a) Only inherit allowlisted vars from the parent process
  for (const key of BASE_ENV_ALLOWLIST) {
    const value = parentEnv[key];
    if (value !== undefined) env[key] = value;
  }

  // (b) Merge explicitly configured vars (these may override allowlisted ones)
  if (configuredEnv) Object.assign(env, configuredEnv);

  return env;
}

/**
 * Classify whether a callTool error is transient and worth a single reconnect + retry.
 *
 * Covers the same network-level codes as `isRetryableError` plus patterns that indicate
 * a stale or broken connection (e.g., the MCP server disconnected between calls).
 *
 * Auth errors, config errors, and application-level failures are NOT transient.
 */
export function isTransientCallError(err: unknown): boolean {
  // All connection-level retryable errors are also transient call errors
  if (isRetryableError(err)) return true;

  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();

  // NOT transient: auth failures, bad config, missing tools/servers
  if (
    (err instanceof SdkHttpError && (err.status === 401 || err.status === 403)) ||
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("unauthorized") ||
    msg.includes("forbidden") ||
    msg.includes("not found") ||
    msg.includes("permission denied") ||
    msg.includes("invalid") ||
    msg.includes("not allowed")
  ) {
    return false;
  }

  // A request the HTTP transport could not complete: a dropped session, a gateway error.
  if (
    err instanceof SdkHttpError ||
    (err instanceof SdkError && err.code === SdkErrorCode.ClientHttpUnexpectedContent)
  ) {
    return true;
  }

  // Stale connection / disconnected patterns
  if (
    msg.includes("closed") ||
    msg.includes("disconnected") ||
    msg.includes("connection lost") ||
    msg.includes("broken pipe") ||
    msg.includes("stream") ||
    msg.includes("aborted") ||
    msg.includes("transport") ||
    msg.includes("eof") ||
    msg.includes("reset")
  ) {
    return true;
  }

  return false;
}

// -- Transport factories --

async function defaultConnect(
  name: string,
  config: ServerConfig,
  authProvider?: OAuthClientProvider,
  signal?: AbortSignal,
): ReturnType<ConnectFn> {
  const transport = createTransport(name, config, authProvider);
  const client = new Client(
    { name: `mcp-cli/${name}`, version: "0.1.0" },
    { jsonSchemaValidator: lenientSchemaValidator() },
  );

  // When the signal fires (timeout), force-close the transport to abort
  // hanging connections — especially SSE EventSource which retries internally.
  if (signal) {
    const onAbort = () =>
      transport.close().catch((e) => console.warn(`[ServerPool] transport.close() failed on abort for "${name}":`, e));
    signal.addEventListener("abort", onAbort, { once: true });
  }

  await client.connect(transport);
  // Capture PID synchronously here — before returning — so the caller receives
  // it without an intervening event-loop yield. The SDK's close handler clears
  // _process (and thus transport.pid) as soon as the child exits, so reading
  // transport.pid after any await in the caller can race with that handler (#2135).
  const childPid = transport instanceof StdioClientTransport ? transport.pid : undefined;
  return { client, transport, childPid };
}

/**
 * Largest single message accepted from a stdio server. The SDK defaults to 10 MiB and
 * drops the connection beyond it, which large tool results (screenshots, dumps) exceed.
 */
const STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

class InvalidHeaderError extends Error {}

/**
 * Rejects a header `fetch` would refuse, without repeating its value. A name is
 * quoted only when it is well formed: a malformed one may hold the whole line.
 */
function assertValidHeaders(headers: Record<string, string> | undefined): void {
  for (const [index, [key, value]] of Object.entries(headers ?? {}).entries()) {
    const wellFormed = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key);
    try {
      new Headers([[key, value]]);
    } catch {
      throw new InvalidHeaderError(
        wellFormed
          ? `the configured value of header "${key}" is not a valid HTTP header value`
          : `configured header number ${index + 1} does not have a valid HTTP header name`,
      );
    }
  }
}

function createTransport(name: string, config: ServerConfig, authProvider?: OAuthClientProvider): Transport {
  if (isStdioConfig(config)) {
    const mergedEnv = buildChildEnv(process.env as Record<string, string | undefined>, config.env);

    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: mergedEnv,
      cwd: config.cwd,
      stderr: "pipe",
      maxBufferSize: STDIO_MAX_MESSAGE_BYTES,
    });
  }

  if (isHttpConfig(config)) {
    assertValidHeaders(config.headers);
    return new StreamableHTTPClientTransport(new URL(config.url), {
      authProvider,
      skipIssuerMetadataValidation: config.skipIssuerMetadataValidation === true,
      requestInit: config.headers ? { headers: config.headers } : undefined,
      // #3447: the SDK reopens the standalone notification stream forever, with
      // no reachable cap and no error, when a server closes it on every open.
      // We consume no server-initiated notifications, so the guard answers that
      // GET locally with a 405 and the SDK stops reopening it.
      fetch: createHttpStreamGuard(name, {
        onSuppress: ({ server, reason, reopens, windowMs }) => {
          metrics.counter("mcpd_http_notification_stream_suppressed_total", { reason }).inc();
          const detail =
            reason === "stateless"
              ? "server issued no mcp-session-id (stateless)"
              : `stream reopened ${reopens} times in ${windowMs}ms`;
          console.warn(`[pool] Server "${server}": notification stream suppressed — ${detail}`);
        },
      }),
    });
  }

  if (isSseConfig(config)) {
    assertValidHeaders(config.headers);
    return new SSEClientTransport(new URL(config.url), {
      authProvider,
      skipIssuerMetadataValidation: config.skipIssuerMetadataValidation === true,
      requestInit: config.headers ? { headers: config.headers } : undefined,
    });
  }

  throw new Error(`Unknown transport type for config: ${JSON.stringify(config)}`);
}

// -- Error wrapping --

/**
 * Walk the `.cause` chain of an error looking for a system error code
 * (e.g., ECONNREFUSED, ENOTFOUND). The MCP SDK often wraps the original
 * system error as a `cause`, stripping the code from the outer error.
 * @internal Exported for testing only.
 */
export function findCauseCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 10; depth++) {
    if (!(current instanceof Error)) break;
    const code = (current as unknown as Record<string, unknown>).code;
    if (typeof code === "string" && code.length > 0) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Inspect a transport-level error and return a new Error with an actionable,
 * user-friendly message that includes the server name and hints for resolution.
 * @internal Exported for testing only.
 */
export function wrapTransportError(serverName: string, config: ServerConfig, raw: unknown): Error {
  const err = raw instanceof Error ? raw : new Error(String(raw));
  const msg = err.message.toLowerCase();

  // Extract system error code — check the error itself and its cause chain
  const code: string | undefined =
    ((err as unknown as Record<string, unknown>).code as string | undefined) ?? findCauseCode(err);

  const prefix = `Server "${serverName}"`;

  // These already say what to change, and their text must not reach the matching below.
  if (err instanceof InvalidHeaderError) return new Error(`${prefix} failed: ${err.message}`);
  const oauthConfigError = explainOAuthConfigError(serverName, err);
  if (oauthConfigError) return oauthConfigError;

  if (isStdioConfig(config)) {
    if (code === "ENOENT" || msg.includes("not found") || msg.includes("enoent")) {
      return new Error(
        `${prefix} failed: command "${config.command}" not found. Check that it's installed and on your PATH.`,
      );
    }
    if (code === "EACCES" || msg.includes("permission denied") || msg.includes("eacces")) {
      return new Error(`${prefix} failed: permission denied for "${config.command}". Check file permissions.`);
    }
    if (
      msg.includes("exited") ||
      msg.includes("exit code") ||
      msg.includes("killed") ||
      msg.includes("spawn") ||
      msg.includes("connection closed")
    ) {
      return new Error(
        `${prefix} process exited unexpectedly. Check server logs or run the command manually: ${config.command} ${(config.args ?? []).join(" ")}`,
      );
    }
    // Generic stdio fallback
    return new Error(`${prefix} failed (stdio): ${err.message}`);
  }

  // HTTP and SSE share most network-level errors
  const url = (config as { url: string }).url;

  // Matched first: the redirect target is server-chosen text and may contain "401",
  // "ssl" and so on. The SDK's own wording names a transport option users cannot set.
  const redirect = /redirect to (?:plain http not followed; try \S+ instead|\S+ not followed)/i.exec(err.message);
  if (redirect) {
    return new Error(
      `${prefix} failed: ${redirect[0]}. mcx only follows redirects that stay on the same origin; if you trust the target, configure it as the URL.`,
    );
  }

  // SDK wraps ECONNREFUSED/ENOTFOUND as "Unable to connect" — check cause chain
  // to distinguish DNS failures from connection refused
  if (code === "ENOTFOUND" || msg.includes("enotfound") || msg.includes("getaddrinfo")) {
    return new Error(`${prefix} failed: DNS lookup failed for ${url}. Check the URL and your network connection.`);
  }
  if (
    code === "ECONNREFUSED" ||
    msg.includes("econnrefused") ||
    msg.includes("connection refused") ||
    msg.includes("unable to connect")
  ) {
    return new Error(`${prefix} failed: could not connect to ${url}. Is the server running?`);
  }
  if (
    msg.includes("certificate") ||
    msg.includes("ssl") ||
    msg.includes("tls") ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  ) {
    return new Error(`${prefix} failed: TLS/certificate error connecting to ${url}. ${err.message}`);
  }
  if (msg.includes("401") || msg.includes("unauthorized")) {
    return new Error(`${prefix} auth failed (401). Run "mcx auth ${serverName}" to re-authenticate.`);
  }
  if (msg.includes("403") || msg.includes("forbidden")) {
    return new Error(
      `${prefix} auth failed (403 Forbidden). Run "mcx auth ${serverName}" to re-authenticate or check your permissions.`,
    );
  }
  if (msg.includes("timeout") || code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") {
    return new Error(
      `${prefix} failed: connection to ${url} timed out. Check network connectivity and server availability.`,
    );
  }

  // SSE-specific
  if (isSseConfig(config) && (msg.includes("stream") || msg.includes("event source") || msg.includes("eventsource"))) {
    return new Error(`${prefix} SSE stream error from ${url}: ${err.message}`);
  }

  // Generic network fallback
  const transport = isHttpConfig(config) ? "http" : "sse";
  return new Error(`${prefix} failed (${transport}): ${err.message}`);
}

// -- Utility --

/** Case-insensitive substring regex for grepTools search (unanchored). */
function searchRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(escaped, "i");
}

/**
 * Scan a server's tool map for plan protocol tool names and return the
 * detected capabilities. Returns `undefined` if no plan tools are found
 * (server does not speak the plan protocol at all).
 *
 * Tool-to-capability mapping:
 *   list_plans      → "list"
 *   get_plan        → "get"
 *   get_plan_step   → "get"
 *   advance_plan    → "advance"
 *   abort_plan      → "abort"
 *   get_plan_metrics→ "metrics"
 *
 * @internal Exported for testing only.
 */
export function detectPlanCapabilities(tools: Map<string, ToolInfo>): PlanProtocolCapability | undefined {
  const capSet = new Set<PlanCapability>();

  if (tools.has("list_plans")) capSet.add("list");
  if (tools.has("get_plan") || tools.has("get_plan_step")) capSet.add("get");
  if (tools.has("advance_plan")) capSet.add("advance");
  if (tools.has("abort_plan")) capSet.add("abort");
  if (tools.has("get_plan_metrics")) capSet.add("metrics");

  if (capSet.size === 0) return undefined;
  return { capabilities: [...capSet] };
}

/** Check if a tool passes allowedTools/disabledTools glob filters.
 *  Uses Bun.Glob for anchored, case-sensitive matching. */
function isToolAllowed(name: string, allowed?: string[], disabled?: string[]): boolean {
  // disabledTools takes precedence
  if (disabled?.length) {
    for (const pattern of disabled) {
      if (new Bun.Glob(pattern).match(name)) return false;
    }
  }
  // If allowedTools is set, tool must match at least one pattern
  if (allowed?.length) {
    for (const pattern of allowed) {
      if (new Bun.Glob(pattern).match(name)) return true;
    }
    return false;
  }
  return true;
}

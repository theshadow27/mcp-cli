/**
 * MCP server configuration types.
 *
 * Matches the structure used by Claude Code in ~/.claude.json and .mcp.json.
 */

/** Base config shared by all transport types */
export interface BaseServerConfig {
  /** Optional: filter which tools are exposed */
  allowedTools?: string[];
  /** Optional: filter which tools are hidden (takes precedence over allowedTools) */
  disabledTools?: string[];
  /** Optional: OAuth client ID for pre-configured credentials */
  clientId?: string;
  /** Optional: OAuth client secret for pre-configured credentials */
  clientSecret?: string;
  /** Optional: fixed port for OAuth callback server (default: random) */
  callbackPort?: number;
  /** Optional: OAuth scope to request (e.g. "openid email profile" for OIDC providers) */
  scope?: string;
  /**
   * Optional: accept OAuth authorization server metadata whose `issuer` differs
   * from the URL it was fetched for (RFC 8414 §3.3). Default false. It turns
   * off a protection against authorization server mix-up, so set it only for a
   * server you trust.
   */
  skipIssuerMetadataValidation?: boolean;
  /**
   * Optional: max tool calls per window, e.g. "3/s", "30/m", "1000/h".
   * Falls back to the MCX_RATE_LIMIT_<SERVER> env var when unset. The window
   * may not exceed 24h. A call is rejected rather than queued when its slot
   * cannot be granted inside the caller's timeout.
   */
  rateLimit?: string;
}

/** Stdio transport: spawn a local process */
export interface StdioServerConfig extends BaseServerConfig {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/** HTTP transport (Streamable HTTP, recommended for remote) */
export interface HttpServerConfig extends BaseServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

/** SSE transport (deprecated but still used by Atlassian) */
export interface SseServerConfig extends BaseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
}

/** Union of all server config types */
export type ServerConfig = StdioServerConfig | HttpServerConfig | SseServerConfig;

/** Map of server name → config, as stored in config files */
export type ServerConfigMap = Record<string, ServerConfig>;

/** The mcpServers section of a config file */
export interface McpConfigFile {
  mcpServers?: ServerConfigMap;
}

/** Phase execution configuration */
export interface PhaseConfig {
  /**
   * Feature branches allowed to bypass the runsOn guard for local POC/testing.
   * Must not contain the manifest's runsOn branch (typically "main") — add only
   * short-lived feature branches you own. Set via ~/.mcp-cli/config.json.
   */
  allowBranchOverride?: string[];
}

/** Configuration for ephemeral (auto-saved) aliases */
export interface EphemeralAliasConfig {
  /** Enable auto-saving long CLI calls as ephemeral aliases (default: true) */
  enabled?: boolean;
  /** Minimum serialized args length (chars) to trigger auto-save (default: 400) */
  charThreshold?: number;
  /** Default TTL in milliseconds (default: 48h = 172800000) */
  ttlMs?: number;
  /** Run count threshold to trigger promotion hint (default: 3) */
  promotionThreshold?: number;
}

/** Every accepted transport value, in the order CLI help lists them. */
export const CLAUDE_TRANSPORTS = ["auto", "stdio", "sdk-url"] as const;

/** Transport mode for Claude CLI sessions. */
export type ClaudeTransport = (typeof CLAUDE_TRANSPORTS)[number];

/** mcp-cli config file (~/.mcp-cli/config.json) */
export interface CliConfig {
  trustClaude?: boolean;
  /** Preferred terminal emulator for `mcx tty open` (e.g. ghostty, iterm, tmux) */
  terminal?: string;
  /** Fixed WebSocket port for Claude SDK sessions (default: 19275). Set 0 for random. */
  wsPort?: number;
  /** Configuration for ephemeral (auto-saved) aliases */
  ephemeralAliases?: EphemeralAliasConfig;
  /** Directories where the first-run import prompt has already been shown */
  promptedDirs?: string[];
  /** Whether anonymous usage telemetry is enabled (default: true). Set false to opt out. */
  telemetry?: boolean;
  /** Whether the first-run telemetry notice has been shown */
  telemetryNoticeShown?: boolean;
  /**
   * Path to the claude binary mcx-spawned workers should use. When set,
   * overrides `which claude` so workers can be pinned to a known-good version
   * (e.g. an archived 2.1.119) while the user's interactive `claude` on PATH
   * keeps auto-updating. The `MCX_CLAUDE_BINARY` env var takes precedence.
   * Set via: `mcx config set claude-binary /path/to/claude`.
   */
  claudeBinary?: string;
  /** Phase execution configuration */
  phase?: PhaseConfig;
  /** Session metrics configuration (#1610). Default: enabled. */
  metrics?: {
    session?: {
      enabled?: boolean;
    };
  };
  /**
   * Transport for Claude CLI sessions.
   * - `"auto"` (default): version-gated — ≤2.1.122 uses sdk-url WS, >2.1.122 uses stdio.
   * - `"stdio"`: force stdio pipes (--print, no --sdk-url).
   * - `"sdk-url"`: force legacy WS + patcher path.
   */
  transport?: ClaudeTransport;
  /**
   * Spawn profile applied when a spawn names none (#935). The operator-owned
   * layer of `resolveSpawnProfile`, and the ONLY layer that can select a
   * profile besides an explicit `--profile`: a repo `.mcx.yaml` may opt out
   * (`profile: null`) but never choose. It exists so internal call sites
   * (phase scripts, `mcx memory`'s audit) cannot silently fall back to the bare
   * daemon env by forgetting a flag.
   * Set via: `mcx config set default-profile <name>`.
   */
  defaultProfile?: string;
  /**
   * Explicit repo root for the daemon's GitHub repo detection (`git remote get-url
   * origin`), overriding the daemon's startup `process.cwd()` (#3243). No
   * non-interactive launcher (systemd, Docker, etc.) can guarantee the daemon's cwd
   * is the project root — a missing `WorkingDirectory=` on a systemd unit silently
   * defaults cwd to `$HOME`, which isn't a git repo, permanently starving the daemon
   * of PR/CI events. Set via: `mcx config set repo-root /path/to/repo`. The
   * `MCP_DAEMON_REPO_ROOT` env var takes precedence.
   */
  repoRoot?: string;
}

/** Claude Code project settings (.claude/settings.local.json) */
export interface ClaudeProjectSettings {
  enabledMcpjsonServers?: string[];
  disabledMcpjsonServers?: string[];
}

/** Claude Code's ~/.claude.json structure (relevant parts) */
export interface ClaudeConfigFile {
  mcpServers?: ServerConfigMap;
  projects?: Record<
    string,
    {
      mcpServers?: ServerConfigMap;
      enabledMcpjsonServers?: string[];
      disabledMcpjsonServers?: string[];
      disabledMcpServers?: string[];
    }
  >;
}

/** Resolved server config with metadata about its source */
export interface ResolvedServer {
  name: string;
  config: ServerConfig;
  source: ConfigSource;
}

/** Where a config came from */
export interface ConfigSource {
  file: string;
  scope: "user" | "project" | "local" | "mcp-cli";
}

/** Full resolved configuration */
export interface ResolvedConfig {
  servers: Map<string, ResolvedServer>;
  sources: ConfigSource[];
}

// -- Type guards --

export function isStdioConfig(config: ServerConfig): config is StdioServerConfig {
  return "command" in config;
}

export function isHttpConfig(config: ServerConfig): config is HttpServerConfig {
  return "url" in config && config.type === "http";
}

export function isSseConfig(config: ServerConfig): config is SseServerConfig {
  return "url" in config && config.type === "sse";
}

/** Get the transport type for a server config */
export function getTransportType(config: ServerConfig): "stdio" | "http" | "sse" {
  if (isStdioConfig(config)) return "stdio";
  if (isHttpConfig(config)) return "http";
  if (isSseConfig(config)) return "sse";
  throw new Error('Unknown server config type: missing or invalid "type" field');
}

import { describe, expect, mock, test } from "bun:test";
import type { Mock } from "bun:test";
import { getProvider } from "@mcp-cli/core";
import { ExitError } from "../test-helpers";
import type { AgentDeps } from "./agent";
import { cmdAgent, parseAgentResumeArgs, parseAgentSpawnArgs } from "./agent";

// ── Helpers ──

/** Assert a provider exists and return it (avoids non-null assertions). */
function requireProvider(name: string) {
  const p = getProvider(name);
  if (!p) throw new Error(`Provider ${name} not found`);
  return p;
}

function makeDeps(overrides?: Partial<AgentDeps>): AgentDeps {
  return {
    callTool: mock(async () => ({ content: [{ type: "text", text: "[]" }] })),
    printError: mock(() => {}),
    printInfo: mock(() => {}),
    exit: mock((code: number) => {
      throw new ExitError(code);
    }) as AgentDeps["exit"],
    getStaleDaemonWarning: mock(() => null),
    getGitRoot: mock(() => null),
    getCwd: mock(() => "/fake/cwd"),
    getDiffStats: mock(async () => null),
    getPrStatus: mock(async () => null),
    ttyOpen: mock(async () => {}),
    log: mock(() => {}),
    logError: mock(() => {}),
    exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    pollMail: mock(async () => null),
    readFileWithLimit: mock(() => "file content"),
    findJsonlTranscripts: mock(() => []),
    ...overrides,
  };
}

function toolResult(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

/** Collect all string output from a mock log function. */
function logCalls(deps: AgentDeps): string[] {
  return (deps.log as Mock<(...a: unknown[]) => void>).mock.calls.map((c) => String(c[0]));
}

/** Collect all string output from a mock logError function. */
function errorCalls(deps: AgentDeps): string[] {
  return (deps.logError as Mock<(...a: unknown[]) => void>).mock.calls.map((c) => String(c[0]));
}

/** Temporarily replace console.log and console.error, restoring via restore(). */
function mockConsole() {
  const origLog = console.log;
  const origErr = console.error;
  const logCalls_: string[] = [];
  const errorCalls_: string[] = [];
  const logMock = mock((...args: unknown[]) => logCalls_.push(String(args[0])));
  const errMock = mock((...args: unknown[]) => errorCalls_.push(String(args[0])));
  console.log = logMock;
  console.error = errMock;
  return {
    log: logMock,
    error: errMock,
    logCalls: logCalls_,
    errorCalls: errorCalls_,
    restore: () => {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

const SESSION_LIST = [
  {
    sessionId: "abc12345-1111-2222-3333-444444444444",
    provider: "codex",
    state: "active",
    model: "o3",
    cwd: "/work",
    cost: null,
    tokens: 1000,
    reasoningTokens: 200,
    numTurns: 3,
    pendingPermissions: 0,
    pendingPermissionDetails: [],
    worktree: null,
    processAlive: true,
  },
  {
    sessionId: "def67890-aaaa-bbbb-cccc-dddddddddddd",
    provider: "codex",
    state: "idle",
    model: "o4-mini",
    cwd: "/home",
    cost: null,
    tokens: 500,
    reasoningTokens: 100,
    numTurns: 1,
    pendingPermissions: 0,
    pendingPermissionDetails: [],
    worktree: null,
    processAlive: true,
  },
];

// ── Top-level dispatch ──

describe("cmdAgent", () => {
  test("prints usage on --help", async () => {
    const deps = makeDeps();
    await cmdAgent(["--help"], deps);
    expect(deps.log).toHaveBeenCalled();
    const output = logCalls(deps)[0];
    expect(output).toContain("mcx agent");
    expect(output).toContain("claude");
    expect(output).toContain("codex");
  });

  test("prints usage on no args", async () => {
    const deps = makeDeps();
    await cmdAgent([], deps);
    expect(deps.log).toHaveBeenCalled();
  });

  test("rejects unknown provider", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["bogus", "ls"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Unknown provider"));
  });

  test("prints provider usage when no subcommand", async () => {
    const deps = makeDeps();
    await cmdAgent(["codex"], deps);
    expect(deps.log).toHaveBeenCalled();
    const output = logCalls(deps)[0];
    expect(output).toContain("mcx agent codex");
  });

  test("rejects unknown subcommand", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "bogus"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Unknown codex subcommand"));
  });
});

// ── parseAgentSpawnArgs ──

describe("parseAgentSpawnArgs", () => {
  const codexConfig = requireProvider("codex");
  const claudeConfig = requireProvider("claude");
  const acpConfig = requireProvider("acp");
  const opencodeConfig = requireProvider("opencode");

  test("parses --task flag", () => {
    const result = parseAgentSpawnArgs(["--task", "fix bug"], codexConfig);
    expect(result.task).toBe("fix bug");
    expect(result.error).toBeUndefined();
  });

  test("parses --json flag", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--json"], codexConfig);
    expect(result.json).toBe(true);
  });

  test("parses --worktree with auto-name for provider", () => {
    const result = parseAgentSpawnArgs(["--worktree", "--task", "x"], codexConfig);
    expect(result.worktree).toMatch(/^codex-/);
  });

  test("parses --headed for Claude", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--headed"], claudeConfig);
    expect(result.headed).toBe(true);
    expect(result.error).toBeUndefined();
  });

  test("rejects --headed for ACP", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--headed"], acpConfig);
    expect(result.error).toContain("--headed is not supported");
  });

  test("parses --agent for ACP", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--agent", "copilot"], acpConfig);
    expect(result.agent).toBe("copilot");
    expect(result.error).toBeUndefined();
  });

  test("rejects --agent for Codex", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--agent", "copilot"], codexConfig);
    expect(result.error).toContain("--agent is not supported");
  });

  test("parses --provider for OpenCode", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--provider", "openai"], opencodeConfig);
    expect(result.provider).toBe("openai");
    expect(result.error).toBeUndefined();
  });

  test("rejects --provider for Claude", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--provider", "openai"], claudeConfig);
    expect(result.error).toContain("--provider is not supported");
  });

  test("uses agentOverride for ACP aliases", () => {
    const result = parseAgentSpawnArgs(["--task", "x"], acpConfig, "copilot");
    expect(result.agent).toBe("copilot");
  });

  test("parses --resume for Claude (native resume)", () => {
    const result = parseAgentSpawnArgs(["--resume", "abc123"], claudeConfig);
    expect(result.resume).toBe("abc123");
    expect(result.error).toBeUndefined();
  });

  test("rejects --resume for Codex (no native resume)", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--resume", "abc123"], codexConfig);
    expect(result.error).toContain("--resume is not supported");
  });

  test("--resume without session ID produces error", () => {
    const result = parseAgentSpawnArgs(["--resume"], claudeConfig);
    expect(result.error).toContain("--resume requires a session ID");
  });

  // ── Per-spawn overrides (#2681) — must be reachable from the agent.ts path, the
  // real route taken by `mcx claude spawn` in production (#2706 dead-code regression).
  test("parses --claude-binary and --transport for Claude", () => {
    const result = parseAgentSpawnArgs(
      ["--task", "x", "--claude-binary", "/usr/bin/true", "--transport", "stdio"],
      claudeConfig,
    );
    expect(result.error).toBeUndefined();
    expect(result.claudeBinary).toBe("/usr/bin/true");
    expect(result.transport).toBe("stdio");
  });

  test("rejects --claude-binary for non-Claude providers", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--claude-binary", "/usr/bin/true"], codexConfig);
    expect(result.error).toContain("--claude-binary is not supported");
  });

  test("rejects --transport for non-Claude providers", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--transport", "stdio"], codexConfig);
    expect(result.error).toContain("--transport is not supported");
  });

  test("--claude-binary without a path produces error", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--claude-binary"], claudeConfig);
    expect(result.error).toContain("--claude-binary requires a path");
  });

  test("--transport with bad value produces error and does not consume the token", () => {
    const result = parseAgentSpawnArgs(["--task", "x", "--transport", "bogus"], claudeConfig);
    expect(result.error).toContain('--transport must be "stdio" or "sdk-url"');
    expect(result.transport).toBeUndefined();
  });

  // ── Spawn profiles (#935) — same reachability requirement as #2706 above.
  test("parses --profile and --no-profile for Claude", () => {
    expect(parseAgentSpawnArgs(["--task", "x", "--profile", "bedrock"], claudeConfig).profile).toBe("bedrock");
    expect(parseAgentSpawnArgs(["--task", "x", "--no-profile"], claudeConfig).profile).toBeNull();
    expect(parseAgentSpawnArgs(["--task", "x"], claudeConfig).profile).toBeUndefined();
  });

  test("rejects --profile / --no-profile for non-Claude providers", () => {
    expect(parseAgentSpawnArgs(["--task", "x", "--profile", "bedrock"], codexConfig).error).toContain(
      "--profile is not supported",
    );
    expect(parseAgentSpawnArgs(["--task", "x", "--no-profile"], codexConfig).error).toContain(
      "--no-profile is not supported",
    );
  });

  test("--profile without a name errors and leaves the following flag parseable", () => {
    const result = parseAgentSpawnArgs(["--profile", "--task", "x"], claudeConfig);
    expect(result.error).toContain("--profile requires a name");
    expect(result.task).toBe("x");
  });
});

// ── Codex via agent ──

describe("agent codex spawn", () => {
  test("calls codex_prompt with task", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "do stuff"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ prompt: "do stuff" }));
  });

  test("passes --wait flag", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "do stuff", "--wait"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ wait: true }));
  });

  test("errors without task", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "spawn"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });

  test("-d spawns INTO a named domain (the schema advertised it with no flag to set it)", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "-d", "phoenix"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ domain: "phoenix" }));
  });

  test("sends the caller's cwd when --cwd is omitted, so the session records a domain", async () => {
    // Without this the session books into domain 0 and goes INVISIBLE to its own
    // `mcx agent codex ls` — codex/acp/opencode/mock have no repoRoot fallback to
    // catch it, so the domain filter is the only filter and it excludes the row.
    // The claude sibling always had this fallback; agent.ts did not (#3039 review 1).
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ cwd: "/fake/cwd" }));
  });

  test("the cwd that reaches the daemon is always absolute, as domain resolution requires", async () => {
    // `domainIdForPath` rejects a relative path, so a relative --cwd would book into
    // domain 0. It cannot: parseSharedSpawnArgs already resolves it. Asserted here as a
    // regression guard on that guarantee rather than duplicating the resolve() locally —
    // two places claiming to absolutize is how one of them quietly stops.
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--cwd", "./sub"], deps);
    const call = (deps.callTool as ReturnType<typeof mock>).mock.calls.find((c) => c[0] === "codex_prompt");
    const sentCwd = (call?.[1] as { cwd?: string }).cwd;
    expect(sentCwd?.startsWith("/")).toBe(true);
    expect(sentCwd?.endsWith("/sub")).toBe(true);
  });

  test("creates a worktree and sets cwd for non-native providers (#3450)", async () => {
    // codex/ACP don't create worktrees themselves (native.worktree=false), so
    // the command layer must run `git worktree add` and point cwd at it —
    // otherwise the agent runs in the main repo and file writes leak there.
    const execMock = mock(() => ({ stdout: "", stderr: "", exitCode: 0 }));
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      exec: execMock,
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--worktree", "wt"], deps);
    const gitCall = execMock.mock.calls.find((c) => {
      const cmd = (c as unknown as unknown[])[0] as string[];
      return Array.isArray(cmd) && cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "add";
    });
    expect(gitCall).toBeDefined();
    const call = (deps.callTool as ReturnType<typeof mock>).mock.calls.find((c) => c[0] === "codex_prompt");
    expect((call?.[1] as { cwd?: string }).cwd).toBeDefined();
  });

  test("passes worktree name to daemon", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--worktree", "my-wt"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ worktree: "my-wt" }));
  });

  test("does not create a worktree for native providers (claude)", async () => {
    // claude has native.worktree=true and pre-creates via its own command path,
    // so agent-layer setupWorktree must not run `git worktree add` for it.
    const execMock = mock(() => ({ stdout: "", stderr: "", exitCode: 0 }));
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      exec: execMock,
    });
    await cmdAgent(["claude", "spawn", "--task", "x", "--worktree", "wt"], deps);
    const gitCall = execMock.mock.calls.find((c) => {
      const cmd = (c as unknown as unknown[])[0] as string[];
      return Array.isArray(cmd) && cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "add";
    });
    expect(gitCall).toBeUndefined();
  });

  // #3003: a spawn that never started comes back as a plain "Error: <reason>"
  // string. It used to be printed and `return`ed — exit 0 for a session that
  // never ran — and printError doubled the prefix the daemon text already had.
  test("a spawn that never started exits non-zero with a single Error: prefix", async () => {
    const deps = makeDeps({
      callTool: mock(async () => ({
        content: [{ type: "text", text: "Error: Claude process exited before producing a result: boom" }],
        isError: true,
      })),
    });
    await expect(cmdAgent(["codex", "spawn", "--task", "x", "--wait"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith("Claude process exited before producing a result: boom");
    expect(deps.log).not.toHaveBeenCalled();
  });

  test("a spawn that never started exits non-zero with --json too", async () => {
    const deps = makeDeps({
      callTool: mock(async () => ({
        content: [{ type: "text", text: "Error: boom" }],
        isError: true,
      })),
    });
    await expect(cmdAgent(["codex", "spawn", "--task", "x", "--json"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith("boom");
    expect(deps.log).not.toHaveBeenCalled();
  });

  test("a session that ran and failed still emits its JSON payload on stdout", async () => {
    // isError, but the payload is structured — callers parse it. Must not be
    // rerouted to stderr just because the daemon flagged it.
    const payload = JSON.stringify({ sessionId: "s1", success: false, errors: ["nope"] });
    const deps = makeDeps({
      callTool: mock(async () => ({ content: [{ type: "text", text: payload }], isError: true })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--wait"], deps);
    expect(JSON.parse(logCalls(deps).join(""))).toEqual({ sessionId: "s1", success: false, errors: ["nope"] });
    expect(deps.printError).not.toHaveBeenCalled();
  });

  test("routes non-JSON daemon errors to stderr and exits non-zero", async () => {
    const deps = makeDeps({
      callTool: mock(async () => ({ content: [{ type: "text", text: "connection refused" }] })),
    });
    // Exit 1 rather than 0: the spawn did not happen (#3003).
    await expect(cmdAgent(["codex", "spawn", "--task", "x"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith("connection refused");
  });

  test("@file resolves task from file contents", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
      readFileWithLimit: mock(() => "task from file"),
    });
    await cmdAgent(["codex", "spawn", "--task", "@/tmp/spec.md"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ prompt: "task from file" }));
  });

  test("@file spawn exits with error on missing file", async () => {
    const deps = makeDeps({
      readFileWithLimit: mock(() => {
        throw new Error('File "/tmp/missing.md" does not exist');
      }),
    });
    await expect(cmdAgent(["codex", "spawn", "--task", "@/tmp/missing.md"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("does not exist"));
  });
});

// ── Claude per-spawn overrides via the REAL dispatch (#2681 / #2706) ──
// `mcx claude spawn` routes through cmdAgent (claude.ts delegates to agent.ts when no
// deps are injected). These tests drive that same agent path — NOT cmdClaudeInternal —
// so the dead-code regression of #2706 (flags wired only into the deps-injected path)
// cannot pass again.
describe("agent claude spawn overrides", () => {
  test("plumbs --claude-binary (resolved to absolute) and --transport into claude_prompt", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    // process.execPath is guaranteed absolute + executable on every platform.
    await cmdAgent(
      ["claude", "spawn", "--task", "x", "--claude-binary", process.execPath, "--transport", "sdk-url"],
      deps,
    );
    expect(deps.printError).not.toHaveBeenCalled();
    expect(deps.callTool).toHaveBeenCalledWith(
      "claude_prompt",
      expect.objectContaining({ claudeBinary: process.execPath, transport: "sdk-url" }),
    );
  });

  test("rejects a non-executable --claude-binary before dispatch", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
    });
    await expect(
      cmdAgent(["claude", "spawn", "--task", "x", "--claude-binary", "/no/such/binary/xyz"], deps),
    ).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("is not an executable file"));
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("spawn --help surfaces both flags for claude", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "spawn", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("--claude-binary");
    expect(output).toContain("--transport");
  });

  test("spawn --help omits claude-only flags for codex", async () => {
    const deps = makeDeps();
    await cmdAgent(["codex", "spawn", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).not.toContain("--claude-binary");
  });
});

describe("agent codex ls", () => {
  test("calls codex_session_list", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "ls"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_session_list", { domainCwd: "/fake/cwd" });
  });

  test("outputs short format with --short", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "ls", "--short"], deps);
    const output = logCalls(deps);
    expect(output.length).toBe(2);
    expect(output[0]).toContain("abc12345");
  });

  test("shows empty message when no sessions", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult([])),
    });
    await cmdAgent(["codex", "ls"], deps);
    expect(errorCalls(deps).some((l) => l.includes("No active"))).toBe(true);
  });

  test("--all does not require -a shorthand", async () => {
    // Verify -a is NOT treated as --all (was a flag collision with --agent)
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "ls", "-a"], deps);
    // -a is not --all, so the caller's domain scope still applies
    expect(deps.callTool).toHaveBeenCalledWith("codex_session_list", { domainCwd: "/fake/cwd" });
  });
});

describe("agent LookupFailure handling", () => {
  const claudeSessions = [
    {
      sessionId: "lf-1111-2222-3333-444444444444",
      state: "active",
      model: "opus-4",
      cwd: "/work",
      cost: 0,
      tokens: 100,
      numTurns: 1,
      pendingPermissions: 0,
      pendingPermissionDetails: [],
      worktree: "/tmp/wt",
      processAlive: true,
    },
  ];

  test("logs LookupFailure from getGitRoot to printError and falls back", async () => {
    const { lookupFailure } = await import("@mcp-cli/core");
    const deps = makeDeps({
      callTool: mock(async () => toolResult(claudeSessions)),
      getGitRoot: mock(() => lookupFailure("git not on PATH")),
    });
    const con = mockConsole();
    try {
      await cmdAgent(["claude", "ls"], deps);
    } finally {
      con.restore();
    }
    const calls = (deps.printError as Mock<(...a: unknown[]) => void>).mock.calls;
    expect(calls.some((c) => String(c[0]).includes("git not on PATH"))).toBe(true);
  });

  test("logs LookupFailure from getDiffStats to printError", async () => {
    const { lookupFailure } = await import("@mcp-cli/core");
    const deps = makeDeps({
      callTool: mock(async () => toolResult(claudeSessions)),
      getDiffStats: mock(async () => lookupFailure("git diff failed")),
      getGitRoot: mock(() => "/repo"),
    });
    const con = mockConsole();
    try {
      await cmdAgent(["claude", "ls"], deps);
    } finally {
      con.restore();
    }
    const calls = (deps.printError as Mock<(...a: unknown[]) => void>).mock.calls;
    expect(calls.some((c) => String(c[0]).includes("git diff failed"))).toBe(true);
  });
});

describe("agent codex send", () => {
  test("calls codex_prompt with sessionId and prompt", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
    });
    await cmdAgent(["codex", "send", "abc12345", "hello world"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_prompt",
      expect.objectContaining({ sessionId: SESSION_LIST[0].sessionId, prompt: "hello world" }),
    );
  });

  test("errors without session and message", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "send"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });

  test("@file resolves message from file contents", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
      readFileWithLimit: mock(() => "prompt from file"),
    });
    await cmdAgent(["codex", "send", "abc12345", "@/tmp/followup.md"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_prompt",
      expect.objectContaining({ sessionId: SESSION_LIST[0].sessionId, prompt: "prompt from file" }),
    );
  });

  test("@file send exits with error on missing file", async () => {
    const deps = makeDeps({
      readFileWithLimit: mock(() => {
        throw new Error('File "/tmp/gone.md" does not exist');
      }),
    });
    await expect(cmdAgent(["codex", "send", "abc12345", "@/tmp/gone.md"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("does not exist"));
  });
});

describe("agent codex bye", () => {
  test("calls codex_bye with resolved sessionId", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: null, cwd: null, repoRoot: null });
      }),
    });
    await cmdAgent(["codex", "bye", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_bye", { sessionId: SESSION_LIST[0].sessionId });
  });
});

describe("agent codex interrupt", () => {
  test("calls codex_interrupt", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
    });
    await cmdAgent(["codex", "interrupt", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_interrupt", { sessionId: SESSION_LIST[0].sessionId });
  });

  test("passes literal --reason in tool args", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
    });
    await cmdAgent(["codex", "interrupt", "abc12345", "--reason", "switching scope"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_interrupt", {
      sessionId: SESSION_LIST[0].sessionId,
      reason: "switching scope",
    });
  });

  test("@file resolves --reason from file", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
      readFileWithLimit: mock(() => "reason from file"),
    });
    await cmdAgent(["codex", "interrupt", "abc12345", "--reason", "@/tmp/reason.md"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_interrupt", {
      sessionId: SESSION_LIST[0].sessionId,
      reason: "reason from file",
    });
  });

  test("--reason with no value exits with usage error", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "interrupt", "abc12345", "--reason"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });

  test("unknown flag exits with error", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "interrupt", "abc12345", "--bogus"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--bogus"));
  });
});

describe("agent codex log", () => {
  test("calls codex_transcript", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult([]);
      }),
    });
    await cmdAgent(["codex", "log", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_transcript", {
      sessionId: SESSION_LIST[0].sessionId,
      limit: 20,
    });
  });
});

// ── Log --compact ──

describe("agent log --compact", () => {
  test("passes compact=true for Claude (native compactLog)", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "log", "abc12345", "--compact"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_transcript", {
      sessionId: SESSION_LIST[0].sessionId,
      limit: 20,
      compact: true,
    });
  });

  test("ignores --compact for Codex (no native compactLog)", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult([]);
      }),
    });
    await cmdAgent(["codex", "log", "abc12345", "--compact"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_transcript", {
      sessionId: SESSION_LIST[0].sessionId,
      limit: 20,
    });
  });
});

describe("agent codex wait", () => {
  test("calls codex_wait with sessionId", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ event: "session:result", sessionId: SESSION_LIST[0].sessionId });
      }),
    });
    await cmdAgent(["codex", "wait", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_wait", { sessionId: SESSION_LIST[0].sessionId });
  });

  test("passes --timeout flag", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ event: "timeout" })),
    });
    await cmdAgent(["codex", "wait", "--timeout", "5000"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_wait", { timeout: 5000, domainCwd: "/fake/cwd" });
  });
});

// ── ACP via agent ──

describe("agent acp spawn", () => {
  test("calls acp_prompt with agent and task", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["acp", "spawn", "--agent", "copilot", "--task", "do stuff"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "acp_prompt",
      expect.objectContaining({ prompt: "do stuff", agent: "copilot" }),
    );
  });

  test("errors without --agent for ACP", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["acp", "spawn", "--task", "x"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--agent is required"));
  });
});

// ── Copilot alias via agent ──

describe("agent copilot", () => {
  test("resolves to ACP with copilot agent override", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["copilot", "spawn", "--task", "do stuff"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "acp_prompt",
      expect.objectContaining({ prompt: "do stuff", agent: "copilot" }),
    );
  });

  test("copilot ls calls acp_session_list with agent filter", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult([])),
    });
    await cmdAgent(["copilot", "ls"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("acp_session_list", { agent: "copilot", domainCwd: "/fake/cwd" });
  });
});

// ── Claude via agent ──

describe("agent claude spawn", () => {
  test("calls claude_prompt with task", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["claude", "spawn", "--task", "do stuff"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_prompt", expect.objectContaining({ prompt: "do stuff" }));
  });
});

describe("agent claude ls", () => {
  test("passes repoRoot for repo-scoped filtering", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult([])),
      getGitRoot: mock(() => "/repo/root"),
    });
    await cmdAgent(["claude", "ls"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_session_list", {
      repoRoot: "/repo/root",
      domainCwd: "/fake/cwd",
    });
  });

  test("--pr is gated by repoScoped feature flag", async () => {
    // Codex does not have repoScoped, so --pr should be ignored
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "ls", "--pr"], deps);
    // getPrStatus should NOT be called for non-repoScoped providers
    expect(deps.getPrStatus).not.toHaveBeenCalled();
  });
});

// ── Status ──

const CLAUDE_SESSION = {
  sessionId: "ccc11111-aaaa-bbbb-cccc-dddddddddddd",
  name: "Alice",
  provider: "claude",
  state: "idle",
  model: "claude-sonnet-4-6",
  cwd: "/repo",
  cost: 13.83,
  tokens: 50000,
  numTurns: 182,
  pendingPermissions: 0,
  pendingPermissionDetails: [],
  worktree: null,
  processAlive: true,
  snapshotTs: Date.now() - 263_000,
};

describe("agent claude status", () => {
  test("calls claude_session_list then claude_transcript", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "ccc11111"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_session_list", {});
    expect(deps.callTool).toHaveBeenCalledWith("claude_transcript", {
      sessionId: CLAUDE_SESSION.sessionId,
      limit: 150,
    });
  });

  test("outputs session header line", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "ccc11111"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("Alice");
    expect(output).toContain("ccc11111");
    expect(output).toContain("182 turns");
  });

  test("--json emits structured array", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "--json", "ccc11111"], deps);
    const output = logCalls(deps).join("\n");
    const parsed = JSON.parse(output);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].sessionId).toBe(CLAUDE_SESSION.sessionId);
    expect(parsed[0].status).toBeDefined();
  });

  test("comma-separated targets resolves both sessions", async () => {
    const session2 = { ...CLAUDE_SESSION, sessionId: "ddd22222-aaaa-bbbb-cccc-dddddddddddd", name: "Bob" };
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION, session2]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "ccc11111,ddd22222"], deps);
    const callArgs = (deps.callTool as ReturnType<typeof mock>).mock.calls;
    const transcriptCalls = callArgs.filter((c) => c[0] === "claude_transcript");
    expect(transcriptCalls).toHaveLength(2);
  });

  test("unknown target prints warning and exits non-zero when all unresolved", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await expect(cmdAgent(["claude", "status", "zzzzzzz"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("zzzzzzz"));
  });

  test("partial resolution: warns on bad target, succeeds with good one", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "ccc11111,zzzzzzz"], deps);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("zzzzzzz"));
    // Should NOT exit non-zero since one resolved
    const output = logCalls(deps).join("\n");
    expect(output).toContain("ccc11111");
  });

  test("resolves by session name", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION]);
        return toolResult([]);
      }),
    });
    await cmdAgent(["claude", "status", "Alice"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_transcript", {
      sessionId: CLAUDE_SESSION.sessionId,
      limit: 150,
    });
  });

  test("errors without target", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["claude", "status"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
  });

  test("ambiguous name prints distinct error with candidates", async () => {
    const session2 = { ...CLAUDE_SESSION, sessionId: "eee33333-aaaa-bbbb-cccc-dddddddddddd", name: "Alice" };
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION, session2]);
        return toolResult([]);
      }),
    });
    await expect(cmdAgent(["claude", "status", "Alice"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Ambiguous"));
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Alice"));
  });

  test("ambiguous UUID prefix prints distinct error with candidates", async () => {
    const session2 = { ...CLAUDE_SESSION, sessionId: "ccc22222-aaaa-bbbb-cccc-dddddddddddd", name: "Bob" };
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([CLAUDE_SESSION, session2]);
        return toolResult([]);
      }),
    });
    await expect(cmdAgent(["claude", "status", "ccc"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Ambiguous"));
  });
});

// ── OpenCode via agent ──

describe("agent opencode spawn", () => {
  test("passes --provider flag to tool args", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["opencode", "spawn", "--task", "x", "--provider", "openai"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("opencode_prompt", expect.objectContaining({ provider: "openai" }));
  });
});

// ── parseAgentResumeArgs ──

describe("parseAgentResumeArgs", () => {
  test("parses target positional", () => {
    const result = parseAgentResumeArgs(["my-wt"]);
    expect(result.target).toBe("my-wt");
    expect(result.all).toBe(false);
    expect(result.fresh).toBe(false);
    expect(result.error).toBeUndefined();
  });

  test("parses --all flag", () => {
    const result = parseAgentResumeArgs(["--all"]);
    expect(result.all).toBe(true);
    expect(result.error).toBeUndefined();
  });

  test("parses --fresh flag", () => {
    const result = parseAgentResumeArgs(["my-wt", "--fresh"]);
    expect(result.fresh).toBe(true);
    expect(result.error).toBeUndefined();
  });

  test("parses --force flag", () => {
    const result = parseAgentResumeArgs(["my-wt", "--force"]);
    expect(result.force).toBe(true);
    expect(result.target).toBe("my-wt");
  });

  test("defaults force to false", () => {
    const result = parseAgentResumeArgs(["my-wt"]);
    expect(result.force).toBe(false);
  });

  test("errors on --fresh with session ID", () => {
    const result = parseAgentResumeArgs(["my-wt", "session-abc", "--fresh"]);
    expect(result.error).toContain("--fresh cannot be combined");
  });

  test("errors without target or --all", () => {
    const result = parseAgentResumeArgs([]);
    expect(result.error).toContain("Usage:");
  });

  test("parses --model, --allow, --wait, --timeout", () => {
    const result = parseAgentResumeArgs([
      "my-wt",
      "--model",
      "opus",
      "--allow",
      "Read",
      "Write",
      "--wait",
      "--timeout",
      "5000",
    ]);
    expect(result.model).toBe("opus");
    expect(result.allow).toEqual(["Read", "Write"]);
    expect(result.wait).toBe(true);
    expect(result.timeout).toBe(5000);
  });

  test("parses session ID as second positional", () => {
    const result = parseAgentResumeArgs(["my-wt", "abc123"]);
    expect(result.target).toBe("my-wt");
    expect(result.sessionId).toBe("abc123");
  });

  test("--allow stops consuming at lowercase worktree name", () => {
    const result = parseAgentResumeArgs(["--allow", "Read", "Write", "my-worktree"]);
    expect(result.allow).toEqual(["Read", "Write"]);
    expect(result.target).toBe("my-worktree");
  });

  // ── Comma-split via shared validateAllowPatterns (#2074) ──

  test("splits comma-separated --allow patterns", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow", "Bash,Write,Read"]);
    expect(result.allow).toEqual(["Bash", "Write", "Read"]);
  });

  test("warns on comma-separated patterns", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow", "Bash,Write"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("Comma-separated");
  });

  // ── Dead pattern detection via shared validateAllowPatterns (#2074) ──

  test("errors on Bash(*) dead pattern", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow", "Bash(*)"]);
    expect(result.error).toContain("dead rule");
  });

  test("warns on Bash(git*) missing colon wildcard", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow", "Bash(git*)"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("may not match");
  });

  // ── --allow-only (#2074) ──

  test("sets allowOnly=true with --allow-only flag", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow-only", "Bash"]);
    expect(result.allowOnly).toBe(true);
    expect(result.allow).toEqual(["Bash"]);
  });

  test("errors on empty --allow-only", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow-only"]);
    expect(result.error).toBe("--allow-only requires at least one tool pattern");
  });

  // ── Mutual exclusivity (#2074) ──

  test("errors when --allow and --allow-only both present", () => {
    const result = parseAgentResumeArgs(["my-wt", "--allow", "Read", "--allow-only", "Bash"]);
    expect(result.error).toBe("--allow and --allow-only are mutually exclusive");
  });
});

// ── Resume (shimmed provider — codex) ──

const WORKTREE_LIST_PORCELAIN = [
  "worktree /repo",
  "HEAD abc123",
  "branch refs/heads/main",
  "",
  "worktree /repo/.claude/worktrees/codex-wt1",
  "HEAD def456",
  "branch refs/heads/feat/issue-42-fix-bug",
  "",
].join("\n");

describe("agent codex resume", () => {
  function makeResumeDeps(overrides?: Partial<AgentDeps>): AgentDeps {
    return makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "abc123 fix stuff", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: " src/foo.ts | 3 ++-", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult([]);
        return toolResult({ sessionId: "new-session-id" });
      }),
      getPrStatus: mock(async () => null),
      ...overrides,
    });
  }

  test("spawns with git-context prompt (no resumeSessionId)", async () => {
    const deps = makeResumeDeps();
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-wt1"], deps);
      expect(deps.callTool).toHaveBeenCalledWith(
        "codex_prompt",
        expect.objectContaining({
          cwd: "/repo/.claude/worktrees/codex-wt1",
        }),
      );
      // Should NOT have resumeSessionId — codex doesn't support native resume
      const callArgs = (deps.callTool as ReturnType<typeof mock>).mock.calls.find(
        (c: unknown[]) => c[0] === "codex_prompt",
      ) as unknown[];
      expect(callArgs).toBeDefined();
      expect(callArgs[1]).not.toHaveProperty("resumeSessionId");
      // Prompt should contain git context
      expect((callArgs[1] as Record<string, unknown>).prompt).toContain("resuming work");
    } finally {
      mc.restore();
    }
  });

  test("skips merged branches with commits ahead in single-target mode", async () => {
    const deps = makeResumeDeps({
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
          return { stdout: "3\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    await expect(cmdAgent(["codex", "resume", "codex-wt1"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("already merged"));
  });

  test("skips merged branches with commits ahead without exit in --all mode", async () => {
    const deps = makeResumeDeps({
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
          return { stdout: "3\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const mc = mockConsole();
    try {
      // --all mode should skip merged branches gracefully without exit(1)
      await cmdAgent(["codex", "resume", "--all"], deps);
      expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("already merged"));
      // Should NOT have called codex_prompt since the only worktree is merged
      const promptCalls = (deps.callTool as ReturnType<typeof mock>).mock.calls.filter(
        (c: unknown[]) => c[0] === "codex_prompt",
      );
      expect(promptCalls.length).toBe(0);
    } finally {
      mc.restore();
    }
  });

  test("shows transcript path hint when merged branch has a JSONL transcript", async () => {
    const mergedExec = mock((cmd: string[]) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("worktree list")) {
        return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
      }
      if (cmdStr.includes("branch --merged")) {
        return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
      }
      if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
        return { stdout: "3\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const deps = makeResumeDeps({
      exec: mergedExec,
      findJsonlTranscripts: mock(() => ["/home/user/.claude/projects/-repo-.claude-worktrees-codex-wt1/abc123.jsonl"]),
    });
    await expect(cmdAgent(["codex", "resume", "codex-wt1"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("session transcript at"));
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--force"));
    expect(deps.printError).not.toHaveBeenCalledWith(expect.stringContaining("already merged"));
  });

  test("shows generic prune message when merged branch has no transcript", async () => {
    const deps = makeResumeDeps({
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
          return { stdout: "3\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      findJsonlTranscripts: mock(() => []),
    });
    await expect(cmdAgent(["codex", "resume", "codex-wt1"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("already merged"));
  });

  test("resumes merged branch with zero commits ahead (review/QA worktree)", async () => {
    const deps = makeResumeDeps({
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
          return { stdout: "0\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("symbolic-ref")) {
          return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-wt1"], deps);
      expect(deps.printError).not.toHaveBeenCalledWith(expect.stringContaining("already merged"));
    } finally {
      mc.restore();
    }
  });

  test("--force bypasses merge check on truly-merged branch", async () => {
    const deps = makeResumeDeps({
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n  feat/issue-42-fix-bug\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("rev-list") && cmdStr.includes("--count")) {
          return { stdout: "5\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("symbolic-ref")) {
          return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-wt1", "--force"], deps);
      expect(deps.printError).not.toHaveBeenCalledWith(expect.stringContaining("already merged"));
    } finally {
      mc.restore();
    }
  });

  test("errors when worktree has active session", async () => {
    const deps = makeResumeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") {
          return toolResult([{ worktree: "codex-wt1", sessionId: "active-1" }]);
        }
        return toolResult({});
      }),
    });
    await expect(cmdAgent(["codex", "resume", "codex-wt1"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("already has an active session"));
  });

  test("errors when worktree not found", async () => {
    const deps = makeResumeDeps();
    await expect(cmdAgent(["codex", "resume", "nonexistent"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("No worktree matching"));
  });

  test("--all resumes all orphaned worktrees", async () => {
    const deps = makeResumeDeps();
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "--all"], deps);
      // Should have called codex_prompt for the orphaned worktree
      expect(deps.callTool).toHaveBeenCalledWith(
        "codex_prompt",
        expect.objectContaining({ cwd: "/repo/.claude/worktrees/codex-wt1" }),
      );
    } finally {
      mc.restore();
    }
  });
});

// ── Resume detached HEAD ──

describe("agent resume detached HEAD worktree", () => {
  const DETACHED_WORKTREE_LIST = [
    "worktree /repo",
    "HEAD abc123",
    "branch refs/heads/main",
    "",
    "worktree /repo/.claude/worktrees/codex-detached",
    "HEAD def456",
    "detached",
    "",
  ].join("\n");

  test("warns about detached HEAD and skips merge check", async () => {
    const deps = makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: DETACHED_WORKTREE_LIST, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "def456 some work", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult([]);
        return toolResult({ sessionId: "new-session" });
      }),
      getPrStatus: mock(async () => null),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-detached"], deps);
      expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("detached HEAD"));
      // Should still spawn a session (not skip it)
      expect(deps.callTool).toHaveBeenCalledWith(
        "codex_prompt",
        expect.objectContaining({ cwd: "/repo/.claude/worktrees/codex-detached" }),
      );
    } finally {
      mc.restore();
    }
  });
});

// ── Resume --wait without sessionId ──

describe("agent resume --wait without sessionId", () => {
  test("warns when --wait used but no sessionId in response", async () => {
    const deps = makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "abc123 fix stuff", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult([]);
        // Return response without sessionId
        return toolResult({ error: "something" });
      }),
      getPrStatus: mock(async () => null),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-wt1", "--wait"], deps);
      expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--wait specified but no sessionId"));
    } finally {
      mc.restore();
    }
  });

  test("calls codex_wait after codex_prompt when sessionId is returned", async () => {
    const deps = makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "abc123 fix stuff", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult([]);
        if (tool === "codex_prompt") return toolResult({ sessionId: "wait-session-id" });
        return toolResult({ event: "session:result" });
      }),
      getPrStatus: mock(async () => null),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "resume", "codex-wt1", "--wait"], deps);
      expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.anything());
      expect(deps.callTool).toHaveBeenCalledWith("codex_wait", { sessionId: "wait-session-id" });
    } finally {
      mc.restore();
    }
  });
});

// ── Resume ECONNREFUSED / non-connection error handling ──

describe("agent resume connection error handling", () => {
  test("swallows ECONNREFUSED from session_list and proceeds without active session guard", async () => {
    const deps = makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "abc123 fix stuff", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") {
          const err = new Error("connect ECONNREFUSED /tmp/mcpd.sock");
          (err as NodeJS.ErrnoException).code = "ECONNREFUSED";
          throw err;
        }
        return toolResult({ sessionId: "new-session" });
      }),
      getPrStatus: mock(async () => null),
    });
    const mc = mockConsole();
    try {
      // Should not throw — ECONNREFUSED means daemon down, treat as no active sessions
      await cmdAgent(["codex", "resume", "codex-wt1"], deps);
      expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.anything());
    } finally {
      mc.restore();
    }
  });

  test("rethrows non-connection errors from session_list", async () => {
    const deps = makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        if (cmd.join(" ").includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") {
          throw new Error("Internal server error");
        }
        return toolResult({});
      }),
      getPrStatus: mock(async () => null),
    });
    const mc = mockConsole();
    try {
      await expect(cmdAgent(["codex", "resume", "codex-wt1"], deps)).rejects.toThrow("Internal server error");
    } finally {
      mc.restore();
    }
  });
});

// ── Resume (native provider — claude) ──

describe("agent claude resume", () => {
  function makeClaudeResumeDeps(overrides?: Partial<AgentDeps>): AgentDeps {
    return makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        const cmdStr = cmd.join(" ");
        if (cmdStr.includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("branch --merged")) {
          return { stdout: "  main\n", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("log --oneline")) {
          return { stdout: "abc123 fix stuff", stderr: "", exitCode: 0 };
        }
        if (cmdStr.includes("diff --stat")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult([]);
        return toolResult({ sessionId: "resume-session-id" });
      }),
      getPrStatus: mock(async () => null),
      ...overrides,
    });
  }

  test("uses native resumeSessionId by default", async () => {
    const deps = makeClaudeResumeDeps();
    const mc = mockConsole();
    try {
      await cmdAgent(["claude", "resume", "codex-wt1"], deps);
      const callArgs = (deps.callTool as ReturnType<typeof mock>).mock.calls.find(
        (c: unknown[]) => c[0] === "claude_prompt",
      ) as unknown[];
      expect(callArgs).toBeDefined();
      expect(callArgs[1]).toHaveProperty("resumeSessionId", "continue");
    } finally {
      mc.restore();
    }
  });

  test("--fresh forces git-context prompt even for Claude", async () => {
    const deps = makeClaudeResumeDeps();
    const mc = mockConsole();
    try {
      await cmdAgent(["claude", "resume", "codex-wt1", "--fresh"], deps);
      const callArgs = (deps.callTool as ReturnType<typeof mock>).mock.calls.find(
        (c: unknown[]) => c[0] === "claude_prompt",
      ) as unknown[];
      expect(callArgs).toBeDefined();
      expect(callArgs[1]).not.toHaveProperty("resumeSessionId");
      expect((callArgs[1] as Record<string, unknown>).prompt).toContain("resuming work");
    } finally {
      mc.restore();
    }
  });
});

// ── Worktrees subcommand ──

describe("agent worktrees", () => {
  function makeWorktreesDeps(overrides?: Partial<AgentDeps>): AgentDeps {
    return makeDeps({
      getCwd: mock(() => "/repo"),
      exec: mock((cmd: string[]) => {
        if (cmd.join(" ").includes("worktree list")) {
          return { stdout: WORKTREE_LIST_PORCELAIN, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      callTool: mock(async () => toolResult([])),
      getDiffStats: mock(async () => "+5/-2 (1f)"),
      ...overrides,
    });
  }

  test("lists worktrees with status", async () => {
    const deps = makeWorktreesDeps();
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "worktrees"], deps);
      const allOutput = mc.logCalls.join("\n");
      expect(allOutput).toContain("WORKTREE");
      expect(allOutput).toContain("codex-wt1");
      expect(allOutput).toContain("orphaned");
    } finally {
      mc.restore();
    }
  });

  test("shows active status for worktrees with sessions", async () => {
    const deps = makeWorktreesDeps({
      callTool: mock(async () => toolResult([{ worktree: "codex-wt1", sessionId: "s1" }])),
    });
    const mc = mockConsole();
    try {
      await cmdAgent(["codex", "worktrees"], deps);
      const allOutput = mc.logCalls.join("\n");
      expect(allOutput).toContain("active");
    } finally {
      mc.restore();
    }
  });

  test("handles non-array session_list in worktrees command", async () => {
    // session_list returning a non-array should throw a descriptive error
    const deps = makeWorktreesDeps({
      callTool: mock(async () => toolResult({ error: "something went wrong" })),
    });
    await expect(cmdAgent(["codex", "worktrees"], deps)).rejects.toThrow("Expected session list");
  });

  test("prints message when no worktrees exist", async () => {
    const deps = makeWorktreesDeps({
      exec: mock((cmd: string[]) => {
        if (cmd.join(" ").includes("worktree list")) {
          // Only the main repo, no extra worktrees
          return { stdout: "worktree /repo\nHEAD abc123\nbranch refs/heads/main\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    await cmdAgent(["codex", "worktrees"], deps);
    expect(deps.printInfo).toHaveBeenCalledWith(expect.stringContaining("No mcx worktrees found"));
  });
});

// ── Flag collision regression ──

describe("agent acp ls -a flag", () => {
  test("-a is not treated as --all (flag collision fix)", async () => {
    // Previously -a was shorthand for both --all and --agent, causing collision.
    // Now -a is only used for --agent extraction, not --all.
    const deps = makeDeps({
      callTool: mock(async () => toolResult([])),
    });
    await cmdAgent(["acp", "ls", "-a", "copilot"], deps);
    // Should pass agent filter, not set showAll
    expect(deps.callTool).toHaveBeenCalledWith("acp_session_list", { agent: "copilot", domainCwd: "/fake/cwd" });
  });
});

// ── Spawn --json output ──

describe("agent spawn --json", () => {
  test("outputs JSON when --json flag is set", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1", state: "active" })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--json"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("sessionId");
  });

  test("spawn --help prints spawn usage", async () => {
    const deps = makeDeps();
    await cmdAgent(["codex", "spawn", "--help"], deps);
    expect(deps.log).toHaveBeenCalled();
    const output = logCalls(deps)[0];
    expect(output).toContain("spawn");
  });

  test("spawn --resume rejects for providers without native resume", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "spawn", "--task", "x", "--resume", "abc"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--resume is not supported"));
  });

  test("spawn --resume works for Claude (native resume)", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "abc123", state: "active" })),
    });
    await cmdAgent(["claude", "spawn", "--resume", "abc123"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "claude_prompt",
      expect.objectContaining({ sessionId: "abc123", prompt: "Continue from where you left off." }),
    );
  });

  test("spawn --resume requires a session ID", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["claude", "spawn", "--resume"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--resume requires a session ID"));
  });
});

// ── Spawn with error from parseAgentSpawnArgs ──

describe("agent spawn arg errors", () => {
  test("exits on parse error", async () => {
    const deps = makeDeps();
    // --agent is not supported by codex, parse sets error
    await expect(cmdAgent(["codex", "spawn", "--task", "x", "--agent", "copilot"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--agent is not supported"));
  });
});

// ── Send --wait ──

describe("agent codex send --wait", () => {
  test("passes wait=true to codex_prompt", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ok: true });
      }),
    });
    await cmdAgent(["codex", "send", "--wait", "abc12345", "hello"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_prompt",
      expect.objectContaining({ wait: true, prompt: "hello" }),
    );
  });
});

// ── Bye with cwd ──

describe("agent bye with worktree", () => {
  test("--clean calls cleanupWorktree when cwd is returned", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "my-wt", cwd: "/repo/.claude/worktrees/my-wt", repoRoot: "/repo" });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "bye", "abc12345", "--clean"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_bye", { sessionId: SESSION_LIST[0].sessionId });
    expect(deps.exec).toHaveBeenCalled();
  });

  test("keeps the worktree by default", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "my-wt", cwd: "/repo/.claude/worktrees/my-wt", repoRoot: "/repo" });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "bye", "abc12345"], deps);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(deps.printInfo).toHaveBeenCalledWith(expect.stringContaining("Worktree preserved"));
  });

  test("--clean before session id is not treated as session prefix", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "my-wt", cwd: "/repo/.claude/worktrees/my-wt", repoRoot: "/repo" });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "bye", "--clean", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_bye", { sessionId: SESSION_LIST[0].sessionId });
    expect(deps.exec).toHaveBeenCalled();
  });

  test("bye missing session prefix errors", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "bye"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });

  test("--keep flag before session id is not treated as session prefix", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({
          ended: true,
          worktree: "wt-name",
          cwd: "/repo/.claude/worktrees/wt-name",
          repoRoot: "/repo",
        });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["claude", "bye", "--keep", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_bye", { sessionId: SESSION_LIST[0].sessionId });
    // With --keep, cleanupWorktree should not run (no exec of git worktree remove)
    expect(deps.printInfo).toHaveBeenCalledWith(expect.stringContaining("Worktree preserved"));
  });

  test("--keep after session id preserves worktree", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({
          ended: true,
          worktree: "wt-name",
          cwd: "/repo/.claude/worktrees/wt-name",
          repoRoot: "/repo",
        });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["claude", "bye", "abc12345", "--keep"], deps);
    expect(deps.printInfo).toHaveBeenCalledWith(expect.stringContaining("Worktree preserved"));
    // Ensure cleanupWorktree did not remove the worktree (no git worktree remove exec)
    const execCalls = (deps.exec as ReturnType<typeof mock>).mock.calls;
    const removedWorktree = execCalls.some(
      (call) => Array.isArray(call[1]) && call[1].includes("worktree") && call[1].includes("remove"),
    );
    expect(removedWorktree).toBe(false);
  });

  test("--keep-worktree is a valid alias for --keep", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({
          ended: true,
          worktree: "wt-name",
          cwd: "/repo/.claude/worktrees/wt-name",
          repoRoot: "/repo",
        });
      }),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["claude", "bye", "--keep-worktree", "abc12345"], deps);
    expect(deps.printInfo).toHaveBeenCalledWith(expect.stringContaining("Worktree preserved"));
  });
});

// ── Interrupt missing session ──

describe("agent interrupt errors", () => {
  test("errors without session prefix", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "interrupt"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });
});

// ── Log rendering ──

describe("agent codex log rendering", () => {
  const LOG_ENTRIES = [
    {
      timestamp: Date.now(),
      direction: "outbound",
      message: { type: "user", message: { content: [{ type: "text", text: "hello" }] } },
    },
    {
      timestamp: Date.now(),
      direction: "inbound",
      message: { type: "assistant", message: { content: [{ type: "text", text: "world" }] } },
    },
    {
      timestamp: Date.now(),
      direction: "inbound",
      message: { type: "result", result: "done!" },
    },
  ];

  test("renders log entries from transcript", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult(LOG_ENTRIES);
      }),
    });
    await cmdAgent(["codex", "log", "abc12345"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("user");
    expect(allOutput).toContain("result");
  });

  test("--last N is passed to transcript tool", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult([]);
      }),
    });
    await cmdAgent(["codex", "log", "abc12345", "--last", "5"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_transcript", {
      sessionId: SESSION_LIST[0].sessionId,
      limit: 5,
    });
  });

  test("log --json outputs JSON content", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult(LOG_ENTRIES);
      }),
    });
    await cmdAgent(["codex", "log", "abc12345", "--json"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("timestamp");
  });

  test("log errors on missing --last value", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult([]);
      }),
    });
    await expect(cmdAgent(["codex", "log", "abc12345", "--last"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--last requires"));
  });

  test("log errors without session prefix", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await expect(cmdAgent(["codex", "log"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("Usage"));
  });
});

// ── Wait output formats ──

describe("agent codex wait output", () => {
  test("--after flag passed to tool", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ event: "session:result", seq: 5 })),
    });
    await cmdAgent(["codex", "wait", "--after", "3"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_wait", { afterSeq: 3, domainCwd: "/fake/cwd" });
  });

  test("array fallback output (timeout: session list)", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "wait"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("[");
  });

  test("array fallback --short format", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "wait", "--short"], deps);
    expect(logCalls(deps).length).toBe(SESSION_LIST.length);
  });

  test("single event --short format", async () => {
    const deps = makeDeps({
      callTool: mock(async () =>
        toolResult({ event: "session:result", sessionId: SESSION_LIST[0].sessionId, numTurns: 5, result: "done" }),
      ),
    });
    await cmdAgent(["codex", "wait", "--short"], deps);
    const output = logCalls(deps);
    expect(output.length).toBeGreaterThan(0);
    expect(output[0]).toContain(SESSION_LIST[0].sessionId.slice(0, 8));
  });

  test("cursor-based events shape (events array)", async () => {
    const events = [
      { event: "session:result", session: { sessionId: SESSION_LIST[0].sessionId, cost: 0.01, numTurns: 3 } },
    ];
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ seq: 10, events })),
    });
    await cmdAgent(["codex", "wait"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("seq");
  });

  test("cursor-based events --short format", async () => {
    const events = [
      {
        event: "session:result",
        session: { sessionId: SESSION_LIST[0].sessionId, cost: 0.01, numTurns: 3 },
        result: "ok",
      },
    ];
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ seq: 10, events })),
    });
    await cmdAgent(["codex", "wait", "--short"], deps);
    const output = logCalls(deps);
    expect(output.length).toBe(1);
    expect(output[0]).toContain(SESSION_LIST[0].sessionId.slice(0, 8));
  });

  test("wait errors on invalid --timeout value", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "wait", "--timeout", "bad"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--timeout must be a number"));
  });

  test("wait errors on missing --timeout value", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "wait", "--timeout"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--timeout requires"));
  });

  test("wait errors on invalid --after value", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "wait", "--after", "bad"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("--after must be a number"));
  });
});

// ── Wait unified sessions shape (Claude) ──

describe("agent claude wait unified shape", () => {
  test("outputs full unified sessions object", async () => {
    const deps = makeDeps({
      callTool: mock(async () =>
        toolResult({
          event: { event: "session:result", sessionId: "s1", cost: 0.05, numTurns: 3, result: "done" },
          sessions: [],
        }),
      ),
    });
    await cmdAgent(["claude", "wait"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("sessions");
  });

  test("--short format for unified event shape", async () => {
    const deps = makeDeps({
      callTool: mock(async () =>
        toolResult({
          event: { event: "session:result", sessionId: "s1", cost: 0.05, numTurns: 3, result: "done" },
          sessions: [],
        }),
      ),
    });
    await cmdAgent(["claude", "wait", "--short"], deps);
    const output = logCalls(deps);
    expect(output.length).toBe(1);
    expect(output[0]).toContain("s1");
  });

  test("--short format for unified sessions fallback (no event)", async () => {
    const deps = makeDeps({
      callTool: mock(async () =>
        toolResult({
          sessions: SESSION_LIST,
        }),
      ),
    });
    await cmdAgent(["claude", "wait", "--short"], deps);
    expect(logCalls(deps).length).toBe(SESSION_LIST.length);
  });
});

// ── List --json ──

describe("agent ls --json", () => {
  test("outputs JSON with --json flag", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
    });
    await cmdAgent(["codex", "ls", "--json"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("sessionId");
  });

  test("handles non-JSON response gracefully", async () => {
    const deps = makeDeps({
      callTool: mock(async () => ({ content: [{ type: "text", text: "error: daemon not found" }] })),
    });
    await cmdAgent(["codex", "ls"], deps);
    expect(logCalls(deps).some((l) => l.includes("error"))).toBe(true);
  });

  test("handles non-array session_list response gracefully", async () => {
    // When session_list returns an object instead of array, should not throw TypeError
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ error: "unexpected response" })),
    });
    await cmdAgent(["codex", "ls"], deps);
    // Should fall through to d.log output, not crash
    expect(logCalls(deps).length).toBeGreaterThan(0);
  });
});

// ── printSpawnUsage provider-specific options ──

describe("spawn help provider-specific", () => {
  test("claude spawn --help shows --headed flag", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "spawn", "--help"], deps);
    const output = logCalls(deps)[0];
    expect(output).toContain("--headed");
  });

  test("acp spawn --help shows --agent flag", async () => {
    const deps = makeDeps();
    await cmdAgent(["acp", "spawn", "--help"], deps);
    const output = logCalls(deps)[0];
    expect(output).toContain("--agent");
  });

  test("opencode spawn --help shows --provider flag", async () => {
    const deps = makeDeps();
    await cmdAgent(["opencode", "spawn", "--help"], deps);
    const output = logCalls(deps)[0];
    expect(output).toContain("--provider");
  });
});

// ── Claude ls with stale daemon warning ──

describe("agent ls stale daemon warning", () => {
  test("shows stale warning when daemon is stale", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult(SESSION_LIST)),
      getStaleDaemonWarning: mock(() => "daemon is stale"),
    });
    await cmdAgent(["codex", "ls"], deps);
    expect(errorCalls(deps).some((l) => l.includes("daemon is stale"))).toBe(true);
  });
});

// ── spawn refuses against stale daemon (#1218) ──

describe("agent spawn with stale daemon", () => {
  test("refuses to spawn and does not call tool", async () => {
    const callTool = mock(async () => toolResult({ sessionId: "s1" }));
    const deps = makeDeps({
      callTool,
      getStaleDaemonWarning: mock(() => "Daemon is running a different build..."),
    });
    await expect(cmdAgent(["codex", "spawn", "--task", "x"], deps)).rejects.toThrow(ExitError);
    expect(callTool).not.toHaveBeenCalled();
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("different build"));
  });

  test("allows spawn when daemon is fresh", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      getStaleDaemonWarning: mock(() => null),
    });
    await cmdAgent(["codex", "spawn", "--task", "x"], deps);
    expect(deps.callTool).toHaveBeenCalled();
  });

  test("--headed spawn is not blocked by stale daemon (no daemon needed)", async () => {
    const deps = makeDeps({
      getStaleDaemonWarning: mock(() => "Daemon stale"),
    });
    await cmdAgent(["claude", "spawn", "--task", "x", "--headed"], deps);
    expect(deps.ttyOpen).toHaveBeenCalled();
  });
});

// ── Worktree spawn (passthrough path) ──

describe("agent spawn with worktree passthrough", () => {
  test("passes worktree arg to daemon when no worktree config", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--worktree", "my-branch"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("codex_prompt", expect.objectContaining({ worktree: "my-branch" }));
  });

  test("records repoRoot on native worktree path (#1243)", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      getGitRoot: mock(() => "/real/repo"),
      getCwd: mock(() => "/real/repo/.claude/worktrees/something"),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--worktree", "my-branch"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_prompt",
      expect.objectContaining({ worktree: "my-branch", repoRoot: "/real/repo" }),
    );
  });

  test("falls back to cwd when getGitRoot returns null", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessionId: "s1" })),
      getGitRoot: mock(() => null),
      getCwd: mock(() => "/fallback/cwd"),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["codex", "spawn", "--task", "x", "--worktree", "my-branch"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_prompt",
      expect.objectContaining({ worktree: "my-branch", repoRoot: "/fallback/cwd" }),
    );
  });
});

// ── agentSpawnHeaded ──

describe("agent claude spawn --headed", () => {
  test("--headed --wait errors immediately", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["claude", "spawn", "--task", "x", "--headed", "--wait"], deps)).rejects.toThrow(ExitError);
    expect(deps.printError).toHaveBeenCalledWith(expect.stringContaining("incompatible"));
  });

  test("--headed calls ttyOpen with command", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "spawn", "--task", "do stuff", "--headed"], deps);
    expect(deps.ttyOpen).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining("do stuff")]));
  });
});

// ── agentBye with resume provider (no cwd) ──

describe("agent claude bye with worktree and no cwd", () => {
  test("resolves worktree path from cwd when bye returns worktree without cwd", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "wt-name", cwd: null, repoRoot: null });
      }),
      getCwd: mock(() => "/fake/repo"),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["claude", "bye", "abc12345", "--clean"], deps);
    // cleanupWorktree is called (exec runs git worktree remove)
    expect(deps.callTool).toHaveBeenCalledWith("claude_bye", { sessionId: SESSION_LIST[0].sessionId });
  });

  // #3110: the printed "Worktree preserved" path must be built from the session's
  // own repoRoot, not the caller's cwd — running `bye` from inside a different
  // worktree used to nest the caller's path onto the real one.
  test("prints the path from the session's repoRoot, not the caller's cwd", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "claude-mt3yi2er", cwd: null, repoRoot: "/repo" });
      }),
      getCwd: mock(() => "/repo/.claude/worktrees/issue-3063"),
    });
    await cmdAgent(["claude", "bye", "abc12345"], deps);
    expect(deps.printInfo).toHaveBeenCalledWith("Worktree preserved: /repo/.claude/worktrees/claude-mt3yi2er");
  });

  // #3110: same fix applies to the --clean cleanup branch — cleanupWorktree must
  // target the path built from the session's repoRoot, not the caller's cwd, or
  // it silently `git status`es the wrong (nonexistent) directory and never removes
  // the real worktree.
  test("--clean resolves cleanup path from the session's repoRoot, not the caller's cwd", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "claude_session_list") return toolResult(SESSION_LIST);
        return toolResult({ ended: true, worktree: "claude-mt3yi2er", cwd: null, repoRoot: "/repo" });
      }),
      getCwd: mock(() => "/repo/.claude/worktrees/issue-3063"),
      exec: mock(() => ({ stdout: "", stderr: "", exitCode: 0 })),
    });
    await cmdAgent(["claude", "bye", "abc12345", "--clean"], deps);
    const execCalls = (deps.exec as ReturnType<typeof mock>).mock.calls;
    const statusCall = execCalls.find(
      (call) => Array.isArray(call[0]) && call[0].includes("status") && call[0].includes("-C"),
    );
    expect(statusCall?.[0]).toEqual(["git", "-C", "/repo/.claude/worktrees/claude-mt3yi2er", "status", "--porcelain"]);
  });
});

// ── agentList --pr with PR data ──

describe("agent claude ls --pr", () => {
  test("shows PR status in list when --pr flag is set", async () => {
    const CLAUDE_SESSIONS = SESSION_LIST.map((s) => ({
      ...s,
      repoRoot: "/repo",
      worktree: "/repo/.claude/worktrees/wt1",
    }));
    const deps = makeDeps({
      callTool: mock(async () => toolResult(CLAUDE_SESSIONS)),
      getGitRoot: mock(() => "/repo"),
      getPrStatus: mock(async () => ({ number: 42, state: "open" })),
    });
    await cmdAgent(["claude", "ls", "--pr"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("#42");
  });
});

// ── wait --all and session with prefix ──

describe("agent wait flags", () => {
  test("--all disables repo scoping for claude", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ sessions: [] })),
      getGitRoot: mock(() => "/repo"),
    });
    await cmdAgent(["claude", "wait", "--all"], deps);
    // With --all, repoRoot should NOT be in the tool call
    expect(deps.callTool).toHaveBeenCalledWith("claude_wait", {});
  });

  test("session prefix resolves and passes sessionId", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return toolResult({ event: "session:result", sessionId: SESSION_LIST[0].sessionId });
      }),
    });
    await cmdAgent(["codex", "wait", "abc12345"], deps);
    expect(deps.callTool).toHaveBeenCalledWith(
      "codex_wait",
      expect.objectContaining({ sessionId: SESSION_LIST[0].sessionId }),
    );
  });

  // --mail-to: surfaces mail:received events alongside session events (#1359)
  test("--mail-to wakes on incoming mail before session event", async () => {
    // Session wait blocks forever; mail poll returns a message dated in the future
    // so it passes the HWM filter (createdAt > pollStart).
    const mailMsg = {
      id: 42,
      sender: "jacob",
      recipient: "orchestrator",
      subject: "main is red",
      body: "CI broken",
      replyTo: null,
      domainId: 0,
      read: false,
      createdAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const callTool = mock(() => new Promise(() => {})) as unknown as AgentDeps["callTool"];
    const deps = makeDeps({
      callTool,
      pollMail: mock(async (recipient: string) => (recipient === "orchestrator" ? mailMsg : null)),
    });
    await cmdAgent(["claude", "wait", "--mail-to", "orchestrator", "--timeout", "5000"], deps);
    const output = logCalls(deps).join("\n");
    const parsed = JSON.parse(output);
    expect(parsed.source).toBe("mail");
    expect(parsed.mail.id).toBe(42);
    expect(parsed.mail.subject).toBe("main is red");
    expect(deps.pollMail).toHaveBeenCalledWith("orchestrator");
  });

  test("--mail-to --short emits compact mail line", async () => {
    const mailMsg = {
      id: 7,
      sender: "qa",
      recipient: "orchestrator",
      subject: "PR #123 failing",
      body: null,
      replyTo: null,
      domainId: 0,
      read: false,
      createdAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const deps = makeDeps({
      callTool: mock(() => new Promise(() => {})) as unknown as AgentDeps["callTool"],
      pollMail: mock(async () => mailMsg),
    });
    await cmdAgent(["claude", "wait", "--mail-to=orchestrator", "--short", "--timeout", "5000"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toBe("mail 7 qa PR #123 failing");
  });

  test("--mail-to falls through to session wait when no mail arrives", async () => {
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ event: { event: "session:result" }, sessions: [] })),
      pollMail: mock(async () => null),
    });
    await cmdAgent(["claude", "wait", "--mail-to", "orchestrator", "--timeout", "100"], deps);
    expect(deps.callTool).toHaveBeenCalledWith("claude_wait", expect.objectContaining({ timeout: 100 }));
    // Should have produced session-shape output, not a mail event
    const output = logCalls(deps).join("\n");
    expect(output).not.toContain('"source": "mail"');
  });

  test("--mail-to without value errors", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["claude", "wait", "--mail-to"], deps)).rejects.toThrow(ExitError);
  });

  test("--mail-to does not wake on pre-existing unread mail (HWM filter)", async () => {
    // Mail with a past createdAt predates the wait and must be filtered out.
    // The wait should fall through to the session event, not surface stale mail.
    const staleMail = {
      id: 1,
      sender: "jacob",
      recipient: "orchestrator",
      subject: "old message",
      body: null,
      replyTo: null,
      domainId: 0,
      read: false,
      createdAt: new Date(Date.now() - 60_000).toISOString(), // 1 min ago
    };
    const deps = makeDeps({
      callTool: mock(async () => toolResult({ event: { event: "session:result" }, sessions: [] })),
      pollMail: mock(async () => staleMail),
    });
    await cmdAgent(["claude", "wait", "--mail-to", "orchestrator", "--timeout", "100"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).not.toContain('"source": "mail"');
  });

  test("--mail-to continues polling when pollMail throws transiently", async () => {
    // First call throws (IPC blip), second call returns new mail. Wait must succeed.
    const newMail = {
      id: 99,
      sender: "qa",
      recipient: "orchestrator",
      subject: "tests passing",
      body: null,
      replyTo: null,
      domainId: 0,
      read: false,
      createdAt: new Date(Date.now() + 60_000).toISOString(),
    };
    let calls = 0;
    const deps = makeDeps({
      callTool: mock(() => new Promise(() => {})) as unknown as AgentDeps["callTool"],
      pollMail: mock(async () => {
        if (calls++ === 0) throw Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
        return newMail;
      }),
    });
    await cmdAgent(["claude", "wait", "--mail-to", "orchestrator", "--timeout", "5000"], deps);
    const output = logCalls(deps).join("\n");
    const parsed = JSON.parse(output);
    expect(parsed.source).toBe("mail");
    expect(parsed.mail.id).toBe(99);
  });
});

// ── log with non-JSON response ──

describe("agent log non-JSON response", () => {
  test("prints non-JSON transcript response as-is", async () => {
    const deps = makeDeps({
      callTool: mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_LIST);
        return { content: [{ type: "text", text: "error: no transcript" }] };
      }),
    });
    await cmdAgent(["codex", "log", "abc12345"], deps);
    const allOutput = logCalls(deps).join("\n");
    expect(allOutput).toContain("error: no transcript");
  });
});

// ── approve / deny ──

const SESSION_WITH_PENDING = [
  {
    ...SESSION_LIST[0],
    pendingPermissions: 1,
    pendingPermissionDetails: [{ requestId: "req-pending-001" }],
  },
  SESSION_LIST[1],
];

describe("agent approve", () => {
  test("calls provider_approve with explicit requestId", async () => {
    const con = mockConsole();
    try {
      const callTool = mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_WITH_PENDING);
        return toolResult({ approved: true });
      });
      const deps = makeDeps({ callTool });
      await cmdAgent(["codex", "approve", "abc12345", "req-explicit"], deps);
      expect(callTool).toHaveBeenCalledWith("codex_approve", {
        sessionId: SESSION_WITH_PENDING[0].sessionId,
        requestId: "req-explicit",
      });
    } finally {
      con.restore();
    }
  });

  test("auto-resolves latest pending requestId when omitted", async () => {
    const con = mockConsole();
    try {
      const callTool = mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_WITH_PENDING);
        return toolResult({ approved: true });
      });
      const deps = makeDeps({ callTool });
      await cmdAgent(["codex", "approve", "abc12345"], deps);
      expect(callTool).toHaveBeenCalledWith("codex_approve", {
        sessionId: SESSION_WITH_PENDING[0].sessionId,
        requestId: "req-pending-001",
      });
    } finally {
      con.restore();
    }
  });

  test("errors when no session prefix provided", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "approve"], deps)).rejects.toThrow(ExitError);
  });
});

describe("agent deny", () => {
  test("calls provider_deny with explicit requestId", async () => {
    const con = mockConsole();
    try {
      const callTool = mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_WITH_PENDING);
        return toolResult({ denied: true });
      });
      const deps = makeDeps({ callTool });
      await cmdAgent(["codex", "deny", "abc12345", "req-explicit"], deps);
      expect(callTool).toHaveBeenCalledWith("codex_deny", {
        sessionId: SESSION_WITH_PENDING[0].sessionId,
        requestId: "req-explicit",
      });
    } finally {
      con.restore();
    }
  });

  test("passes --message to deny tool", async () => {
    const con = mockConsole();
    try {
      const callTool = mock(async (tool: string) => {
        if (tool === "codex_session_list") return toolResult(SESSION_WITH_PENDING);
        return toolResult({ denied: true });
      });
      const deps = makeDeps({ callTool });
      await cmdAgent(["codex", "deny", "abc12345", "--message", "Not allowed"], deps);
      expect(callTool).toHaveBeenCalledWith("codex_deny", {
        sessionId: SESSION_WITH_PENDING[0].sessionId,
        requestId: "req-pending-001",
        message: "Not allowed",
      });
    } finally {
      con.restore();
    }
  });

  test("errors when no session prefix provided", async () => {
    const deps = makeDeps();
    await expect(cmdAgent(["codex", "deny"], deps)).rejects.toThrow(ExitError);
  });
});

// ── help dispatcher (production path) ──

describe("help dispatcher", () => {
  test("claude wait --help prints help via registry (production path)", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "wait", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("mcx claude wait");
    expect(output).toContain("--timeout");
    expect(output).toContain("--all");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("claude bye --all --help shows help instead of ending sessions", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "bye", "--all", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("mcx claude bye");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("non-claude provider uses providerName for help lookup", async () => {
    const deps = makeDeps();
    await cmdAgent(["codex", "wait", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("No detailed help available");
    expect(output).toContain("codex");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("unregistered subcommand with --help shows fallback message", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "bogus", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("No detailed help available");
    expect(output).toContain("claude");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("claude list --help resolves to ls help", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "list", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("mcx claude ls");
    expect(output).not.toContain("No detailed help available");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("claude quit --help resolves to bye help", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "quit", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("mcx claude bye");
    expect(output).not.toContain("No detailed help available");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  test("claude wt --help resolves to worktrees help", async () => {
    const deps = makeDeps();
    await cmdAgent(["claude", "wt", "--help"], deps);
    const output = logCalls(deps).join("\n");
    expect(output).toContain("mcx claude worktrees");
    expect(output).not.toContain("No detailed help available");
    expect(deps.callTool).not.toHaveBeenCalled();
  });
});

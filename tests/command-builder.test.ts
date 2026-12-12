import { describe, it, expect } from "vitest";
import type { CodexCapabilities } from "../src/codex/capabilities.js";
import {
  buildDiscussCommand,
  buildExecCommand,
  buildReviewCommand,
} from "../src/codex/command-builder.js";
import { CodexMcpError } from "../src/codex/errors.js";

const MODERN_CAPS: CodexCapabilities = {
  version: "0.174.0",
  jsonFlag: "--json",
  hasOutputLastMessage: true,
  hasSkipGitRepoCheck: true,
  hasWorktree: true,
  hasAddDir: true,
  hasImageFlag: true,
  hasResume: true,
  hasFork: true,
  hasReview: true,
  hasConfigOverride: true,
};

const LEGACY_CAPS: CodexCapabilities = {
  version: "0.42.0",
  jsonFlag: "--experimental-json",
  hasOutputLastMessage: false,
  hasSkipGitRepoCheck: false,
  hasWorktree: false,
  hasAddDir: false,
  hasImageFlag: false,
  hasResume: true,
  hasFork: false,
  hasReview: false,
  hasConfigOverride: true,
};

describe("buildDiscussCommand", () => {
  it("locks read-only and prepends perspective on new discussion", () => {
    const cmd = buildDiscussCommand(
      {
        prompt: "Compare event sourcing vs CRUD",
        perspective: "devil's advocate",
        model: "gpt-5",
        reasoningEffort: "high",
        skipGitRepoCheck: true,
      },
      MODERN_CAPS,
      "/tmp/out.txt",
    );
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args).toContain("--json");
    expect(cmd.args).toContain("-s");
    expect(cmd.args).toContain("read-only");
    expect(cmd.args).toContain("--skip-git-repo-check");
    expect(cmd.args).toContain("-o");
    expect(cmd.args).toContain("/tmp/out.txt");
    expect(cmd.args.at(-1)).toBe("-");
    expect(cmd.stdinPrompt).toContain("devil's advocate");
    expect(cmd.stdinPrompt).toContain("Compare event sourcing vs CRUD");
  });

  it("uses codex exec fork when forkFromSessionId is provided", () => {
    const cmd = buildDiscussCommand(
      { prompt: "Try an alternative", forkFromSessionId: "sess-123" },
      MODERN_CAPS,
    );
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "fork"]);
    expect(cmd.args).toContain('sandbox_mode="read-only"');
    expect(cmd.args.slice(-2)).toEqual(["sess-123", "-"]);
  });

  it("rejects both sessionId and forkFromSessionId", () => {
    expect(() =>
      buildDiscussCommand(
        { prompt: "hi", sessionId: "a", forkFromSessionId: "b" },
        MODERN_CAPS,
      ),
    ).toThrow(CodexMcpError);
  });

  it("throws UNSUPPORTED_BY_CODEX_VERSION when forking on legacy CLI", () => {
    try {
      buildDiscussCommand(
        { prompt: "hi", forkFromSessionId: "a" },
        LEGACY_CAPS,
      );
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("UNSUPPORTED_BY_CODEX_VERSION");
    }
  });
});

describe("buildExecCommand", () => {
  it("builds modern workspace-write command with worktree and addDirs", () => {
    const cmd = buildExecCommand(
      {
        prompt: "Fix bug",
        sandbox: "workspace-write",
        worktree: true,
        addDirs: ["/extra/dir"],
        images: ["/tmp/shot.png"],
      },
      MODERN_CAPS,
    );
    expect(cmd.sandbox).toBe("workspace-write");
    expect(cmd.args).toContain("--worktree");
    expect(cmd.args).toContain("--add-dir");
    expect(cmd.args).toContain("/extra/dir");
    expect(cmd.args).toContain("-i");
    expect(cmd.args).toContain("/tmp/shot.png");
  });

  it("throws UNSUPPORTED_BY_CODEX_VERSION if worktree requested on legacy CLI", () => {
    try {
      buildExecCommand(
        { prompt: "Fix", sandbox: "workspace-write", worktree: true },
        LEGACY_CAPS,
      );
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("UNSUPPORTED_BY_CODEX_VERSION");
    }
  });
});

describe("buildReviewCommand", () => {
  it("uses native codex exec review on modern CLI when no custom prompt is given", () => {
    const cmd = buildReviewCommand(
      { baseBranch: "main", title: "Auth refactor" },
      MODERN_CAPS,
      "/tmp/rev.txt",
    );
    expect(cmd.degradedReviewMode).toBe(false);
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "review"]);
    expect(cmd.args).toContain("--base");
    expect(cmd.args).toContain("main");
    expect(cmd.args).toContain("--title");
    expect(cmd.args).toContain("Auth refactor");
    expect(cmd.args).not.toContain("-");
    expect(cmd.stdinPrompt).toBeUndefined();
  });

  it("falls back to read-only codex exec when review target is combined with custom prompt", () => {
    const cmd = buildReviewCommand(
      { baseBranch: "main", title: "Auth refactor", prompt: "Check races" },
      MODERN_CAPS,
      "/tmp/rev.txt",
    );
    expect(cmd.degradedReviewMode).toBe(true);
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args[0]).toBe("exec");
    expect(cmd.args).not.toContain("review");
    expect(cmd.args).toContain("-s");
    expect(cmd.args).toContain("read-only");
    expect(cmd.stdinPrompt).toContain("main");
    expect(cmd.stdinPrompt).toContain("Check races");
  });

  it("treats prompt alone as additional focus on uncommitted changes", () => {
    const cmd = buildReviewCommand({ prompt: "Check races" }, MODERN_CAPS);
    expect(cmd.degradedReviewMode).toBe(true);
    expect(cmd.degradationReason).toBe("TARGET_WITH_CUSTOM_PROMPT");
    expect(cmd.args.slice(0, 3)).toEqual(["exec", "-s", "read-only"]);
    expect(cmd.stdinPrompt).toContain("all uncommitted changes");
    expect(cmd.stdinPrompt).toContain("Additional focus instructions: Check races");
    expect(() => buildReviewCommand({ uncommitted: false, prompt: "focus" }, MODERN_CAPS))
      .toThrow(expect.objectContaining({ code: "INVALID_ARGS" }));
  });

  it("rejects explicit uncommitted: false when no other review target or prompt is given", () => {
    try {
      buildReviewCommand({ uncommitted: false }, MODERN_CAPS);
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_ARGS");
    }
  });

  it("rejects worktree combined with sessionId in buildExecCommand", () => {
    try {
      buildExecCommand(
        { prompt: "Fix", sandbox: "workspace-write", sessionId: "s-1", worktree: true },
        MODERN_CAPS,
      );
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_ARGS");
    }
  });

  it("rejects resume when hasConfigOverride is false to prevent silent sandbox bypass", () => {
    const noConfigCaps: CodexCapabilities = { ...MODERN_CAPS, hasConfigOverride: false };
    try {
      buildDiscussCommand({ prompt: "Continue", sessionId: "s-1" }, noConfigCaps);
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("UNSUPPORTED_BY_CODEX_VERSION");
    }
  });

  it("rejects sessionId starting with dash as INVALID_ARGS", () => {
    try {
      buildDiscussCommand({ prompt: "Hi", sessionId: "--last" }, MODERN_CAPS);
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_ARGS");
    }
  });

  it("degrades cleanly to codex exec read-only on legacy CLI without review subcommand", () => {
    const cmd = buildReviewCommand({ commit: "abc1234" }, LEGACY_CAPS);
    expect(cmd.degradedReviewMode).toBe(true);
    expect(cmd.sandbox).toBe("read-only");
    expect(cmd.args[0]).toBe("exec");
    expect(cmd.args).toContain("--experimental-json");
    expect(cmd.stdinPrompt).toContain("abc1234");
  });

  it("throws INVALID_ARGS when multiple review targets are supplied", () => {
    try {
      buildReviewCommand({ uncommitted: true, baseBranch: "main" }, MODERN_CAPS);
      expect.unreachable();
    } catch (err) {
      expect((err as CodexMcpError).code).toBe("INVALID_ARGS");
    }
  });
});

it("uses subcommand flags independently of exec and preserves sandbox enforcement", () => {
  const caps = { ...MODERN_CAPS, subcommands: {
    resume: LEGACY_CAPS, fork: LEGACY_CAPS, review: LEGACY_CAPS,
  } };
  for (const cmd of [
    buildDiscussCommand({ prompt: "hi", forkFromSessionId: "s", skipGitRepoCheck: true }, caps, "out"),
    buildExecCommand({ prompt: "hi", sessionId: "s", sandbox: "read-only" }, caps, "out"),
    buildReviewCommand({}, caps, "out"),
  ]) {
    expect(cmd.args).toContain("--experimental-json");
    expect(cmd.args).not.toContain("--json");
    expect(cmd.args).not.toContain("--skip-git-repo-check");
    expect(cmd.usesOutputLastMessage).toBe(false);
  }
  expect(() => buildExecCommand({ prompt: "hi", sessionId: "s", sandbox: "read-only", images: ["a"] }, caps))
    .toThrow(CodexMcpError);
  const restricted = { ...MODERN_CAPS, hasConfigOverride: false };
  const limited = { ...MODERN_CAPS, subcommands: { review: restricted, fork: restricted, resume: restricted } };
  expect(() => buildDiscussCommand({ prompt: "hi", forkFromSessionId: "s" }, limited)).toThrow(CodexMcpError);
  expect(() => buildDiscussCommand({ prompt: "hi", sessionId: "s" }, limited)).toThrow(CodexMcpError);
  expect(buildReviewCommand({}, limited, "out")).toMatchObject({
    degradationReason: "NO_CONFIG_OVERRIDE", usesOutputLastMessage: true,
  });
  expect(buildReviewCommand({}, LEGACY_CAPS).degradationReason).toBe("NO_NATIVE_REVIEW");
});

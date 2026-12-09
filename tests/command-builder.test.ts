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
  it("uses native codex exec review on modern CLI", () => {
    const cmd = buildReviewCommand(
      { baseBranch: "main", title: "Auth refactor", prompt: "Check races" },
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
    expect(cmd.args.at(-1)).toBe("-");
    expect(cmd.stdinPrompt).toBe("Check races");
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

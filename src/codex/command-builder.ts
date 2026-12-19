import type { CodexCapabilities, SubcommandCapabilities } from "./capabilities.js";
import type { ReasoningEffort } from "../config.js";
import { CodexMcpError } from "./errors.js";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface BuiltCodexCommand {
  args: string[];
  stdinPrompt?: string;
  sandbox: SandboxMode;
  degradedReviewMode: boolean;
  degradationReason?: "NO_NATIVE_REVIEW" | "NO_CONFIG_OVERRIDE" | "TARGET_WITH_CUSTOM_PROMPT";
  usesOutputLastMessage: boolean;
}

export interface DiscussCommandInput {
  prompt: string;
  sessionId?: string;
  forkFromSessionId?: string;
  perspective?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  skipGitRepoCheck?: boolean;
}

export interface ExecCommandInput {
  prompt: string;
  sandbox: SandboxMode;
  sessionId?: string;
  worktree?: boolean;
  addDirs?: string[];
  images?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  skipGitRepoCheck?: boolean;
}

export interface ReviewCommandInput {
  uncommitted?: boolean;
  baseBranch?: string;
  commit?: string;
  title?: string;
  prompt?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

function assertSupported(
  condition: boolean,
  featureName: string,
  caps: CodexCapabilities,
): void {
  if (!condition) {
    throw new CodexMcpError(
      "UNSUPPORTED_BY_CODEX_VERSION",
      `Installed codex-cli (${caps.version ?? "unknown"}) does not support ${featureName}. Please upgrade @openai/codex.`,
      { featureName, codexVersion: caps.version },
    );
  }
}

function sandboxArgs(caps: CodexCapabilities, mode: SandboxMode): string[] {
  if (caps.sandboxFlag !== null) return [caps.sandboxFlag ?? "-s", mode];
  assertSupported(caps.hasConfigOverride, "sandbox configuration", caps);
  return [caps.configFlag ?? "-c", 'sandbox_mode="' + mode + '"'];
}

function appendCommonFlags(
  args: string[],
  caps: SubcommandCapabilities,
  opts: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    skipGitRepoCheck?: boolean;
    outputFile?: string;
  },
): boolean {
  if (caps.jsonFlag) args.push(caps.jsonFlag);
  if (opts.model) {
    if (caps.modelFlag !== null) args.push(caps.modelFlag ?? "-m", opts.model);
    else if (caps.hasConfigOverride) args.push(caps.configFlag ?? "-c", "model=" + JSON.stringify(opts.model));
    else throw new CodexMcpError("UNSUPPORTED_BY_CODEX_VERSION", "CLI cannot apply model override.");
  }
  if (opts.reasoningEffort && !caps.hasConfigOverride) {
    throw new CodexMcpError("UNSUPPORTED_BY_CODEX_VERSION", "CLI cannot apply reasoning effort.");
  }
  if (opts.reasoningEffort && caps.hasConfigOverride) {
    args.push(caps.configFlag ?? "-c", `model_reasoning_effort="${opts.reasoningEffort}"`);
  }
  if (opts.skipGitRepoCheck && caps.hasSkipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  let usesOutputLastMessage = false;
  if (opts.outputFile && caps.hasOutputLastMessage) {
    args.push(caps.outputFlag ?? "-o", opts.outputFile);
    usesOutputLastMessage = true;
  }
  return usesOutputLastMessage;
}

function formatDiscussPrompt(prompt: string, perspective?: string): string {
  const guidance = [
    "Discussion mode (read-only): do not attempt to modify files.",
    perspective ? `Adopt this perspective/lens for your response: ${perspective}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${guidance}\n\n${prompt}`;
}

function validateSessionId(id: string, fieldName: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      `Invalid ${fieldName}: must be a non-empty session identifier that does not start with "-".`,
      { fieldName },
    );
  }
  return trimmed;
}

export function buildDiscussCommand(
  input: DiscussCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  if (input.sessionId !== undefined && input.forkFromSessionId !== undefined) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "Cannot specify both sessionId and forkFromSessionId in codex_discuss.",
    );
  }

  const sandbox: SandboxMode = "read-only";
  const stdinPrompt = formatDiscussPrompt(input.prompt, input.perspective);
  const args: string[] = ["exec"];

  if (input.forkFromSessionId !== undefined) {
    const forkId = validateSessionId(input.forkFromSessionId, "forkFromSessionId");
    assertSupported(caps.hasFork, "`codex exec fork`", caps);
    const flags = caps.subcommands?.fork ?? caps;
    assertSupported(flags.hasConfigOverride, "`-c sandbox_mode=...` for fork", caps);
    args.push("fork", flags.configFlag ?? "-c", 'sandbox_mode="read-only"');
    const usesOutputLastMessage = appendCommonFlags(args, flags, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(forkId, "-");
    return {
      args,
      stdinPrompt,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  if (input.sessionId !== undefined) {
    const resumeId = validateSessionId(input.sessionId, "sessionId");
    assertSupported(caps.hasResume, "`codex exec resume`", caps);
    const flags = caps.subcommands?.resume ?? caps;
    assertSupported(flags.hasConfigOverride, "`-c sandbox_mode=...` for resume", caps);
    args.push("resume", flags.configFlag ?? "-c", 'sandbox_mode="read-only"');
    const usesOutputLastMessage = appendCommonFlags(args, flags, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(resumeId, "-");
    return {
      args,
      stdinPrompt,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  args.push(...sandboxArgs(caps, sandbox));
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    skipGitRepoCheck: input.skipGitRepoCheck,
    outputFile,
  });
  args.push("-");
  return {
    args,
    stdinPrompt,
    sandbox,
    degradedReviewMode: false,
    usesOutputLastMessage,
  };
}

export function buildExecCommand(
  input: ExecCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  if (input.worktree && input.sessionId !== undefined) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "`worktree` cannot be combined with `sessionId` (Codex CLI does not allow `--worktree` on `exec resume`).",
    );
  }
  if (input.worktree) assertSupported(caps.hasWorktree, "`--worktree`", caps);
  if (input.addDirs?.length) {
    if (input.sessionId !== undefined) {
      throw new CodexMcpError(
        "INVALID_ARGS",
        "`addDirs` is only supported when starting a new session (cannot be combined with `sessionId`).",
      );
    }
    assertSupported(caps.hasAddDir, "`--add-dir`", caps);
  }
  if (input.images?.length) {
    const flags = input.sessionId !== undefined ? caps.subcommands?.resume ?? caps : caps;
    assertSupported(flags.hasImageFlag, "`--image`", caps);
  }

  const args: string[] = ["exec"];
  if (input.sessionId !== undefined) {
    const resumeId = validateSessionId(input.sessionId, "sessionId");
    assertSupported(caps.hasResume, "`codex exec resume`", caps);
    const flags = caps.subcommands?.resume ?? caps;
    assertSupported(flags.hasConfigOverride, "`-c sandbox_mode=...` for resume", caps);
    args.push("resume", flags.configFlag ?? "-c", `sandbox_mode="${input.sandbox}"`);
    if (input.images?.length) {
      for (const img of input.images) args.push(flags.imageFlag ?? "-i", img);
    }
    const usesOutputLastMessage = appendCommonFlags(args, flags, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skipGitRepoCheck: input.skipGitRepoCheck,
      outputFile,
    });
    args.push(resumeId, "-");
    return {
      args,
      stdinPrompt: input.prompt,
      sandbox: input.sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  args.push(...sandboxArgs(caps, input.sandbox));
  if (input.worktree) args.push("--worktree");
  if (input.addDirs?.length) {
    for (const dir of input.addDirs) args.push("--add-dir", dir);
  }
  if (input.images?.length) {
    for (const img of input.images) args.push(caps.imageFlag ?? "-i", img);
  }
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    skipGitRepoCheck: input.skipGitRepoCheck,
    outputFile,
  });
  args.push("-");
  return {
    args,
    stdinPrompt: input.prompt,
    sandbox: input.sandbox,
    degradedReviewMode: false,
    usesOutputLastMessage,
  };
}

export function buildReviewCommand(
  input: ReviewCommandInput,
  caps: CodexCapabilities,
  outputFile?: string,
): BuiltCodexCommand {
  const trimmedPrompt = input.prompt?.trim() || undefined;
  const targetCount = [
    input.uncommitted === true,
    Boolean(input.baseBranch),
    Boolean(input.commit),
  ].filter(Boolean).length;

  if (targetCount > 1) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "Specify at most one review target: uncommitted, baseBranch, or commit.",
    );
  }

  if (input.uncommitted === false && targetCount === 0) {
    throw new CodexMcpError(
      "INVALID_ARGS",
      "Review target cannot be empty when uncommitted is explicitly false. Provide baseBranch or commit.",
    );
  }

  const useUncommitted = !input.baseBranch && !input.commit;
  const sandbox: SandboxMode = "read-only";
  const flags = caps.subcommands?.review ?? caps;
  // Native review cannot combine a target with positional focus instructions.
  const degradationReason = trimmedPrompt ? "TARGET_WITH_CUSTOM_PROMPT"
    : !caps.hasReview ? "NO_NATIVE_REVIEW"
    : !flags.hasConfigOverride ? "NO_CONFIG_OVERRIDE"
    : undefined;

  if (!degradationReason) {
    const args: string[] = ["exec", "review", flags.configFlag ?? "-c", 'sandbox_mode="read-only"'];
    if (useUncommitted) args.push("--uncommitted");
    if (input.baseBranch) args.push("--base", input.baseBranch);
    if (input.commit) args.push("--commit", input.commit);
    if (input.title) args.push("--title", input.title);

    const usesOutputLastMessage = appendCommonFlags(args, flags, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      outputFile,
    });

    return {
      args,
      stdinPrompt: undefined,
      sandbox,
      degradedReviewMode: false,
      usesOutputLastMessage,
    };
  }

  const scopeDesc = input.baseBranch
    ? `git diff against base branch "${input.baseBranch}"`
    : input.commit
      ? `commit ${input.commit} (using git show ${input.commit})`
      : "all uncommitted changes (staged, unstaged, and untracked files via git status & git diff)";
  const fallbackPrompt = [
    `Perform a thorough read-only code review of ${scopeDesc}.`,
    input.title ? `Review title: ${input.title}.` : "",
    trimmedPrompt ? `Additional focus instructions: ${trimmedPrompt}` : "",
    "Report concrete bugs, regressions, security/edge-case risks, and actionable recommendations with file paths and line numbers.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const args: string[] = ["exec", ...sandboxArgs(caps, sandbox)];
  const usesOutputLastMessage = appendCommonFlags(args, caps, {
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    outputFile,
  });
  args.push("-");

  return {
    args,
    stdinPrompt: fallbackPrompt,
    sandbox,
    degradedReviewMode: true,
    degradationReason,
    usesOutputLastMessage,
  };
}

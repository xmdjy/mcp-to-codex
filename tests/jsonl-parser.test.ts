import { describe, it, expect } from "vitest";
import { CodexJsonlParser } from "../src/codex/jsonl-parser.js";

import {
  MAX_DIAGNOSTIC_BYTES, MAX_JSONL_LINE_BYTES, MAX_REASONING_BYTES, MAX_REPLY_BYTES,
} from "../src/config.js";

function item(type: string, text: string): string {
  return JSON.stringify({ type: "item.completed", item: { type, text } }) + "\n";
}

describe("CodexJsonlParser", () => {
  it("discards reasoning by default across event formats", () => {
    const parser = new CodexJsonlParser();
    parser.push(item("reasoning", "private"));
    parser.push('{"msg":{"type":"agent_reasoning","text":"private"}}\n');
    parser.push('{"type":"response.completed","response":{"output":[{"type":"reasoning","text":"private"}]}}\n');
    expect(parser.getResult()).toMatchObject({ reasoning: [], reply: "", turnFailed: false });
  });

  it("bounds reasoning including the marker without splitting UTF-8", () => {
    const parser = new CodexJsonlParser({ includeReasoning: true });
    parser.push(item("reasoning", "a".repeat(MAX_REASONING_BYTES)));
    expect(parser.getResult().reasoning[0]).toHaveLength(MAX_REASONING_BYTES);
    parser.push(item("reasoning", "界".repeat(100)));
    parser.push(item("reasoning", "ignored"));
    const result = parser.getResult();
    const text = result.reasoning.join("\n");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_REASONING_BYTES);
    expect(text.endsWith("[truncated]")).toBe(true);
    expect(result.outputLimitExceeded).toBeNull();
  });

  it("drops oversized partial lines and resumes at the next newline", () => {
    const parser = new CodexJsonlParser();
    parser.push(" ".repeat(MAX_JSONL_LINE_BYTES));
    expect(parser.getResult().outputLimitExceeded).toBeNull();
    parser.push("界");
    expect(parser.getResult().outputLimitExceeded).toBeTruthy();
    parser.push('ignored\n{"type":"turn.failed"}');
    parser.flush();
    expect(parser.getResult()).toMatchObject({ turnFailed: true, rawNonJsonLines: [] });
  });

  it("counts UTF-8 bytes and separators across replies", () => {
    const parser = new CodexJsonlParser();
    parser.push(item("agent_message", "a".repeat(MAX_REPLY_BYTES - 5)));
    parser.push(item("agent_message", "界"));
    expect(parser.getResult().outputLimitExceeded).toBeNull();
    parser.push(item("agent_message", "x"));
    expect(parser.getResult().outputLimitExceeded).toBeTruthy();
    expect(Buffer.byteLength(parser.getResult().reply)).toBeLessThanOrEqual(MAX_REPLY_BYTES);
  });

  it("separates the plain reply budget from bounded diagnostics", () => {
    const parser = new CodexJsonlParser();
    parser.push("界".repeat(Math.floor(MAX_REPLY_BYTES / 3)) + "\n");
    expect(Buffer.byteLength(parser.getResult().reply)).toBeGreaterThan(MAX_DIAGNOSTIC_BYTES);
    parser.push("xx\n");
    expect(parser.getResult().outputLimitExceeded).toBeTruthy();
    parser.push(JSON.stringify({ type: "error", message: "界".repeat(MAX_DIAGNOSTIC_BYTES) }) + "\n");
    const { errors, rawNonJsonLines } = parser.getResult();
    for (const lines of [errors, rawNonJsonLines]) {
      expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
      expect(lines.join("")).not.toContain("�");
    }
  });

  it("parses modern 0.174.0 JSONL events while ignoring WARNING lines", () => {
    const parser = new CodexJsonlParser({ includeReasoning: true });
    const lines = [
      "WARNING: proceeding, even though we could not create PATH aliases",
      JSON.stringify({ type: "thread.started", thread_id: "019c-abc" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "reasoning", text: "Comparing two designs" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Here is my analysis." },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n") + "\n";

    const events = parser.push(Buffer.from(lines, "utf8"));
    parser.flush();

    expect(events.length).toBeGreaterThanOrEqual(3);
    const res = parser.getResult();
    expect(res.sessionId).toBe("019c-abc");
    expect(res.reply).toBe("Here is my analysis.");
    expect(res.reasoning).toEqual(["Comparing two designs"]);
    expect(res.sawJsonEvent).toBe(true);
  });

  it("handles legacy msg.type schema and session_id", () => {
    const parser = new CodexJsonlParser({ includeReasoning: true });
    const lines = [
      JSON.stringify({ session_id: "legacy-1", msg: { type: "agent_reasoning", text: "Step 1" } }),
      JSON.stringify({ msg: { type: "agent_message", message: "Legacy reply" } }),
    ].join("\n") + "\n";

    parser.push(lines);
    parser.flush();
    const res = parser.getResult();
    expect(res.sessionId).toBe("legacy-1");
    expect(res.reply).toBe("Legacy reply");
    expect(res.reasoning).toEqual(["Step 1"]);
  });

  it("handles multi-byte UTF-8 Chinese characters split across Buffer chunks", () => {
    const parser = new CodexJsonlParser();
    const full = Buffer.from(
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "你好世界，这是中文测试" },
      }) + "\n",
      "utf8",
    );

    const splitIndex = full.indexOf(Buffer.from("你", "utf8")) + 1;
    parser.push(full.subarray(0, splitIndex));
    parser.push(full.subarray(splitIndex));
    parser.flush();

    expect(parser.getResult().reply).toBe("你好世界，这是中文测试");
  });

  it("captures plain text lines when no JSON events exist (legacy non-JSON mode)", () => {
    const parser = new CodexJsonlParser();
    parser.push("WARNING: minor\nPlain text answer line 1\nLine 2\n");
    parser.flush();
    const res = parser.getResult();
    expect(res.sawJsonEvent).toBe(false);
    expect(res.reply).toBe("Plain text answer line 1\nLine 2");
  });

  it("extracts response.completed assistant text and does not overwrite initial sessionId", () => {
    const parser = new CodexJsonlParser();
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "main-thread-1" }),
      JSON.stringify({
        type: "response.completed",
        response: {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "From response.completed" }],
            },
          ],
        },
        payload: { session_id: "nested-sub-session-999" },
      }),
      JSON.stringify({ type: "turn.failed", error: { message: "Quota exceeded" } }),
    ].join("\n") + "\n";

    parser.push(lines);
    parser.flush();
    const res = parser.getResult();
    expect(res.sessionId).toBe("main-thread-1");
    expect(res.reply).toBe("From response.completed");
    expect(res.turnFailed).toBe(true);
    expect(res.errors).toEqual(["Quota exceeded"]);
  });
});

it("keeps JSON replies in legacy text mode, even when they resemble events", () => {
  for (const text of ['{"answer":42}', '{"type":"turn.failed"}']) {
    const parser = new CodexJsonlParser({ plainText: true });
    parser.push(text);
    parser.flush();
    expect(parser.getResult()).toMatchObject({ reply: text, turnFailed: false });
  }
});

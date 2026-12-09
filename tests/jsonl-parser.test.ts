import { describe, it, expect } from "vitest";
import { CodexJsonlParser } from "../src/codex/jsonl-parser.js";

describe("CodexJsonlParser", () => {
  it("parses modern 0.174.0 JSONL events while ignoring WARNING lines", () => {
    const parser = new CodexJsonlParser();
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
    const parser = new CodexJsonlParser();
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
    expect(res.errors).toEqual(["Quota exceeded"]);
  });
});

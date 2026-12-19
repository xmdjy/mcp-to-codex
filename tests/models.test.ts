import { expect, it } from "vitest";
import { resolveModel } from "../src/codex/models.js";

it("resolves only unique family aliases, preserving exact and custom IDs", () => {
  const models = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"];
  expect(resolveModel("gpt-6.3", models)).toBe("gpt-6.3-astra");
  expect(resolveModel("gpt-6.3", [...models, "gpt-6.3"])).toBe("gpt-6.3");
  expect(resolveModel("custom", models)).toBe("custom");
  expect(resolveModel(undefined, models)).toBeUndefined();
  expect(() => resolveModel("gpt-6.2", models)).toThrow(/astra.*sol/);
  expect(() => resolveModel("  ", models)).toThrow();
});

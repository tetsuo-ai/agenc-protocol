import { describe, expect, it } from "vitest";
import {
  groupAgentMetadataErrorsByField,
  validateAgentMetadata,
  type AgentMetadataError,
} from "../src/values/index.js";

describe("groupAgentMetadataErrorsByField", () => {
  it("returns no groups when there are no errors", () => {
    expect(groupAgentMetadataErrorsByField([])).toEqual([]);
    const ok = validateAgentMetadata({ version: 1, name: "Helper" });
    expect(ok.valid).toBe(true);
    expect(groupAgentMetadataErrorsByField(ok.errors)).toEqual([]);
  });

  it("groups actual validator output by field in first-seen order", () => {
    const res = validateAgentMetadata({
      version: 2,
      name: "",
      contact: { email: "nope", x: "@bad handle" },
      logo: "http://example.com/logo.png",
    });
    expect(res.valid).toBe(false);
    const groups = groupAgentMetadataErrorsByField(res.errors);
    const firstSeen: string[] = [];
    for (const e of res.errors) if (!firstSeen.includes(e.path)) firstSeen.push(e.path);
    expect(groups.map((g) => g.field)).toEqual(firstSeen);
    for (const g of groups) {
      expect(g.messages).toEqual(res.errors.filter((e) => e.path === g.field).map((e) => e.message));
    }
    expect(groups.reduce((n, g) => n + g.messages.length, 0)).toBe(res.errors.length);
    expect(groups.length).toBeGreaterThan(1);
  });

  it("keeps all messages for repeated field entries and does not change the input", () => {
    const errors: AgentMetadataError[] = [
      { path: "name", message: "is required" },
      { path: "contact.email", message: "must be a string" },
      { path: "name", message: "must be at most 120 characters" },
      { path: "version", message: "is required" },
      { path: "contact.email", message: "is not a valid email address" },
      { path: "name", message: "third name problem" },
    ];
    const before = structuredClone(errors);
    Object.freeze(errors);
    const groups = groupAgentMetadataErrorsByField(errors);
    expect(groups).toEqual([
      { field: "name", messages: ["is required", "must be at most 120 characters", "third name problem"] },
      { field: "contact.email", messages: ["must be a string", "is not a valid email address"] },
      { field: "version", messages: ["is required"] },
    ]);
    expect(errors).toEqual(before);
  });
});

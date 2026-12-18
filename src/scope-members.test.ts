import { test, expect } from "vitest";
import { resolve } from "node:path";
import { createClassicProject } from "./backend/classic.js";

// Members with non-identifier names (string-literal, numeric, private, computed).
// backend/native.test.ts runs the same fixture through TypeScript 7 for parity.
const fixtureDir = resolve(import.meta.dirname!, "../fixtures/scoped-members");

const scopes = (() => {
  const { project } = createClassicProject(fixtureDir);
  try {
    return project.getDiagnostics().map((d) => d.scope);
  } finally {
    project.dispose();
  }
})();

test("string-literal method name drops quotes", () => {
  expect(scopes).toContain("StringLiteralMethod.weird-key");
});

test("numeric method name is its text", () => {
  expect(scopes).toContain("NumericMethod.123");
});

test("private method name keeps the # prefix", () => {
  expect(scopes).toContain("PrivateMethod.#secret");
});

test("string-literal getter keeps get: prefix without quotes", () => {
  expect(scopes).toContain("StringLiteralGetter.get:the-name");
});

test("object-literal property with string-literal name drops quotes", () => {
  expect(scopes).toContain("objStringProp.handler-key");
});

test("computed method name does not leak its key expression into scope", () => {
  // The member is anonymous; the error anchors to the enclosing class only.
  expect(scopes).toContain("ComputedMethod");
  expect(scopes.some((s) => s.includes("computedKey") || s.includes("dynamic"))).toBe(false);
});

test("computed getter name does not emit a dangling get: segment", () => {
  expect(scopes).toContain("ComputedGetter");
  expect(scopes.some((s) => s.startsWith("ComputedGetter.get:"))).toBe(false);
});

test("no scope segment contains raw quotes or brackets", () => {
  for (const s of scopes) {
    expect(s).not.toMatch(/["'[\]]/);
  }
});

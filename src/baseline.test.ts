import { describe, expect, test } from "vitest";
import { toPosixPath, validateSuppressionEntries } from "./baseline.js";

describe("toPosixPath", () => {
  test("converts Windows separators to forward slashes", () => {
    expect(toPosixPath("src\\commands\\check.ts")).toBe("src/commands/check.ts");
  });

  test("leaves POSIX paths unchanged", () => {
    expect(toPosixPath("src/commands/check.ts")).toBe("src/commands/check.ts");
  });
});

test("validateSuppressionEntries normalizes paths written on Windows", () => {
  const entries = [{ file: "src\\a.ts", code: 2322, scope: "f" }];
  expect(validateSuppressionEntries(entries, "x")).toEqual([
    { file: "src/a.ts", code: 2322, scope: "f" },
  ]);
});

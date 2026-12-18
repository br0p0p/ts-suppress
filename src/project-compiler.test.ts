import { afterEach, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { collectDiagnostics } from "./diagnostics.js";
import { loadProject } from "./project.js";

const scopedFixture = resolve(import.meta.dirname!, "../fixtures/scoped");

async function suppressionsWith(compiler?: string) {
  const { project, projectRoot } = await loadProject(scopedFixture, compiler);
  try {
    return collectDiagnostics(project, projectRoot).map((r) => r.suppression);
  } finally {
    project.dispose();
  }
}

// The repo's own `typescript` is TypeScript 6 and `@typescript/native` is 7.1+,
// the same side-by-side setup --compiler exists for.
test("--compiler @typescript/native checks with TypeScript 7 and keys errors like the default", async () => {
  const native = await suppressionsWith("@typescript/native");
  expect(native.length).toBeGreaterThan(0);
  expect(native).toEqual(await suppressionsWith());
});

test("--compiler names a missing package and how to install it", async () => {
  await expect(loadProject(scopedFixture, "no-such-ts")).rejects.toThrow(
    /no-such-ts[\s\S]*npm:typescript@\^7/,
  );
});

let tempDir: string | undefined;
afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true });
  tempDir = undefined;
});

test("--compiler refuses a TypeScript 6 package, which only loads as `typescript`", async () => {
  tempDir = await mkdtemp(resolve(tmpdir(), "ts-suppress-compiler-"));
  const pkg = resolve(tempDir, "node_modules/ts6");
  await mkdir(pkg, { recursive: true });
  await writeFile(resolve(pkg, "package.json"), '{"name":"ts6","main":"index.js"}');
  await writeFile(resolve(pkg, "index.js"), 'module.exports = { version: "6.0.3" };');
  await writeFile(resolve(tempDir, "tsconfig.json"), "{}");
  await expect(loadProject(tempDir, "ts6")).rejects.toThrow(/6\.0\.3[\s\S]*"typescript"/);
});

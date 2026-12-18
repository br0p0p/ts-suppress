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
    /no-such-ts.*Cannot find module[\s\S]*npm:typescript@\^7/,
  );
});

let tempDir: string | undefined;
afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true });
  tempDir = undefined;
});

/** A project whose node_modules/fake-ts reports `version`. */
async function projectWithFakeCompiler(version: string): Promise<string> {
  tempDir = await mkdtemp(resolve(tmpdir(), "ts-suppress-compiler-"));
  const pkg = resolve(tempDir, "node_modules/fake-ts");
  await mkdir(pkg, { recursive: true });
  await writeFile(resolve(pkg, "package.json"), '{"name":"fake-ts","main":"index.js"}');
  await writeFile(resolve(pkg, "index.js"), `module.exports = { version: "${version}" };`);
  await writeFile(resolve(tempDir, "tsconfig.json"), "{}");
  return tempDir;
}

test("--compiler refuses a TypeScript 6 package, which only loads as `typescript`", async () => {
  const dir = await projectWithFakeCompiler("6.0.3");
  await expect(loadProject(dir, "fake-ts")).rejects.toThrow(/6\.0\.3[\s\S]*"typescript"/);
});

test("--compiler on TypeScript 7.0 says to upgrade that package, not to alias", async () => {
  const dir = await projectWithFakeCompiler("7.0.2");
  const error = loadProject(dir, "fake-ts");
  await expect(error).rejects.toThrow(/fake-ts is TypeScript 7\.0\.2[\s\S]*npm:typescript@\^7\.1/);
  await expect(error).rejects.not.toThrow(/typescript6/);
});

test("--compiler keeps the resolver's reason when a package lacks the TS 7 API", async () => {
  // Reports 7.1 but has no ./sync, like a package that isn't TypeScript 7 at all.
  const dir = await projectWithFakeCompiler("7.1.2");
  await expect(loadProject(dir, "fake-ts")).rejects.toThrow(/fake-ts\/sync.*Cannot find module/);
});

import { describe, expect, test } from "vitest";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { init } from "./plugin.js";
import { SUPPRESSIONS_FILENAME, SUPPRESSIONS_SCHEMA_VERSION } from "./baseline.js";
import type { Suppression } from "./types.js";

const ROOT = "/proj";

const fixturesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const baseline = (suppressions: Suppression[], version = SUPPRESSIONS_SCHEMA_VERSION) =>
  JSON.stringify({ version, suppressions });

/** Wrap a real LanguageService in the plugin, with tsserver's surroundings faked. */
function createPlugin(options: {
  languageService: ts.LanguageService;
  projectName: string;
  readBaseline: () => string | undefined;
  getMtime?: () => number;
  config?: object;
  projectKind?: ts.server.ProjectKind;
}) {
  const logs: string[] = [];
  const info = {
    languageService: options.languageService,
    config: { name: "ts-suppress", ...options.config },
    project: {
      projectKind: options.projectKind ?? ts.server.ProjectKind.Configured,
      getProjectName: () => options.projectName,
      projectService: { logger: { info: (message: string) => logs.push(message) } },
    },
    serverHost: {
      readFile: (path: string) =>
        path === resolve(dirname(options.projectName), SUPPRESSIONS_FILENAME)
          ? options.readBaseline()
          : undefined,
      getModifiedTime: () => (options.getMtime ? new Date(options.getMtime()) : undefined),
    },
  } as unknown as ts.server.PluginCreateInfo;
  return { plugin: init({ typescript: ts }).create(info), logs };
}

/** In-memory project rooted at /proj, with the baseline text settable per test. */
function inMemory(files: Record<string, string>, config?: object) {
  const fileMap = new Map(Object.entries(files).map(([name, text]) => [`${ROOT}/${name}`, text]));
  const options: ts.CompilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    lib: ["lib.esnext.d.ts"],
    moduleDetection: ts.ModuleDetectionKind.Force,
    types: [],
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [...fileMap.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) => {
      const text = fileMap.get(f) ?? ts.sys.readFile(f);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => ROOT,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (f) => fileMap.has(f) || ts.sys.fileExists(f),
    readFile: (f) => fileMap.get(f) ?? ts.sys.readFile(f),
  };
  const languageService = ts.createLanguageService(host);
  const state = { text: undefined as string | undefined, mtime: 1 };
  const { plugin, logs } = createPlugin({
    languageService,
    projectName: `${ROOT}/tsconfig.json`,
    readBaseline: () => state.text,
    getMtime: () => state.mtime,
    config,
  });
  return {
    plugin,
    languageService,
    logs,
    setBaseline: (text: string | undefined) => {
      state.text = text;
      state.mtime++;
    },
  };
}

const summarize = (diags: readonly ts.Diagnostic[]) =>
  diags.map((d) => ({
    code: d.code,
    category: ts.DiagnosticCategory[d.category],
    message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  }));

const TWO_ERRORS = {
  "a.ts": `function f() {
  const x: number = "one";
  const y: number = "two";
}
const z: number = "three";`,
};

describe("plugin", () => {
  test("softens a baselined error to a warning and marks it", () => {
    const { plugin, setBaseline } = inMemory({ "a.ts": 'const x: number = "s";' });
    setBaseline(baseline([{ file: "a.ts", code: 2322, scope: "" }]));
    expect(summarize(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`))).toEqual([
      {
        code: 2322,
        category: "Warning",
        message: `Type 'string' is not assignable to type 'number'. (suppressed in ${SUPPRESSIONS_FILENAME})`,
      },
    ]);
  });

  test("softens every error under a key at or below its recorded count", () => {
    const { plugin, setBaseline } = inMemory(TWO_ERRORS);
    setBaseline(
      baseline([
        { file: "a.ts", code: 2322, scope: "f" },
        { file: "a.ts", code: 2322, scope: "f" },
      ]),
    );
    expect(summarize(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).map((d) => d.category)).toEqual(
      ["Warning", "Warning", "Error"],
    );
  });

  test("leaves every error under a key as an error once it exceeds the recorded count", () => {
    const { plugin, setBaseline } = inMemory(TWO_ERRORS);
    setBaseline(
      baseline([
        { file: "a.ts", code: 2322, scope: "f" },
        { file: "a.ts", code: 2322, scope: "" },
      ]),
    );
    expect(summarize(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).map((d) => d.category)).toEqual(
      ["Error", "Error", "Warning"],
    );
  });

  test('"off" drops baselined errors and "suggestion" turns them into hints', () => {
    const files = { "a.ts": 'const x: number = "s";\nconst y: string = 1;' };
    const entries = baseline([{ file: "a.ts", code: 2322, scope: "" }]);
    // Two TS2322s at module scope against one entry: over the count, so both stay.
    const over = inMemory(files, { severity: "off" });
    over.setBaseline(entries);
    expect(over.plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).toHaveLength(2);

    const twice = baseline([
      { file: "a.ts", code: 2322, scope: "" },
      { file: "a.ts", code: 2322, scope: "" },
    ]);
    const off = inMemory(files, { severity: "off" });
    off.setBaseline(twice);
    expect(off.plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).toEqual([]);

    const suggestion = inMemory(files, { severity: "suggestion" });
    suggestion.setBaseline(twice);
    expect(
      summarize(suggestion.plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).map((d) => d.category),
    ).toEqual(["Suggestion", "Suggestion"]);
  });

  test("an unknown severity falls back to warning", () => {
    const { plugin, setBaseline, logs } = inMemory(
      { "a.ts": 'const x: number = "s";' },
      { severity: "loud" },
    );
    setBaseline(baseline([{ file: "a.ts", code: 2322, scope: "" }]));
    expect(summarize(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`))[0]?.category).toBe("Warning");
    expect(logs).toContain('ts-suppress: unknown severity "loud", using "warning"');
  });

  test("softens syntactic diagnostics too", () => {
    const { plugin, setBaseline } = inMemory({ "a.ts": "const x = ;" });
    setBaseline(baseline([{ file: "a.ts", code: 1109, scope: "" }]));
    expect(
      summarize(plugin.getSyntacticDiagnostics(`${ROOT}/a.ts`)).map((d) => d.category),
    ).toEqual(["Warning"]);
  });

  test("softens region diagnostics", () => {
    // A range covering the whole file gets no region pass, so check only the first line.
    const text = 'const x: number = "s";';
    const { plugin, setBaseline } = inMemory({ "a.ts": `${text}\nconst y = 1;\nconst z = 2;` });
    setBaseline(baseline([{ file: "a.ts", code: 2322, scope: "" }]));
    const region = (
      plugin as unknown as {
        getRegionSemanticDiagnostics(
          fileName: string,
          ranges: ts.TextRange[],
        ): { diagnostics: ts.Diagnostic[] } | undefined;
      }
    ).getRegionSemanticDiagnostics(`${ROOT}/a.ts`, [{ pos: 0, end: text.length }]);
    expect(summarize(region?.diagnostics ?? []).map((d) => d.category)).toEqual(["Warning"]);
  });

  test.each([
    ["no baseline file", undefined],
    ["invalid JSON", "{"],
    [
      "an invalid entry",
      JSON.stringify({ version: SUPPRESSIONS_SCHEMA_VERSION, suppressions: [{ file: "a.ts" }] }),
    ],
    [
      "another schema version",
      baseline([{ file: "a.ts", code: 2322, scope: "" }], SUPPRESSIONS_SCHEMA_VERSION + 1),
    ],
  ])("passes diagnostics through unchanged with %s", (_, text) => {
    const { plugin, languageService, setBaseline } = inMemory({ "a.ts": 'const x: number = "s";' });
    setBaseline(text);
    expect(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`)).toEqual(
      languageService.getSemanticDiagnostics(`${ROOT}/a.ts`),
    );
  });

  test("picks up baseline changes without a restart", () => {
    const { plugin, setBaseline } = inMemory({ "a.ts": 'const x: number = "s";' });
    const category = () => summarize(plugin.getSemanticDiagnostics(`${ROOT}/a.ts`))[0]?.category;
    setBaseline(baseline([]));
    expect(category()).toBe("Error");
    setBaseline(baseline([{ file: "a.ts", code: 2322, scope: "" }]));
    expect(category()).toBe("Warning");
    setBaseline(baseline([]));
    expect(category()).toBe("Error");
  });

  test("leaves inferred projects alone", () => {
    const languageService = inMemory({}).languageService;
    const { plugin } = createPlugin({
      languageService,
      projectName: "/dev/null/inferredProject1*",
      readBaseline: () => baseline([]),
      projectKind: ts.server.ProjectKind.Inferred,
    });
    expect(plugin).toBe(languageService);
  });

  test("delegates everything else to the wrapped service", () => {
    const { plugin, languageService } = inMemory({ "a.ts": "const x = 1;" });
    expect(plugin.getProgram()).toBe(languageService.getProgram());
  });

  // Plugins chained after this one copy `Object.keys(info.languageService)`.
  test("exposes every wrapped method as an own property", () => {
    const { plugin, languageService } = inMemory({ "a.ts": "const x = 1;" });
    expect(Object.keys(plugin)).toEqual(expect.arrayContaining(Object.keys(languageService)));
  });
});

// The golden baselines are what `suppress` writes for each fixture, so the plugin
// must soften every diagnostic in them. Any key the plugin computes differently
// from the CLI would surface here as a leftover error.
describe.each(["basic", "scoped", "nested", "scoped-members", "eof-unterminated"])(
  "plugin parity on the %s fixture",
  (name) => {
    const fixtureDir = resolve(fixturesRoot, name);
    const configPath = resolve(fixtureDir, "tsconfig.json");
    const parsed = ts.parseJsonConfigFileContent(
      ts.readConfigFile(configPath, (f) => ts.sys.readFile(f)).config,
      ts.sys,
      fixtureDir,
    );
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: () => "1",
      getScriptSnapshot: (f) => {
        const text = ts.sys.readFile(f);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => fixtureDir,
      getCompilationSettings: () => parsed.options,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: (f) => ts.sys.fileExists(f),
      readFile: (f) => ts.sys.readFile(f),
    };
    const golden = readFileSync(resolve(fixtureDir, ".ts-suppressions.golden.json"), "utf-8");
    const goldenCount = (JSON.parse(golden) as { suppressions: unknown[] }).suppressions.length;

    const diagnosticsWith = (severity: string) => {
      const { plugin } = createPlugin({
        languageService: ts.createLanguageService(host),
        projectName: configPath,
        readBaseline: () => golden,
        config: { severity },
      });
      return parsed.fileNames.flatMap((f) => [
        ...plugin.getSyntacticDiagnostics(f),
        ...plugin.getSemanticDiagnostics(f),
      ]);
    };

    test("softens every diagnostic the CLI recorded", () => {
      const diagnostics = diagnosticsWith("warning");
      expect(goldenCount).toBeGreaterThan(0);
      expect(diagnostics).toHaveLength(goldenCount);
      expect(diagnostics.filter((d) => d.category !== ts.DiagnosticCategory.Warning)).toEqual([]);
    });

    test('drops every diagnostic with "off"', () => {
      expect(diagnosticsWith("off")).toEqual([]);
    });
  },
);

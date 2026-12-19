import type ts from "typescript";
import { dirname, join, relative } from "node:path";
import { findNodeAtPosition } from "./ast.js";
import { buildScopePath } from "./scope.js";
import {
  SUPPRESSIONS_FILENAME,
  SUPPRESSIONS_SCHEMA_VERSION,
  countByKey,
  parseSuppressionFile,
  suppressionKey,
  toPosixPath,
  validateSuppressionEntries,
} from "./baseline.js";
import type { Suppression } from "./types.js";

/** How the plugin shows a baselined error: as a warning, as a hint, or not at all. */
type Severity = "warning" | "suggestion" | "off";

const MARKER = ` (suppressed in ${SUPPRESSIONS_FILENAME})`;

/**
 * tsserver language service plugin that softens errors recorded in the baseline.
 *
 * tsserver hands the plugin its own `typescript` module. That module serves as the
 * ScopeAst adapter, so scopes come out exactly as the CLI computes them, and the
 * plugin needs no `typescript` dependency of its own. `tsc` ignores
 * `compilerOptions.plugins`, so `check` stays the gate.
 */
export function init({ typescript }: { typescript: typeof ts }): ts.server.PluginModule {
  return { create: (info) => create(typescript, info) };
}

function create(typescript: typeof ts, info: ts.server.PluginCreateInfo): ts.LanguageService {
  const ls = info.languageService;
  const log = (message: string) =>
    info.project.projectService.logger.info(`ts-suppress: ${message}`);

  // Only a configured project has a tsconfig directory, which is where the CLI
  // keeps the baseline. Loose files open in inferred projects are left alone.
  if (info.project.projectKind !== typescript.server.ProjectKind.Configured) return ls;

  const severity = readSeverity(info.config, log);
  const projectRoot = dirname(info.project.getProjectName());
  const baseline = createBaselineReader(
    info.serverHost,
    join(projectRoot, SUPPRESSIONS_FILENAME),
    log,
  );
  const category =
    severity === "suggestion"
      ? typescript.DiagnosticCategory.Suggestion
      : typescript.DiagnosticCategory.Warning;
  log(`enabled for ${projectRoot} (severity: ${severity})`);

  /**
   * Soften `own` diagnostics of one file whose key the baseline covers. A key is
   * covered only while its live count is at or below the recorded count. Entries
   * carry no position, so once a key goes over there's no telling which error is
   * the new one, and all of them stay errors rather than hide a regression.
   * `rest` returns the file's other diagnostics: the CLI counts syntactic and
   * semantic diagnostics together, so the live count has to include both.
   */
  function soften<D extends ts.Diagnostic>(
    fileName: string,
    own: D[],
    rest: () => readonly ts.Diagnostic[],
  ): D[] {
    if (own.length === 0) return own;
    const file = toPosixPath(relative(projectRoot, fileName));
    const entries = baseline.read()?.get(file);
    const sourceFile = ls.getProgram()?.getSourceFile(fileName);
    if (!entries || !sourceFile) return own;

    const toSuppression = (d: ts.Diagnostic): Suppression => {
      let scope = "";
      if (d.start != null) {
        const node = findNodeAtPosition(typescript, sourceFile, d.start);
        if (node) scope = buildScopePath(typescript, node);
      }
      return { file, code: d.code, scope };
    };

    const recorded = countByKey(entries);
    const ownSuppressions = own.map(toSuppression);
    // Skip the other half (possibly a full type check) when nothing here is baselined.
    if (!ownSuppressions.some((s) => recorded.has(suppressionKey(s)))) return own;
    const live = countByKey([...ownSuppressions, ...rest().map(toSuppression)]);

    const result: D[] = [];
    own.forEach((d, i) => {
      const k = suppressionKey(ownSuppressions[i]!);
      const covered = (live.get(k) ?? 0) <= (recorded.get(k) ?? 0);
      if (!covered) result.push(d);
      else if (severity !== "off")
        result.push({ ...d, category, messageText: mark(d.messageText) });
    });
    return result;
  }

  /** Never throw into tsserver: on any failure, show the diagnostics unchanged. */
  function guarded<D extends ts.Diagnostic>(
    fileName: string,
    own: D[],
    rest: () => readonly ts.Diagnostic[],
  ): D[] {
    try {
      return soften(fileName, own, rest);
    } catch (err) {
      log(`failed on ${fileName}: ${(err as Error).stack ?? String(err)}`);
      return own;
    }
  }

  // Delegate everything else to the wrapped service. Copy its methods as own
  // properties: plugins chained after this one build their proxies from
  // Object.keys(info.languageService), which skips the prototype chain.
  const proxy: ts.LanguageService = { ...ls };
  proxy.getSyntacticDiagnostics = (fileName) =>
    guarded(fileName, ls.getSyntacticDiagnostics(fileName), () =>
      ls.getSemanticDiagnostics(fileName),
    );
  proxy.getSemanticDiagnostics = (fileName) =>
    guarded(fileName, ls.getSemanticDiagnostics(fileName), () =>
      ls.getSyntacticDiagnostics(fileName),
    );
  // For large files tsserver first checks just the visible ranges, through a method
  // missing from the public typings. Counting only that subset can undercount a
  // key, but the full semantic pass follows right after and replaces these
  // results, so the editor settles on the exact answer.
  const region = ls as RegionDiagnostics;
  if (region.getRegionSemanticDiagnostics) {
    const original = region.getRegionSemanticDiagnostics.bind(ls);
    (proxy as RegionDiagnostics).getRegionSemanticDiagnostics = (fileName, ranges) => {
      const result = original(fileName, ranges);
      if (!result) return result;
      return {
        ...result,
        diagnostics: guarded(fileName, result.diagnostics, () =>
          ls.getSyntacticDiagnostics(fileName),
        ),
      };
    };
  }
  return proxy;
}

/** `LanguageService.getRegionSemanticDiagnostics`, internal since TypeScript 5.6. */
interface RegionDiagnostics {
  getRegionSemanticDiagnostics?(
    fileName: string,
    ranges: ts.TextRange[],
  ): { diagnostics: ts.Diagnostic[]; spans: ts.TextSpan[] } | undefined;
}

function mark(text: string | ts.DiagnosticMessageChain): string | ts.DiagnosticMessageChain {
  return typeof text === "string"
    ? text + MARKER
    : { ...text, messageText: text.messageText + MARKER };
}

function isSeverity(value: unknown): value is Severity {
  return value === "warning" || value === "suggestion" || value === "off";
}

function readSeverity(config: unknown, log: (message: string) => void): Severity {
  const value = (config as { severity?: unknown } | undefined)?.severity;
  if (value === undefined) return "warning";
  if (isSeverity(value)) return value;
  log(`unknown severity ${JSON.stringify(value)}, using "warning"`);
  return "warning";
}

/**
 * Read the baseline grouped by file, re-parsing only when its mtime changes so
 * `prune`/`update` take effect without restarting tsserver. Returns undefined
 * when there's no usable baseline, which leaves every diagnostic as is.
 */
function createBaselineReader(
  host: ts.server.ServerHost,
  path: string,
  log: (message: string) => void,
): { read(): Map<string, Suppression[]> | undefined } {
  let cache: { mtime: number; byFile: Map<string, Suppression[]> | undefined } | undefined;

  function load(): Map<string, Suppression[]> | undefined {
    const raw = host.readFile(path);
    if (raw === undefined) return undefined;
    try {
      const { version, entries } = parseSuppressionFile(raw, path);
      // A different schema may key scopes differently; matching against it could
      // soften the wrong errors. Legacy files without a version match the CLI.
      if (version !== undefined && version !== SUPPRESSIONS_SCHEMA_VERSION) {
        log(`${path} has schema version ${version}, expected ${SUPPRESSIONS_SCHEMA_VERSION}`);
        return undefined;
      }
      const byFile = new Map<string, Suppression[]>();
      for (const s of validateSuppressionEntries(entries, path)) {
        const list = byFile.get(s.file);
        if (list) list.push(s);
        else byFile.set(s.file, [s]);
      }
      log(`read ${path} (${entries.length})`);
      return byFile;
    } catch (err) {
      log((err as Error).message);
      return undefined;
    }
  }

  return {
    read() {
      const mtime = host.getModifiedTime?.(path)?.getTime();
      if (cache && mtime !== undefined && cache.mtime === mtime) return cache.byFile;
      const byFile = load();
      cache = mtime === undefined ? undefined : { mtime, byFile };
      return byFile;
    },
  };
}

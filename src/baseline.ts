import type { Suppression, SuppressionFile } from "./types.js";

// Baseline logic shared by the CLI and the tsserver plugin. The plugin is built
// as CommonJS and runs inside tsserver, so this module must stay free of runtime
// imports (no logger, no consola, no node:fs).

export const SUPPRESSIONS_FILENAME = ".ts-suppressions.json";

/**
 * Current on-disk schema version. Bump when a scope or identity change would
 * invalidate suppressions written by an older release; readSuppressions then
 * warns so the drift is visible rather than silent.
 */
export const SUPPRESSIONS_SCHEMA_VERSION = 1;

/**
 * Baseline paths always use `/`. node:path.relative returns `\` on Windows, but
 * the file is shared across platforms and matched by exact string. TypeScript
 * itself treats `\` as a separator, so no real source path keeps one.
 */
export function toPosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

/** Identity key: file + code + scope. Occurrences are counted, not deduped. */
export function suppressionKey(s: Suppression): string {
  return `${s.file}\0${s.code}\0${s.scope}`;
}

/** Number of occurrences of each identity key. */
export function countByKey(list: Iterable<Suppression>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of list) {
    const k = suppressionKey(s);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/**
 * Parse the top level of a suppression file: valid JSON holding a `suppressions`
 * array. Entries are left unchecked so a caller can inspect `version` first —
 * see validateSuppressionEntries.
 */
export function parseSuppressionFile(
  raw: string,
  filePath: string,
): { version: number | undefined; entries: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // A truncated/partial write or a hand-edit mistake. Fail loud — an empty or
    // malformed file is far more likely corruption than an intentional "no
    // suppressions" state (a missing file already covers the latter).
    throw new Error(
      `Invalid ${SUPPRESSIONS_FILENAME} (not valid JSON) at ${filePath}: ${(err as Error).message}`,
    );
  }

  if (
    parsed == null ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { suppressions?: unknown }).suppressions)
  ) {
    throw new Error(
      `Invalid ${SUPPRESSIONS_FILENAME} at ${filePath}: expected an object with a 'suppressions' array`,
    );
  }

  // version is absent in legacy files, so relax it to optional for the read.
  const data = parsed as Partial<SuppressionFile> & { suppressions: unknown[] };
  return { version: data.version, entries: data.suppressions };
}

/**
 * Check every entry's shape. An unchecked entry either crashes later without the
 * filename, or (a string `code`, a missing `scope`) silently matches no
 * diagnostic and stays stale forever.
 */
export function validateSuppressionEntries(entries: unknown[], filePath: string): Suppression[] {
  entries.forEach((entry, i) => {
    const s = entry as Partial<Suppression> | null;
    if (
      s == null ||
      typeof s !== "object" ||
      typeof s.file !== "string" ||
      typeof s.code !== "number" ||
      typeof s.scope !== "string"
    ) {
      throw new Error(
        `Invalid ${SUPPRESSIONS_FILENAME} at ${filePath}: suppressions[${i}] must have a string 'file', a number 'code', and a string 'scope'`,
      );
    }
  });
  // Files written on Windows before paths were normalized still match.
  return (entries as Suppression[]).map((s) => ({ ...s, file: toPosixPath(s.file) }));
}

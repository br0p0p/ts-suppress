# ts-suppress

Turn on stricter TypeScript options today and fix the resulting errors at your own pace, without adding a single `@ts-ignore` comment.

`ts-suppress` records your project's existing TypeScript errors in one `.ts-suppressions.json` file. CI then fails on any error that isn't in that file, and on any entry whose error you've fixed. New code is held to the stricter rules from day one, and the list of known errors can only get shorter.

## Why ts-suppress

Turning on `"strict": true` (or `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, …) in an existing codebase usually produces hundreds or thousands of errors. The usual workarounds each have a cost:

- **Fix everything first.** The option stays off for weeks while new code keeps adding to the backlog.
- **Sprinkle `@ts-ignore` / `@ts-expect-error`.** One huge PR that touches every file, merge conflicts on every open branch, noisy `git blame`, and comments that outlive the problem. `@ts-ignore` silences _every_ error on the next line, including ones introduced later. Both comments also hide the error from your editor, so nobody sees the debt where they work.
- **A separate "strict" tsconfig for opted-in files.** Two configs to keep in sync, and the strict checks only cover files someone remembered to add.

ts-suppress takes a different route:

- **Strict for new code immediately.** Once the option is on, a new error anywhere fails `check`, including in files that already have baselined errors.
- **No changes to your source.** The baseline lives in one file. There are no comments to review or merge, and no blame churn.
- **Errors stay visible.** By default your editor and `tsc` still show every baselined error, so the remaining work is visible where people write code. Only the CI gate treats them as known. If you'd rather see them as warnings, or not at all, turn on the [editor plugin](#editor-integration).
- **A ratchet that only tightens.** When you fix an error, `check` fails until the matching entry is removed, so progress gets committed and can't quietly slip back. The entry count is a progress metric you can track (`jq '.suppressions | length' .ts-suppressions.json`).
- **Stable across unrelated edits.** Entries are keyed by file, error code, and enclosing named scope (e.g. `UserService.validate`). Line numbers and message text aren't part of the key, so adding lines, reformatting, or changing a type that shows up in an error message doesn't invalidate the baseline.
- **Merge-friendly.** The file is sorted with one entry per line, so concurrent branches rarely conflict and conflicts are easy to resolve.
- **Uses your real config.** Diagnostics come from the TypeScript compiler API run against your own `tsconfig.json`. ts-suppress doesn't patch `tsc` or parse its output.

## Install

```bash
npm install -D ts-suppress
```

```bash
pnpm add -D ts-suppress
```

```bash
yarn add -D ts-suppress
```

```bash
bun add -d ts-suppress
```

> **Note:** TypeScript 5.9, 6, or 7.1+ is a peer dependency. See [Using with TypeScript 7](#using-with-typescript-7).

## Quick start

```bash
# 1. Turn on the stricter option in tsconfig.json, e.g. "strict": true

# 2. Record every current error as the baseline
npx ts-suppress suppress

# 3. Commit the baseline
git add .ts-suppressions.json && git commit -m "chore: baseline strict-mode errors"

# 4. In CI, run this instead of `tsc --noEmit`
npx ts-suppress check
```

> **Important:** once the stricter option is on, plain `tsc --noEmit` will fail on the baselined errors. Replace your type-check step with `ts-suppress check`. Any other step that runs `tsc` will fail too: without `noEmitOnError`, `tsc` still writes output, but it exits with code 2 when there are errors. Let build steps tolerate that exit code, or emit with a tool that doesn't type-check (esbuild, swc, tsup, …).

## Day-to-day workflow

| Situation                                                                         | Run                    |
| --------------------------------------------------------------------------------- | ---------------------- |
| You fixed some errors and `check` reports **stale suppressions**                  | `ts-suppress prune`    |
| You deliberately accept new errors (another strict flag, a TypeScript upgrade, …) | `ts-suppress update`   |
| You want to throw the baseline away and re-record it from scratch                 | `ts-suppress suppress` |
| CI / pre-push                                                                     | `ts-suppress check`    |

Prefer `prune` after fixing errors. It only removes entries, so any new error you introduced along the way keeps failing `check`. `update` also removes fixed entries, but it adds every new error to the baseline as well, which can hide a regression in the same diff. If `update` adds entries, look over the change to `.ts-suppressions.json` in review.

## Commands

| Command                 | What it does                                                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`                  | Writes an empty `.ts-suppressions.json` to the **current directory**, **overwriting** any existing baseline. If a `.prettierignore` or `.oxfmtignore` exists, asks whether to add the file to it (`--ignore` adds without asking). |
| `suppress`              | Records every current error. **Overwrites** any existing file. Doesn't need `init` first.                                                                                                                                          |
| `check`                 | Compares current errors against the file. Prints unsuppressed errors in `tsc` format and lists stale entries, all on stderr. Exits `1` if either list is non-empty.                                                                |
| `prune`                 | Removes stale entries. Never adds new ones.                                                                                                                                                                                        |
| `update` (alias: `fix`) | Adds new errors and removes stale entries in one pass.                                                                                                                                                                             |

`suppress`, `check`, `update`, and `prune` exit `1` with a short message on a missing or invalid `tsconfig.json` or a solution-style root ([see below](#monorepos-and-project-references)). `check`, `update`, and `prune` also exit `1` on a corrupt suppression file. `suppress` never reads the existing file, so it can rebuild a corrupt one.

Every command accepts `--log-level <level>` (`silent`, `error`, `warn`, `log`, `info` (default), `debug`, `trace`, `verbose`). Use `--log-level debug` to print each error's file, scope, and full message when a suppression doesn't match the error you expected. `update` and `prune` also list each added or removed entry at that level.

`suppress`, `check`, `update` and `prune` also accept `--compiler <package>` to load TypeScript from a package other than `typescript`. See [Keeping `typescript` on TypeScript 6](#keeping-typescript-on-typescript-6).

### Keep the formatter away from the file

Prettier and oxfmt expand the one-entry-per-line layout, which makes diffs and merges noisier. Add `.ts-suppressions.json` to your formatter's ignore file (`.prettierignore`, `.oxfmtignore`, …) by hand. On a fresh project you can instead run `ts-suppress init --ignore` **before** `suppress`, which does this for you. Don't run `init` once a baseline exists: it replaces the baseline with an empty file.

## How it works

Each entry identifies one error by three fields:

```json
{ "file": "src/api.ts", "code": 2322, "scope": "UserService.validate" }
```

- **file**: path relative to the directory containing `tsconfig.json`
- **code**: the TypeScript error code (`2322` is TS2322)
- **scope**: the dot-path of named declarations enclosing the error, or `""` at module level

### What counts as a scope

| Declaration                                                                                                       | Scope segment                                     |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `function processData()`                                                                                          | `processData`                                     |
| `class UserService`, `interface User`, `type Id = …`, `enum Role`, `namespace Api`                                | the declared name                                 |
| Method / constructor / getter / setter                                                                            | `validate`, `constructor`, `get:name`, `set:name` |
| `const handler = () => …`, `= function …`, `= class …`, `= { … }`                                                 | `handler`                                         |
| A call wrapping one of those, e.g. `const onClick = useCallback(() => …)` or `const Button = memo(forwardRef(…))` | `onClick`, `Button`                               |
| Object or class property holding one of those (`{ handler: () => … }`)                                            | `handler`                                         |

Blocks (`if`, `for`, …), anonymous functions, and variables holding plain values (`const n = 5`) don't add a segment. An error inside them belongs to the nearest enclosing named scope.

Member names written as string or numeric literals use their text without quotes (`"weird-key"() {}` gives `weird-key`), and `#private` names keep the `#`. Computed names (`[key]() {}`) don't add a segment, because their source changes with unrelated edits to the key.

### Matching

`check` counts entries per `file + code + scope`. If a scope has three TS2322 errors, the file holds three identical entries. Fix one and `check` reports one stale entry. Add a fourth and `check` reports one unsuppressed error.

### Tradeoffs

Keying on scope rather than line or message is what makes the baseline stable, and it has a cost. Within one scope, errors of the same code are interchangeable. If you fix one TS2322 in `UserService.validate` and introduce a different TS2322 in the same method, the count stays the same and `check` passes. Module-level code shares the `""` scope, so this applies to every module-level error of one code in one file. Large functions and module-level code are where this matters most, so they're good candidates to fix first.

Renaming or moving a declaration changes the scope of the errors inside it. `check` then reports them as unsuppressed, plus the old entries as stale. If the errors are the same, run `update` to re-key them.

### Schema version

The file carries a `"version"` field. When a release changes how scopes are computed, the new CLI warns when it reads an older file. Run `ts-suppress update` to re-key it; it rewrites the file at the current version even if no entry changed. Until then, the [editor plugin](#editor-integration) leaves every error as is.

Version 2 changed the scope of errors inside members with literal or computed names (see [What counts as a scope](#what-counts-as-a-scope)). A version 1 file with such entries makes `check` report them as stale and unsuppressed until you run `update`. If the entry format itself changes and the CLI can't read the file, `ts-suppress suppress` rebuilds it from scratch. Files written before the field existed are still accepted.

## Monorepos and project references

Every command uses the nearest `tsconfig.json` at or above the current directory. Each package keeps its own `.ts-suppressions.json` next to its `tsconfig.json`, so run ts-suppress once per package:

```bash
for pkg in packages/*; do (cd "$pkg" && npx ts-suppress check) || exit 1; done
```

ts-suppress refuses to run against a solution-style root, meaning a `tsconfig.json` whose input files all belong to its `references` (including the `"files": []` form). Such a root either checks nothing or checks the packages' sources under the root's compiler options rather than each package's own. Both give a clean result that means nothing. A package with its own sources that also lists `references` to its dependencies is a normal composite project and works fine.

The config file must be named `tsconfig.json`. There's no option to point at a different file.

## Editor integration

Editors get their errors from tsserver, the TypeScript language service, not from `ts-suppress`. So out of the box a baselined error looks like any other. ts-suppress ships an opt-in tsserver plugin that shows baselined errors as warnings instead, or hides them. Add it to `tsconfig.json`:

```json
{
  "compilerOptions": {
    "plugins": [{ "name": "ts-suppress", "severity": "warning" }]
  }
}
```

| `severity`            | Baselined errors show as                                        |
| --------------------- | --------------------------------------------------------------- |
| `"warning"` (default) | warnings, with `(suppressed in .ts-suppressions.json)` appended |
| `"suggestion"`        | hints (VS Code draws them as faint dots, not squiggles)         |
| `"off"`               | nothing; they disappear from the editor                         |

- **Regressions stay errors.** Entries have no line numbers, so when a `file + code + scope` has more errors than the baseline records, the plugin can't tell which one is new. It then leaves every error under that key as an error.
- **Editors only.** `tsc` ignores `compilerOptions.plugins`, so the CLI, CI, and `check` behave exactly as before. `check` is still the gate.
- **Picks up baseline changes.** The plugin rereads `.ts-suppressions.json` when it changes, so no restart is needed after `prune` or `update`. tsserver doesn't watch that file, though, so an open file only picks up the new baseline the next time it's re-checked, for example after an edit.
- **Fails open.** A missing, corrupt, or newer-version baseline leaves every error as is.

tsserver only loads `compilerOptions.plugins` from the project's own `node_modules` when the editor runs the workspace's TypeScript. In VS Code, run **TypeScript: Select TypeScript Version** and pick **Use Workspace Version**. To prompt everyone on the team to do the same, commit `"typescript.tsdk": "node_modules/typescript/lib"` and `"typescript.enablePromptUseWorkspaceTsdk": true` in `.vscode/settings.json`. In other editors, check that the language server uses the project's `typescript` package rather than a bundled copy.

If `typescript` is the `@typescript/typescript6` alias (see [Keeping `typescript` on TypeScript 6](#keeping-typescript-on-typescript-6)), `node_modules/typescript/lib` has no `tsserver.js`: that package loads TypeScript 6 from its `@typescript/old` dependency. Point `typescript.tsdk` at `node_modules/@typescript/old/lib` instead. With pnpm, first add `public-hoist-pattern[]=@typescript/old` to `.npmrc` and reinstall, so that path exists.

The plugin needs a tsserver from TypeScript 5.9 or 6. TypeScript 7's native language server doesn't load tsserver plugins yet.

## Using with TypeScript 7

On TypeScript 7.1 and later, the CLI uses TypeScript's native API (`typescript/sync` and `typescript/ast/is`) automatically, with no extra setup. Run with `--log-level debug` to see which backend was picked (`classic` or `native`).

### Keeping `typescript` on TypeScript 6

The [editor plugin](#editor-integration) needs TypeScript 6, because TypeScript 7's language server doesn't load tsserver plugins yet. Tools such as typescript-eslint may also still need the TypeScript 6 JS API. You can keep `typescript` on TypeScript 6 for those, install TypeScript 7 next to it, and point ts-suppress at TypeScript 7 with `--compiler`, like ts-loader's `compiler` option:

```json
{
  "devDependencies": {
    "typescript": "npm:@typescript/typescript6@^6",
    "@typescript/native": "npm:typescript@^7.1.2"
  },
  "scripts": {
    "typecheck": "ts-suppress check --compiler @typescript/native"
  }
}
```

`--compiler` works on `suppress`, `check`, `update` and `prune`. It takes any package name that resolves from the project to TypeScript 7.1 or later. Pass it to every command, so the baseline is recorded and checked by the same compiler.

### Moving from the TypeScript 6 alias to 7.1

If you set up the [TypeScript 7.0 alias](#typescript-70), `typescript` still points at TypeScript 6, so ts-suppress keeps using it even after `@typescript/native` moves to 7.1. To switch:

1. Remove the tsconfig options TypeScript 7 dropped (`baseUrl`, `moduleResolution: "node"`, `target: "es5"`, …). Like `tsc`, ts-suppress exits `1` on them under 7.1.
2. Either replace both entries with `"typescript": "^7.1.0"`, or [keep the alias](#keeping-typescript-on-typescript-6), move `@typescript/native` to `^7.1.2` and add `--compiler @typescript/native`.
3. Run `ts-suppress check`. TypeScript 6 and 7 can report slightly different errors. If `check` fails, run `ts-suppress update` and review the change to `.ts-suppressions.json`. Message wording isn't part of the key, so wording changes alone don't cause churn.

### TypeScript 7.0

TypeScript 7.0's API predates the one ts-suppress builds on. Either upgrade to 7.1+ or keep 7.0 for `tsc` and point `typescript` at TypeScript 6:

```json
{
  "devDependencies": {
    "typescript": "npm:@typescript/typescript6@^6",
    "@typescript/native": "npm:typescript@~7.0"
  }
}
```

`tsc` still runs TypeScript 7 (the TypeScript 6 package only ships a `tsc6` bin), while ts-suppress checks with TypeScript 6.

## Comparison with ts-bulk-suppress

ts-suppress is inspired by [ts-bulk-suppress](https://github.com/tiktok/ts-bulk-suppress) by TikTok, and the core idea is the same: record TypeScript errors in a file keyed by file, code, and AST scope instead of commenting them in place.

|                         | ts-suppress                                                 | ts-bulk-suppress                                                 |
| ----------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| **Suppression file**    | `.ts-suppressions.json`                                     | `.ts-bulk-suppressions.json`                                     |
| **Error identity**      | file + code + scope                                         | file + code + scope (`--strict-scope` for deeper scope IDs)      |
| **Pattern suppression** | No, every entry is one error                                | Yes: path regex + codes, or suppress everything                  |
| **Changed files only**  | No                                                          | `--changed` against a target branch                              |
| **CLI interface**       | Subcommands: `init`, `suppress`, `check`, `update`, `prune` | Flags: `--create-default`, `--gen-bulk-suppress`, `--changed`, … |
| **Runtime deps**        | 2 (cac, consola), TypeScript as a peer                      | Includes ts-morph                                                |
| **Last release**        | See [npm](https://www.npmjs.com/package/ts-suppress)        | See [npm](https://www.npmjs.com/package/ts-bulk-suppress)        |

Choose ts-suppress if you want a small, explicit workflow where `check` enforces that the baseline only shrinks. Choose ts-bulk-suppress if you need pattern-based suppression (e.g. "ignore everything under `legacy/`") or a changed-files-only mode.

## Acknowledgements

Inspired by [ts-bulk-suppress](https://github.com/tiktok/ts-bulk-suppress) by TikTok.

## License

MIT

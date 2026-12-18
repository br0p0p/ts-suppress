import type ts from "typescript";
import type { ScopeAst } from "./scope.js";

/** Find the most specific (deepest) AST node at the given position in a source file. */
export function findNodeAtPosition(
  ast: ScopeAst,
  sourceFile: ts.SourceFile,
  position: number,
): ts.Node | undefined {
  const fileEnd = sourceFile.getEnd();
  function visit(node: ts.Node): ts.Node | undefined {
    const end = node.getEnd();
    // Exclusive end mid-file (a boundary belongs to the next node), inclusive at EOF for zero-width errors like "'}' expected".
    const withinEnd = position < end || (position === end && end === fileEnd);
    if (position >= node.getStart(sourceFile) && withinEnd) {
      return ast.forEachChild(node, visit) ?? node;
    }
    return undefined;
  }
  return visit(sourceFile);
}

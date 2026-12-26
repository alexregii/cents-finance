import ts from "typescript";

function onlyTypes(clause) {
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (ts.isImportClause(clause) && clause.name) return false;
  const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause;
  return bindings?.elements?.length > 0 && bindings.elements.every((item) => item.isTypeOnly);
}

export function importedDependencies(filePath, source) {
  const dependencies = new Map();
  function add(literal, runtime) {
    if (!literal || !ts.isStringLiteralLike(literal)) return;
    const specifier = literal.text;
    dependencies.set(specifier, {specifier, runtime: runtime || dependencies.get(specifier)?.runtime === true});
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier, !onlyTypes(node.importClause));
    } else if (ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, !node.isTypeOnly && !onlyTypes(node.exportClause));
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0], true);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, false);
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest));
  return [...dependencies.values()];
}

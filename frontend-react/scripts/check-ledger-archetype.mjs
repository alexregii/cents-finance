#!/usr/bin/env node

import path from "node:path";
import {fileURLToPath} from "node:url";
import ts from "typescript";

function renderedElements(source, name) {
  const component = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  const elements = [];
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) elements.push(node);
    ts.forEachChild(node, visit);
  }
  for (const statement of component?.body?.statements ?? []) {
    if (ts.isReturnStatement(statement)) visit(statement);
  }
  return elements;
}

export function ledgerIssues(productionPath, archetypePath) {
  const program = ts.createProgram([productionPath, archetypePath], {
    jsx: ts.JsxEmit.Preserve, noLib: true, noResolve: true, types: [],
  });
  const checker = program.getTypeChecker();
  const production = program.getSourceFile(productionPath);
  const archetype = program.getSourceFile(archetypePath);
  if (!production || !archetype) throw new Error("Falta el módulo del ledger o su arquetipo.");
  const errors = [];
  const imports = new Set();
  for (const node of production.statements) {
    if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== "../../ui/finance/LedgerArchetype") continue;
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || node.importClause.isTypeOnly) continue;
    for (const item of bindings.elements) {
      if (!item.isTypeOnly && (item.propertyName ?? item.name).text === "LedgerArchetype") {
        imports.add(checker.getSymbolAtLocation(item.name));
      }
    }
  }
  const elements = renderedElements(production, "TransactionsLedgerSection");
  if (!imports.size) errors.push("Producción no importa el LedgerArchetype estable.");
  if (!elements.some(({tagName}) => imports.has(checker.getSymbolAtLocation(tagName)))) {
    errors.push("Producción no monta el LedgerArchetype estable.");
  }
  if (/\bPanel\b/.test(production.text)) errors.push("La composición productiva conserva un Panel.");

  const slots = [];
  for (const element of renderedElements(archetype, "LedgerArchetype")) {
    for (const prop of element.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.text === "data-ledger-slot") slots.push(prop.initializer?.text);
    }
  }
  const expected = ["header", "selection", "filter", "results"];
  if (slots.length !== expected.length || expected.some((slot, index) => slots[index] !== slot)) {
    errors.push(`Orden de slots estable incorrecto. Se esperaba ${expected.join(" → ")} y se encontró ${slots.join(" → ")}.`);
  }
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = ledgerIssues("src/features/transactions/TransactionsLedgerSection.tsx", "src/ui/finance/LedgerArchetype.tsx");
  if (errors.length) {
    console.error("Ledger archetype check failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log("Ledger archetype boundary OK: production uses header → selection → filter → results.");
  }
}

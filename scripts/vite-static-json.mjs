import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import ts from "typescript";

// Inline only literal JSON reads through an explicitly imported createRequire.
// Workers do not provide a filesystem-backed import.meta.url.
export function inlineStaticJsonRequires(root) {
  const base = realpathSync(root);
  return {
    name: "inline-static-json-requires",
    enforce: "pre",
    transform(code, id) {
      const requested = id.split("?")[0];
      if (!isAbsolute(requested) || !existsSync(requested)) return null;
      const filename = realpathSync(requested);
      const inProject = relative(base, filename);
      if (
        isAbsolute(inProject) ||
        inProject.startsWith("..") ||
        inProject.split("/").includes("node_modules")
      )
        return null;
      if (!/\.[cm]?[jt]sx?$/.test(filename) || !code.includes("createRequire")) return null;
      const source = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true);
      const aliases = new Set();
      for (const statement of source.statements) {
        if (
          !ts.isImportDeclaration(statement) ||
          !ts.isStringLiteral(statement.moduleSpecifier) ||
          !["node:module", "module"].includes(statement.moduleSpecifier.text)
        )
          continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const item of bindings.elements) {
            if ((item.propertyName?.text ?? item.name.text) === "createRequire")
              aliases.add(item.name.text);
          }
      }
      const edits = [];
      const factories = new Map();
      const isFactory = (node) =>
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        aliases.has(node.expression.text) &&
        node.arguments.length === 1 &&
        node.arguments[0].getText(source) === "import.meta.url";
      for (const statement of source.statements) {
        if (
          !ts.isVariableStatement(statement) ||
          statement.declarationList.declarations.length !== 1
        )
          continue;
        const declaration = statement.declarationList.declarations[0];
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          isFactory(declaration.initializer)
        )
          factories.set(declaration.name.text, {
            declaration,
            statement,
            references: [],
            unsafe: false,
          });
      }
      function jsonEdit(node) {
        if (
          !ts.isCallExpression(node) ||
          node.arguments.length !== 1 ||
          !ts.isStringLiteral(node.arguments[0])
        )
          return null;
        const arg = node.arguments[0].text;
        if (!/^\.\.?\//.test(arg) || !arg.endsWith(".json")) return null;
        const file = realpathSync(resolve(dirname(filename), arg));
        const rel = relative(base, file);
        if (isAbsolute(rel) || rel.startsWith(".."))
          throw new Error("Static JSON import escapes project");
        const content = readFileSync(file, "utf8");
        if (Buffer.byteLength(content) > 1024 * 1024)
          throw new Error("Static JSON import exceeds size limit");
        return {
          start: node.getStart(source),
          end: node.end,
          value: JSON.stringify(JSON.parse(content)),
        };
      }
      function visit(node) {
        if (ts.isCallExpression(node) && isFactory(node.expression)) {
          const edit = jsonEdit(node);
          if (edit) edits.push(edit);
        }
        if (ts.isIdentifier(node) && factories.has(node.text)) {
          const info = factories.get(node.text);
          if (node !== info.declaration.name) {
            const call = node.parent;
            const edit =
              ts.isCallExpression(call) && call.expression === node ? jsonEdit(call) : null;
            if (edit) info.references.push(edit);
            else info.unsafe = true;
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      for (const info of factories.values()) {
        if (!info.unsafe && info.references.length) {
          edits.push(
            { start: info.statement.getStart(source), end: info.statement.end, value: "" },
            ...info.references,
          );
        }
      }
      if (!edits.length) return null;
      for (const edit of edits.sort((a, b) => b.start - a.start))
        code = code.slice(0, edit.start) + edit.value + code.slice(edit.end);
      return { code, map: null };
    },
  };
}

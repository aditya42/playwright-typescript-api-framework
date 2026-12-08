import { createRequire } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const locatorMatchers = new Map([
  ['isVisible', 'toBeVisible'],
  ['isEnabled', 'toBeEnabled'],
  ['isChecked', 'toBeChecked'],
  ['count', 'toHaveCount'],
]);

export function proposeFixes(source, { cwd = process.cwd(), file, line, message }) {
  const path = resolve(cwd, file);
  const testPath = relative(cwd, path);
  if (
    !testPath.startsWith(`tests${sep}`) ||
    !/\.(spec|test)\.[cm]?[jt]s$/.test(testPath) ||
    !Number.isInteger(line) ||
    line < 1
  ) {
    return [];
  }

  const error = stripVTControlCharacters(message || '');
  const mismatches = error.matchAll(
    /^(?:Error: )?expect\(received\)\.toBe\(expected\)[^\r\n]*\r?\n(?:\r?\n)*Expected:[ \t]*(\S+)[ \t]*\r?\nReceived:[ \t]*(\S+)[ \t]*$/gm,
  );
  const [, expected, received] = Array.from(mismatches).at(-1) ?? [];
  if (!expected || expected === received) return [];

  const ts = createRequire(path)('typescript');
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    allowJs: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => (name === path ? source : readFile(name));
  const program = ts.createProgram([path], options, host);
  const tree = program.getSourceFile(path);
  if (!tree || program.getSyntacticDiagnostics(tree).length > 0) return [];

  const checker = program.getTypeChecker();

  function symbol(node) {
    return checker.getSymbolAtLocation(node);
  }

  function importSpecifier(binding, module, name) {
    const declaration = binding?.declarations?.[0];
    if (!declaration || !ts.isImportSpecifier(declaration)) return false;
    const imports = declaration.parent.parent;
    const moduleName = imports.parent.moduleSpecifier;
    return (
      !declaration.isTypeOnly &&
      !imports.isTypeOnly &&
      ts.isStringLiteral(moduleName) &&
      moduleName.text === module &&
      (declaration.propertyName || declaration.name).text === name
    );
  }

  function onFailureLine(node) {
    const start = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    const end = tree.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    return start <= line && line <= end;
  }

  function hasComments(fragment) {
    const scanner = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, fragment);
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
        return true;
      }
    }
    return false;
  }

  function propertyCall(node, count) {
    return ts.isCallExpression(node) &&
      node.arguments.length === count &&
      ts.isPropertyAccessExpression(node.expression) &&
      !ts.isOptionalChain(node)
      ? node.expression
      : null;
  }

  function locatorFix(statement) {
    const alreadyAwaited = ts.isAwaitExpression(statement.expression);
    const assertion = alreadyAwaited ? statement.expression.expression : statement.expression;
    const matcher = propertyCall(assertion, 1);
    if (matcher?.name.text !== 'toBe') return null;

    const expect = matcher.expression;
    if (
      !ts.isCallExpression(expect) ||
      ts.isOptionalChain(expect) ||
      !ts.isIdentifier(expect.expression) ||
      !importSpecifier(symbol(expect.expression), '@playwright/test', 'expect') ||
      expect.arguments.length !== 1 ||
      !ts.isAwaitExpression(expect.arguments[0])
    ) {
      return null;
    }

    const read = propertyCall(expect.arguments[0].expression, 0);
    const replacement = locatorMatchers.get(read?.name.text);
    if (!replacement) return null;

    const locator = checker.getTypeAtLocation(read.expression).getSymbol();
    if (
      locator?.name !== 'Locator' ||
      !locator.declarations?.some((declaration) =>
        /\/node_modules\/playwright-core\/types\/types\.d\.ts$/.test(declaration.getSourceFile().fileName),
      )
    ) {
      return null;
    }

    const target = assertion.arguments[0];
    const count = replacement === 'toHaveCount';
    if (count) {
      if (
        !ts.isNumericLiteral(target) ||
        !Number.isSafeInteger(Number(target.text)) ||
        String(Number(target.text)) !== expected ||
        !/^\d+$/.test(received)
      ) {
        return null;
      }
    } else if (target.kind !== ts.SyntaxKind.TrueKeyword || expected !== 'true' || received !== 'false') {
      return null;
    }

    const start = assertion.getStart(tree);
    const end = assertion.getEnd();
    if (hasComments(source.slice(start, end))) return null;
    const argument = count ? target.getText(tree) : '';
    const fixed = `${alreadyAwaited ? '' : 'await '}${expect.expression.text}(${read.expression.getText(tree)}).${replacement}(${argument})`;
    return {
      strategy: replacement.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
      explanation: `Use Playwright ${replacement} to wait for the same locator condition before asserting it.`,
      source: source.slice(0, start) + fixed + source.slice(end),
    };
  }

  function constantDecl(statement) {
    if (!statement || !ts.isVariableStatement(statement)) return null;
    const { declarations, flags } = statement.declarationList;
    return flags & ts.NodeFlags.Const && declarations.length === 1 && ts.isIdentifier(declarations[0].name)
      ? declarations[0]
      : null;
  }

  function declaredIn(binding, fileName) {
    return binding?.declarations?.some((declaration) => declaration.getSourceFile().fileName === fileName);
  }

  function expectOk(statement, declaration) {
    const value = statement?.expression;
    if (
      !value ||
      !ts.isExpressionStatement(statement) ||
      !ts.isAwaitExpression(value) ||
      !ts.isCallExpression(value.expression)
    ) {
      return false;
    }
    const call = value.expression;
    const [response, status] = call.arguments;
    const binding = symbol(call.expression);
    const helper = binding?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : null;
    return (
      ts.isIdentifier(call.expression) &&
      helper?.name === 'expectStatus' &&
      declaredIn(helper, resolve(cwd, 'src/utils/response.util.ts')) &&
      call.arguments.length === 2 &&
      ts.isIdentifier(response) &&
      symbol(response) === symbol(declaration.name) &&
      ts.isNumericLiteral(status) &&
      Number(status.text) === 200
    );
  }

  function sameId(first, second) {
    if (ts.isNumericLiteral(first) && ts.isNumericLiteral(second)) {
      return Number(first.text) === Number(second.text);
    }
    if (!ts.isIdentifier(first) || !ts.isIdentifier(second)) return false;
    const binding = symbol(first);
    const declaration = binding?.valueDeclaration;
    return (
      binding === symbol(second) &&
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      Boolean(declaration.parent.flags & ts.NodeFlags.Const)
    );
  }

  function eventualReadFix(statement) {
    if (expected !== '200' || received !== '404' || !ts.isBlock(statement.parent)) return null;
    const siblings = statement.parent.statements;
    const index = siblings.indexOf(statement);
    const read = constantDecl(siblings[index - 1]);
    const write = constantDecl(siblings[index - 3]);
    if (!read || !write || !expectOk(statement, read) || !expectOk(siblings[index - 2], write)) return null;

    const readCall = read.initializer;
    const writeCall = write.initializer;
    if (!readCall || !writeCall || !ts.isAwaitExpression(readCall) || !ts.isAwaitExpression(writeCall)) return null;
    const get = propertyCall(readCall.expression, 1);
    const mutate = propertyCall(writeCall.expression, 2);
    if (
      get?.name.text !== 'getPostById' ||
      !['updatePost', 'patchPost'].includes(mutate?.name.text) ||
      !ts.isIdentifier(get.expression) ||
      !ts.isIdentifier(mutate.expression) ||
      symbol(get.expression) !== symbol(mutate.expression) ||
      !sameId(readCall.expression.arguments[0], writeCall.expression.arguments[0])
    ) {
      return null;
    }

    const client = checker.getTypeAtLocation(get.expression).getSymbol();
    if (
      client?.name !== 'PostsApiClient' ||
      !declaredIn(client, resolve(cwd, 'src/clients/posts.api-client.ts'))
    ) {
      return null;
    }

    const expect = checker
      .getSymbolsInScope(statement, ts.SymbolFlags.Alias)
      .find(
        (binding) =>
          importSpecifier(binding, '@playwright/test', 'expect') &&
          checker.resolveName(binding.name, statement, ts.SymbolFlags.Value, false) === binding,
      );
    if (!expect) return null;

    const start = statement.getStart(tree);
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const indent = source.slice(lineStart, start);
    if (!/^[ \t]*$/.test(indent)) return null;

    const name = read.name.getText(tree);
    const id = readCall.expression.arguments[0].getText(tree);
    const callText = `${get.expression.getText(tree)}.getPostById(${id})`;
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const insertion = [
      `if (${name}.status() === 404) {`,
      `  await ${expect.name}.poll(async () => {`,
      `    ${name} = await ${callText};`,
      `    return ${name}.status();`,
      '  }, { timeout: 5_000 }).not.toBe(404);',
      '}',
      '',
    ].join(newline + indent);
    const constToken = read.parent.getFirstToken(tree);
    return {
      strategy: 'poll-read-after-write',
      explanation: 'Poll the same GET for up to five seconds after a verified write returns success and the first read returns 404. Keep the original status and payload assertions on the final response.',
      source:
        source.slice(0, constToken.getStart(tree)) +
        'let' +
        source.slice(constToken.getEnd(), start) +
        insertion +
        source.slice(start),
    };
  }

  const fixes = [];
  function visit(node) {
    if (ts.isExpressionStatement(node) && onFailureLine(node)) {
      const fix = locatorFix(node) ?? eventualReadFix(node);
      if (fix) fixes.push(fix);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return fixes.length === 1 ? fixes : [];
}

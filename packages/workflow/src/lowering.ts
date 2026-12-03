/**
 * Deterministic source closure hashing, AST call-site lowering, and step-key formatting
 * for workflow scripts.
 *
 * Every workflow operation call receives a stable lexical `siteId` scoped to its operation kind
 * (for example `ask#1`, `niwa.rev.read#1`, `sleep#1`, `session.ask#1`) so inserting a new
 * step of one kind above existing code never shifts the `siteId`s of other kinds or actions.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";

import { closureOf, versionOfClosure } from "./registry.ts";

/** Global helper name injected for direct workflow function calls (`ask(...)`, `sleep(...)`, ...). */
export const SITE_HELPER_NAME = "__wfSite";

/** Global helper name injected for method workflow calls (`s.ask(...)`, `niwa.ns.act(...)`, ...). */
export const METHOD_HELPER_NAME = "__wfMethod";

/** Hash and file inventory of a script entry file and all its transitive local imports. */
export interface ScriptClosureHash {
  /** UTF-8 source text of the entry file. */
  readonly text: string;
  /** Deterministic SHA-256 hex digest over relative paths and file bytes of the entire closure. */
  readonly hash: string;
  /** Sorted absolute paths of every file in the closure. */
  readonly files: readonly string[];
}

/**
 * Compute a deterministic SHA-256 hash over an entry script and all of its local imports
 * (`.ts`, `.tsx`, `.js`, `.json`, etc.), returning `undefined` when the entry file is missing
 * or not a regular file.
 */
export function hashScriptClosure(entryFile: string): ScriptClosureHash | undefined {
  const entryPath = resolve(entryFile);
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) return undefined;
  const closure = closureOf(entryPath);
  if (closure === undefined) return undefined;
  const entryBytes = closure.files.get(closure.entry);
  if (entryBytes === undefined) return undefined;
  const files = [...closure.files.keys()].sort((a, b) => a.localeCompare(b));
  return {
    text: entryBytes.toString("utf8"),
    hash: versionOfClosure(closure),
    files,
  };
}

/**
 * Format a deterministic step key for a workflow call.
 *
 * 1. Explicit `{ label }` always produces `"label:<label>"`.
 * 2. Otherwise, when a lexical `siteId` is active, the first pass in `branchPath` produces
 *    `<prefix><siteId>` and subsequent loop passes produce `<prefix><siteId>@2`, `@3`, ...
 * 3. Dynamic calls without a `siteId` fall back to `<prefix>call-<ordinal>`.
 */
export function formatStepKey(
  branchPath: string | undefined,
  explicitLabel: string | undefined,
  siteId: string | undefined,
  siteCounts: Map<string, number>,
): string {
  if (explicitLabel !== undefined) {
    if (explicitLabel.includes("~")) {
      throw new Error(`the label "${explicitLabel}" holds "~", which is kept for the steps of a call`);
    }
    return `label:${explicitLabel}`;
  }
  const prefix = branchPath !== undefined && branchPath !== "" ? `${branchPath}.` : "";
  if (siteId !== undefined && siteId !== "") {
    const base = `${prefix}${siteId}`;
    const count = (siteCounts.get(base) ?? 0) + 1;
    siteCounts.set(base, count);
    return count === 1 ? base : `${base}@${String(count)}`;
  }
  const fallbackKey = `${prefix}\0call`;
  const ordinal = (siteCounts.get(fallbackKey) ?? 0) + 1;
  siteCounts.set(fallbackKey, ordinal);
  return `${prefix}call-${String(ordinal)}`;
}

// --- Runtime site context helpers --------------------------------------------------------

const siteStorage = new AsyncLocalStorage<string | undefined>();

/** Return the lexical `siteId` of the active lowered call, or `undefined` outside one. */
export function currentWorkflowSite(): string | undefined {
  return siteStorage.getStore();
}

/** Run `fn` with `siteId` bound as the active lexical call site. */
export function withWorkflowSite<T>(siteId: string | undefined, fn: () => T): T {
  return siteStorage.run(siteId, fn);
}

/** Wrap a direct workflow callable so invocations execute with `siteId` in AsyncLocalStorage. */
export function wrapWorkflowSite<F>(siteId: string, fn: F): F {
  if (typeof fn !== "function") {
    throw new TypeError(`${SITE_HELPER_NAME}("${siteId}") expected a function`);
  }
  return function wrappedWorkflowSite(this: unknown, ...args: unknown[]): unknown {
    return siteStorage.run(siteId, () => Reflect.apply(fn as (...callArgs: unknown[]) => unknown, this, args));
  } as unknown as F;
}

/** Wrap a method call `target[method]` so invocations bind `this = target` under `siteId`. */
export function wrapWorkflowMethod<T, K extends PropertyKey>(siteId: string, target: T, method: K): T[K & keyof T] {
  const fn = (target as Record<PropertyKey, unknown>)[method];
  if (typeof fn !== "function") {
    throw new TypeError(`${String(method)} is not a function`);
  }
  return function wrappedWorkflowMethod(this: unknown, ...args: unknown[]): unknown {
    return siteStorage.run(siteId, () => Reflect.apply(fn as (...callArgs: unknown[]) => unknown, target, args));
  } as unknown as T[K & keyof T];
}

/** Install `__wfSite` and `__wfMethod` on `target` (defaults to `globalThis`). */
export function installWorkflowSiteHelpers(
  target: Record<string, unknown> = globalThis as Record<string, unknown>,
): void {
  target[SITE_HELPER_NAME] = wrapWorkflowSite;
  target[METHOD_HELPER_NAME] = wrapWorkflowMethod;
}

// --- AST call-site detection & lowering --------------------------------------------------

/** A discovered workflow call site in source order. */
export interface CallSite {
  /** Stable lexical site identifier (for example `"ask#1"`, `"niwa.rev.read#1"`). */
  readonly siteId: string;
  /** Operation category before `#<n>` (for example `"ask"`, `"niwa.rev.read"`). */
  readonly kind: string;
  /** 1-based line number in the input source. */
  readonly line: number;
  /** 1-based column number in the input source. */
  readonly column: number;
}

/** Options controlling AST lowering. */
export interface TransformOptions {
  /** Optional module prefix prepended to every generated `siteId` as `<prefix>:<siteId>`. */
  readonly prefix?: string;
  /** Override the direct-call helper name (default `"__wfSite"`). */
  readonly siteHelper?: string;
  /** Override the method-call helper name (default `"__wfMethod"`). */
  readonly methodHelper?: string;
}

/** Output of {@link transformWorkflowSource} / {@link transformWorkflowModule}. */
export interface TransformResult {
  /** Transformed TypeScript or JavaScript source text. */
  readonly code: string;
  /** Call sites discovered and instrumented, in source order. */
  readonly sites: readonly CallSite[];
}

const DIRECT_WORKFLOW_GLOBALS = new Set([
  "ask",
  "session",
  "sleep",
  "wait",
  "call",
  "emit",
  "now",
  "random",
  "scope",
  "parallel",
  "race",
  "stream",
  "moveOnAfter",
  "failAfter",
  "pipeline",
]);

const NAMESPACE_METHODS: Readonly<Record<string, ReadonlySet<string> | "*">> = {
  ask: "*",
  read: new Set(["state", "records"]),
  turns: new Set(["first", "all"]),
};

const FUNCTION_META_PROPS = new Set(["bind", "call", "apply", "toString", "valueOf"]);

const INSTANCE_METHODS: Readonly<Record<string, string>> = {
  ask: "session.ask",
  send: "session.send",
  end: "session.end",
  wait: "turn.wait",
};

const EXCLUDED_INSTANCE_RECEIVERS = new Set(["ask", "niwa", "read", "turns", "process", "console"]);

function scriptKindFor(filename: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filename)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filename)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filename)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralText(expr: ts.Expression | undefined): string | undefined {
  if (expr === undefined) return undefined;
  const inner = unwrapExpr(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text;
  return undefined;
}

/** Collect all identifier names bound by a binding pattern (`x`, `{ a, b: c }`, `[d]`). */
function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, out);
  }
}

/** Track shadowed value identifiers per lexical scope. */
class LexicalScope {
  constructor(
    private readonly shadowed: Set<string>,
    private readonly agentVars: Set<string>,
    private readonly parent?: LexicalScope,
  ) {}

  child(): LexicalScope {
    return new LexicalScope(new Set(), new Set(), this);
  }

  isShadowed(name: string): boolean {
    if (this.shadowed.has(name)) return true;
    return this.parent?.isShadowed(name) ?? false;
  }

  isAgentVar(name: string): boolean {
    if (this.agentVars.has(name)) return true;
    if (this.shadowed.has(name)) return false;
    return this.parent?.isAgentVar(name) ?? false;
  }

  addStatements(statements: readonly ts.Statement[]): void {
    for (const stmt of statements) {
      if (ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
        continue;
      }
      if (ts.isImportDeclaration(stmt) && stmt.importClause !== undefined && !stmt.importClause.isTypeOnly) {
        if (stmt.importClause.name !== undefined) this.shadowed.add(stmt.importClause.name.text);
        const bindings = stmt.importClause.namedBindings;
        if (bindings !== undefined) {
          if (ts.isNamespaceImport(bindings)) this.shadowed.add(bindings.name.text);
          else {
            for (const spec of bindings.elements) {
              if (!spec.isTypeOnly) this.shadowed.add(spec.name.text);
            }
          }
        }
      } else if (ts.isVariableStatement(stmt)) {
        this.addVariableList(stmt.declarationList);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
        this.shadowed.add(stmt.name.text);
      } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
        this.shadowed.add(stmt.name.text);
      } else if (ts.isEnumDeclaration(stmt)) {
        this.shadowed.add(stmt.name.text);
      }
    }
  }

  addVariableList(list: ts.VariableDeclarationList): void {
    for (const decl of list.declarations) {
      collectBindingNames(decl.name, this.shadowed);
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer !== undefined &&
        isAgentFactoryCall(unwrapExpr(decl.initializer), this)
      ) {
        this.agentVars.add(decl.name.text);
      }
    }
  }

  addFunctionBindings(fn: ts.FunctionLikeDeclarationBase): void {
    if ("name" in fn && fn.name !== undefined && ts.isIdentifier(fn.name)) {
      this.shadowed.add(fn.name.text);
    }
    for (const param of fn.parameters) {
      collectBindingNames(param.name, this.shadowed);
    }
  }

  addCatchBinding(clause: ts.CatchClause): void {
    if (clause.variableDeclaration !== undefined) {
      collectBindingNames(clause.variableDeclaration.name, this.shadowed);
    }
  }
}

function isAgentFactoryCall(expr: ts.Expression, scope: LexicalScope): boolean {
  return (
    ts.isCallExpression(expr) &&
    ts.isIdentifier(unwrapExpr(expr.expression)) &&
    (unwrapExpr(expr.expression) as ts.Identifier).text === "agent" &&
    !scope.isShadowed("agent")
  );
}

/** Extract a static dotted property path rooted at an identifier (e.g. `niwa.rev.read` or `niwa["rev"]["read"]`). */
function dottedRootPath(expr: ts.Expression): { root: string; segments: string[] } | undefined {
  const segments: string[] = [];
  let cur = unwrapExpr(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    if (ts.isPropertyAccessExpression(cur)) {
      segments.unshift(cur.name.text);
    } else {
      const text = stringLiteralText(cur.argumentExpression);
      if (text === undefined) return undefined;
      segments.unshift(text);
    }
    cur = unwrapExpr(cur.expression);
  }
  if (!ts.isIdentifier(cur)) return undefined;
  return { root: cur.text, segments };
}

type MatchedCall =
  | { readonly mode: "direct"; readonly kind: string }
  | {
      readonly mode: "method";
      readonly kind: string;
      readonly access: ts.PropertyAccessExpression | ts.ElementAccessExpression;
      readonly propName: string;
    };

function classifyCall(call: ts.CallExpression, scope: LexicalScope): MatchedCall | undefined {
  const callee = unwrapExpr(call.expression);

  if (ts.isIdentifier(callee)) {
    const name = callee.text;
    if (!DIRECT_WORKFLOW_GLOBALS.has(name) || scope.isShadowed(name)) return undefined;
    if (name === "call") {
      const action = stringLiteralText(call.arguments[0]);
      return { mode: "direct", kind: action !== undefined && action.length > 0 ? `call.${action}` : "call" };
    }
    return { mode: "direct", kind: name };
  }

  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) {
    return undefined;
  }

  const propName = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : stringLiteralText(callee.argumentExpression);
  if (propName === undefined || FUNCTION_META_PROPS.has(propName)) return undefined;

  const receiver = unwrapExpr(callee.expression);
  if (receiver.kind === ts.SyntaxKind.SuperKeyword) return undefined;

  // Check dotted global paths: `niwa.<ns>.<act>`, `ask.<kind>`, `read.<op>`, `turns.<op>`.
  const dotted = dottedRootPath(callee);
  if (dotted !== undefined && !scope.isShadowed(dotted.root)) {
    if (dotted.root === "niwa" && dotted.segments.length >= 1) {
      return { mode: "method", kind: `niwa.${dotted.segments.join(".")}`, access: callee, propName };
    }
    const allowed = NAMESPACE_METHODS[dotted.root];
    if (allowed !== undefined && dotted.segments.length === 1) {
      const member = dotted.segments[0]!;
      if (allowed === "*" || allowed.has(member)) {
        return { mode: "method", kind: `${dotted.root}.${member}`, access: callee, propName };
      }
    }
  }

  // `agent(name).tell(...)` or `ops.tell(...)`
  if (propName === "tell") {
    const isAgent =
      isAgentFactoryCall(receiver, scope) ||
      (ts.isIdentifier(receiver) && scope.isAgentVar(receiver.text));
    if (isAgent) {
      return { mode: "method", kind: "agent.tell", access: callee, propName };
    }
    return undefined;
  }

  // Instance methods on session / turn handles (`s.ask`, `s.send`, `s.end`, `t.wait`).
  const instanceKind = INSTANCE_METHODS[propName];
  if (instanceKind !== undefined) {
    if (dotted !== undefined && EXCLUDED_INSTANCE_RECEIVERS.has(dotted.root) && !scope.isShadowed(dotted.root)) {
      return undefined;
    }
    return { mode: "method", kind: instanceKind, access: callee, propName };
  }

  return undefined;
}

function isSimpleTarget(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  return ts.isIdentifier(inner) || inner.kind === ts.SyntaxKind.ThisKeyword;
}

function nextSiteId(kind: string, counts: Map<string, number>, prefix: string | undefined): string {
  const count = (counts.get(kind) ?? 0) + 1;
  counts.set(kind, count);
  const raw = `${kind}#${String(count)}`;
  return prefix !== undefined && prefix !== "" ? `${prefix}:${raw}` : raw;
}

function instrumentSourceFile(
  sourceFile: ts.SourceFile,
  options: TransformOptions,
): { transformed: ts.SourceFile; sites: CallSite[] } {
  const siteHelper = options.siteHelper ?? SITE_HELPER_NAME;
  const methodHelper = options.methodHelper ?? METHOD_HELPER_NAME;
  const counts = new Map<string, number>();
  const sites: CallSite[] = [];

  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const { factory } = context;

    const visitExpr = (expr: ts.Expression, scope: LexicalScope): ts.Expression =>
      visitWithScope(expr, scope) as ts.Expression;

    const wrapDirect = (
      call: ts.CallExpression,
      siteId: string,
      scope: LexicalScope,
    ): ts.CallExpression => {
      const wrappedCallee = factory.createCallExpression(
        factory.createIdentifier(siteHelper),
        undefined,
        [factory.createStringLiteral(siteId), visitExpr(call.expression, scope)],
      );
      return factory.createCallExpression(
        wrappedCallee,
        call.typeArguments,
        call.arguments.map((arg) => visitExpr(arg, scope)),
      );
    };

    const wrapMethod = (
      call: ts.CallExpression,
      siteId: string,
      access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
      propName: string,
      scope: LexicalScope,
    ): ts.Expression => {
      const visitedArgs = call.arguments.map((arg) => visitExpr(arg, scope));
      const visitedReceiver = visitExpr(access.expression, scope);
      const makeMethodCall = (target: ts.Expression): ts.CallExpression => {
        const callee = factory.createCallExpression(
          factory.createIdentifier(methodHelper),
          undefined,
          [factory.createStringLiteral(siteId), target, factory.createStringLiteral(propName)],
        );
        return factory.createCallExpression(callee, call.typeArguments, visitedArgs);
      };

      if (!ts.isOptionalChain(call)) {
        return makeMethodCall(visitedReceiver);
      }

      // Preserve short-circuiting of optional chains (`s?.ask(...)`, `getSession()?.ask(...)`).
      const once = isSimpleTarget(visitedReceiver)
        ? visitedReceiver
        : factory.createTempVariable(context.hoistVariableDeclaration);
      const evaluated = once === visitedReceiver ? visitedReceiver : factory.createAssignment(once, visitedReceiver);
      let guard: ts.Expression = factory.createBinaryExpression(
        factory.createBinaryExpression(
          evaluated,
          factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
          factory.createNull(),
        ),
        factory.createToken(ts.SyntaxKind.BarBarToken),
        factory.createBinaryExpression(
          once,
          factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
          factory.createIdentifier("undefined"),
        ),
      );
      if (call.questionDotToken !== undefined) {
        const methodLookup = factory.createElementAccessExpression(once, factory.createStringLiteral(propName));
        guard = factory.createBinaryExpression(
          guard,
          factory.createToken(ts.SyntaxKind.BarBarToken),
          factory.createBinaryExpression(
            methodLookup,
            factory.createToken(ts.SyntaxKind.EqualsEqualsToken),
            factory.createNull(),
          ),
        );
      }
      return factory.createParenthesizedExpression(
        factory.createConditionalExpression(
          guard,
          factory.createToken(ts.SyntaxKind.QuestionToken),
          factory.createIdentifier("undefined"),
          factory.createToken(ts.SyntaxKind.ColonToken),
          makeMethodCall(once),
        ),
      );
    };

    const visitWithScope = (node: ts.Node, scope: LexicalScope): ts.Node => {
      if (ts.isSourceFile(node)) {
        const rootScope = scope.child();
        rootScope.addStatements(node.statements);
        return ts.visitEachChild(node, (child) => visitWithScope(child, rootScope), context);
      }
      if (ts.isBlock(node)) {
        const blockScope = scope.child();
        blockScope.addStatements(node.statements);
        return ts.visitEachChild(node, (child) => visitWithScope(child, blockScope), context);
      }
      if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
        const loopScope = scope.child();
        if (node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
          loopScope.addVariableList(node.initializer);
        }
        return ts.visitEachChild(node, (child) => visitWithScope(child, loopScope), context);
      }
      if (ts.isCatchClause(node)) {
        const catchScope = scope.child();
        catchScope.addCatchBinding(node);
        return ts.visitEachChild(node, (child) => visitWithScope(child, catchScope), context);
      }
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node)
      ) {
        const fnScope = scope.child();
        fnScope.addFunctionBindings(node);
        if (node.body !== undefined && ts.isBlock(node.body)) {
          fnScope.addStatements(node.body.statements);
        }
        return ts.visitEachChild(node, (child) => visitWithScope(child, fnScope), context);
      }
      if (ts.isCallExpression(node)) {
        const matched = classifyCall(node, scope);
        if (matched !== undefined) {
          const siteId = nextSiteId(matched.kind, counts, options.prefix);
          const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          sites.push({
            siteId,
            kind: matched.kind,
            line: pos.line + 1,
            column: pos.character + 1,
          });
          if (matched.mode === "direct") {
            return wrapDirect(node, siteId, scope);
          }
          return wrapMethod(node, siteId, matched.access, matched.propName, scope);
        }
      }
      return ts.visitEachChild(node, (child) => visitWithScope(child, scope), context);
    };

    const baseScope = new LexicalScope(new Set(), new Set());
    return (sf) => visitWithScope(sf, baseScope) as ts.SourceFile;
  };

  const result = ts.transform(sourceFile, [transformer]);
  const transformed = result.transformed[0];
  result.dispose();
  if (transformed === undefined) {
    throw new Error("lowering: transform produced no source file");
  }
  return { transformed, sites };
}

/**
 * Analyze a workflow script source string and return all discovered call sites with their
 * stable lexical `siteId`s in source order without printing transformed code.
 */
export function assignCallSites(
  code: string,
  filename = "workflow.ts",
  options: TransformOptions = {},
): readonly CallSite[] {
  const sourceFile = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, scriptKindFor(filename));
  const { sites } = instrumentSourceFile(sourceFile, options);
  return sites;
}

/**
 * Transform a TypeScript/JavaScript workflow script so every workflow call site is wrapped
 * with its stable lexical `siteId` (`__wfSite` / `__wfMethod`), preserving user TypeScript
 * syntax, generics, type annotations, and comments.
 */
export function transformWorkflowSource(
  code: string,
  filename = "workflow.ts",
  options: TransformOptions = {},
): TransformResult {
  const sourceFile = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, scriptKindFor(filename));
  const { transformed, sites } = instrumentSourceFile(sourceFile, options);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed, removeComments: false });
  return {
    code: printer.printFile(transformed),
    sites,
  };
}

/** Alias for {@link transformWorkflowSource} when transforming a full workflow module. */
export const transformWorkflowModule = transformWorkflowSource;

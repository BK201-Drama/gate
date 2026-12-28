import fs from "node:fs";
import path from "node:path";

export type Language = "js" | "python" | "java" | "rust";

export type ArchConfig = {
  language?: Language;
  layers?: Record<string, string | string[]>;
  forbid?: { from: string; to: string[] }[];
  noCircular?: boolean;
  /** Import prefix -> directory or file, e.g. { "@domain": "src/domain" }. */
  aliases?: Record<string, string>;
};

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".gate",
  "target",
  "build",
  "dist",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  "vendor",
]);

const EXT: Record<Language, RegExp> = {
  js: /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/,
  python: /\.py$/,
  java: /\.java$/,
  rust: /\.rs$/,
};

export function detectLanguage(root: string): Language | null {
  const has = (name: string) => fs.existsSync(path.join(root, name));
  if (has("Cargo.toml")) return "rust";
  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts")) return "java";
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py") || has("setup.cfg"))
    return "python";
  if (has("package.json") || has("tsconfig.json")) return "js";
  const counts: Record<Language, number> = { js: 0, python: 0, java: 0, rust: 0 };
  for (const file of walkAll(root)) {
    for (const lang of Object.keys(EXT) as Language[])
      if (EXT[lang].test(file)) counts[lang] += 1;
  }
  const best = (Object.keys(counts) as Language[]).sort((a, b) => counts[b] - counts[a])[0];
  return counts[best] > 0 ? best : null;
}

function walkAll(root: string, dir = root, out: string[] = []): string[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkAll(root, path.join(dir, entry.name), out);
    } else if (entry.isFile()) out.push(path.join(dir, entry.name));
  }
  return out;
}

function rel(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += ("\\.+^$" + "{}" + "()|[]/").includes(c) ? "\\" + c : c;
  }
  return new RegExp(`^${re}$`);
}

function stripComments(text: string, lang: Language): string {
  if (lang === "python") {
    return text
      .replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/#.*$/gm, "");
  }
  let out = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  if (lang === "rust") out = out.replace(/\/\/.*$/gm, "");
  else out = out.replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  return out;
}

type Edge = { from: string; to: string };

function existing(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {
      // missing candidate
    }
  }
  return null;
}

// ---------- aliases (arch.json + tsconfig/jsconfig) ----------
type AliasMap = { prefix: string; target: string }[];

type TsConfigInfo = {
  paths?: Record<string, string[]>;
  /** Directory of the config file that declared paths. */
  pathsDir?: string;
  baseUrl?: string;
  /** Directory of the config file that declared baseUrl. */
  baseUrlDir?: string;
  outDir?: string;
  outDirDir?: string;
  rootDir?: string;
  rootDirDir?: string;
};

/** Resolve an "extends" entry: relative paths, and local files named without ./. Never node_modules. */
function resolveTsExtends(fromFile: string, spec: string): string | null {
  if (typeof spec !== "string" || !spec) return null;
  const dir = path.dirname(fromFile);
  const bases: string[] = [];
  if (spec.startsWith(".") || path.isAbsolute(spec)) bases.push(path.resolve(dir, spec));
  else if (!spec.startsWith("#")) {
    // A bare name is a package in node_modules, but a local file with that name is accepted.
    bases.push(path.resolve(dir, spec));
  }
  const candidates: string[] = [];
  for (const base of bases) {
    candidates.push(base);
    if (!base.endsWith(".json")) candidates.push(base + ".json");
  }
  for (const candidate of candidates) {
    if (candidate.split(path.sep).includes("node_modules")) continue;
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {
      // missing
    }
  }
  return null;
}

/**
 * Effective compilerOptions of a tsconfig/jsconfig, following "extends" (a string or an array).
 * Later entries and the extending file override earlier ones. Cycles stop at the repeated file.
 * Relative baseUrl/outDir/rootDir stay tied to the config file that declared them.
 */
function loadTsConfig(file: string, stack: string[] = []): TsConfigInfo {
  const resolved = path.resolve(file);
  if (stack.includes(resolved) || stack.length > 32) return {};
  const parsed = readJsonLoose(resolved) as {
    extends?: unknown;
    compilerOptions?: Record<string, unknown>;
  } | null;
  if (!parsed) return {};
  let info: TsConfigInfo = {};
  const parents = Array.isArray(parsed.extends)
    ? parsed.extends
    : typeof parsed.extends === "string"
      ? [parsed.extends]
      : [];
  for (const parent of parents) {
    if (typeof parent !== "string") continue;
    const parentFile = resolveTsExtends(resolved, parent);
    if (!parentFile) continue;
    info = { ...info, ...loadTsConfig(parentFile, [...stack, resolved]) };
  }
  const options = parsed.compilerOptions ?? {};
  const dir = path.dirname(resolved);
  if (options.paths && typeof options.paths === "object" && !Array.isArray(options.paths)) {
    info.paths = options.paths as Record<string, string[]>;
    info.pathsDir = dir;
  }
  if (typeof options.baseUrl === "string") {
    info.baseUrl = options.baseUrl;
    info.baseUrlDir = dir;
  }
  if (typeof options.outDir === "string") {
    info.outDir = options.outDir;
    info.outDirDir = dir;
  }
  if (typeof options.rootDir === "string") {
    info.rootDir = options.rootDir;
    info.rootDirDir = dir;
  }
  return info;
}

function rootTsConfigs(root: string): TsConfigInfo[] {
  const out: TsConfigInfo[] = [];
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) out.push(loadTsConfig(file));
  }
  return out;
}

function loadTsconfigAliases(root: string): AliasMap {
  const out: AliasMap = [];
  for (const info of rootTsConfigs(root)) {
    const paths = info.paths ?? {};
    // Without baseUrl, paths are relative to the config file that declared them.
    const base =
      info.baseUrl !== undefined && info.baseUrlDir
        ? path.resolve(info.baseUrlDir, info.baseUrl)
        : (info.pathsDir ?? path.resolve(root));
    for (const [key, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets)) continue;
      const prefix = key.replace(/\/?\*$/, "");
      const target = (typeof targets[0] === "string" ? targets[0] : "").replace(/\/?\*$/, "");
      if (!prefix || !target) continue;
      out.push({ prefix, target: path.resolve(base, target) });
    }
  }
  return out;
}

function loadAliases(root: string, config: ArchConfig): AliasMap {
  const out: AliasMap = [];
  for (const [key, target] of Object.entries(config.aliases ?? {})) {
    const prefix = key.replace(/\/?\*$/, "");
    if (!prefix) continue;
    out.push({ prefix, target: path.resolve(root, target.replace(/\/?\*$/, "")) });
  }
  // arch.json aliases win over tsconfig on the same prefix
  const fromTs = loadTsconfigAliases(root).filter(
    (alias) => !out.some((existingAlias) => existingAlias.prefix === alias.prefix),
  );
  return [...out, ...fromTs].sort((a, b) => b.prefix.length - a.prefix.length);
}

function resolveAlias(
  root: string,
  spec: string,
  aliases: AliasMap,
  tryFiles: (base: string) => string | null,
): string | null {
  for (const alias of aliases) {
    if (spec === alias.prefix || spec.startsWith(alias.prefix + "/")) {
      const rest = spec.slice(alias.prefix.length).replace(/^\//, "");
      const base = rest ? path.join(alias.target, rest) : alias.target;
      return tryFiles(base);
    }
  }
  return null;
}

// ---------- JS / TS ----------
const JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

const JS_OUTPUT_DIRS = new Set(["dist", "build", "out"]);

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function insideRoot(root: string, file: string): boolean {
  const r = path.relative(path.resolve(root), path.resolve(file));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}

function inNodeModules(file: string): boolean {
  return path.resolve(file).split(path.sep).includes("node_modules");
}

/** Index of the last dist/build/out directory segment above the file name, or -1. */
function outputSegment(file: string): number {
  const parts = path.resolve(file).split(path.sep);
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    if (JS_OUTPUT_DIRS.has(parts[i])) return i;
  }
  return -1;
}

/** A checked-in build output of this project (under dist/build/out, not node_modules). */
function isProjectOutputFile(root: string, file: string): boolean {
  return (
    insideRoot(root, file) &&
    !inNodeModules(file) &&
    outputSegment(file) >= 0 &&
    EXT.js.test(file) &&
    isFile(file)
  );
}

type OutputLayout = { outDir: string; rootDir: string | null };

function jsOutputLayouts(root: string): OutputLayout[] {
  const layouts: OutputLayout[] = [];
  const configs: string[] = [];
  for (const file of walkAll(root)) {
    const name = path.basename(file);
    if (name === "tsconfig.json" || name === "jsconfig.json") configs.push(file);
  }
  for (const file of configs) {
    const info = loadTsConfig(file);
    if (info.outDir === undefined || !info.outDirDir) continue;
    const outDir = path.resolve(info.outDirDir, info.outDir);
    const rootDir =
      info.rootDir !== undefined && info.rootDirDir ? path.resolve(info.rootDirDir, info.rootDir) : null;
    layouts.push({ outDir, rootDir });
  }
  return layouts;
}

let outputLayoutsCache = new WeakMap<object, OutputLayout[]>();
const rootKeys = new Map<string, object>();
function layoutsFor(root: string): OutputLayout[] {
  const key = path.resolve(root);
  let token = rootKeys.get(key);
  if (!token) {
    token = {};
    rootKeys.set(key, token);
  }
  let layouts = outputLayoutsCache.get(token);
  if (!layouts) {
    layouts = jsOutputLayouts(root);
    outputLayoutsCache.set(token, layouts);
  }
  return layouts;
}

function sourceVariants(base: string): string[] {
  const noExt = base.replace(/\.(?:d\.ts|js|mjs|cjs|jsx|ts|tsx|mts|cts)$/, "");
  return [
    ...JS_EXT.map((ext) => noExt + ext),
    ...JS_EXT.map((ext) => path.join(noExt, "index" + ext)),
  ];
}

/**
 * Map a path inside dist/build/out back to its source file when that source exists:
 * by tsconfig outDir/rootDir, then <pkg>/src/<rest>, <pkg>/<rest>, and <pkg>/<rest> when rest starts with src/.
 */
function mapOutputToSource(root: string, file: string): string | null {
  if (!insideRoot(root, file) || inNodeModules(file)) return null;
  const resolved = path.resolve(file);
  const candidates: string[] = [];
  for (const layout of layoutsFor(root)) {
    const relOut = path.relative(layout.outDir, resolved);
    if (relOut.startsWith("..") || path.isAbsolute(relOut)) continue;
    if (layout.rootDir) candidates.push(...sourceVariants(path.join(layout.rootDir, relOut)));
    else {
      const parent = path.dirname(layout.outDir);
      candidates.push(...sourceVariants(path.join(parent, "src", relOut)));
      candidates.push(...sourceVariants(path.join(parent, relOut)));
    }
  }
  const idx = outputSegment(resolved);
  if (idx >= 0) {
    const parts = resolved.split(path.sep);
    const pkg = parts.slice(0, idx).join(path.sep) || path.sep;
    const rest = parts.slice(idx + 1);
    candidates.push(...sourceVariants(path.join(pkg, "src", ...rest)));
    candidates.push(...sourceVariants(path.join(pkg, ...rest)));
  }
  for (const candidate of candidates) {
    if (!isFile(candidate) || !EXT.js.test(candidate)) continue;
    if (inNodeModules(candidate) || !insideRoot(root, candidate)) continue;
    if (outputSegment(candidate) >= 0) continue;
    if (path.resolve(candidate) === resolved) continue;
    return path.resolve(candidate);
  }
  return null;
}

let jsRootForResolve: string | null = null;

function resolveJsFile(base: string): string | null {
  const swapped = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
  const candidates = [
    base,
    ...JS_EXT.map((ext) => base + ext),
    ...JS_EXT.map((ext) => swapped + ext),
    ...JS_EXT.map((ext) => path.join(base, "index" + ext)),
  ];
  const root = jsRootForResolve;
  const found = existing(candidates);
  if (found && EXT.js.test(found)) {
    if (inNodeModules(found)) return null;
    if (root && outputSegment(found) >= 0) {
      const source = mapOutputToSource(root, found);
      if (source) return source;
    }
    return found;
  }
  // The built file is missing (project not built): still try the source it was built from.
  if (root) {
    for (const candidate of candidates) {
      if (outputSegment(candidate) < 0) continue;
      const source = mapOutputToSource(root, candidate);
      if (source) return source;
    }
  }
  return null;
}

type JsPackage = {
  dir: string;
  entry: string | null;
  exports: Record<string, string> | null;
};

type JsContext = {
  root: string;
  aliases: AliasMap;
  /** tsconfig/jsconfig baseUrl directories, only when baseUrl is written explicitly. */
  baseUrls: string[];
  packages: Map<string, JsPackage>;
  importsFor: (file: string) => { dir: string; map: Record<string, string> } | null;
};

function readJsonLoose(file: string): Record<string, unknown> | null {
  try {
    let raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    raw = raw.replace(/"(?:\\.|[^"\\])*"|\/\/.*$|\/\*[\s\S]*?\*\//gm, (m) => (m.startsWith('"') ? m : ""));
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Pick one file target from an exports/imports value (string, array or condition object). */
function exportTarget(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = exportTarget(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["source", "import", "default", "require", "node", "module", "types"]) {
      if (key in record) {
        const found = exportTarget(record[key]);
        if (found) return found;
      }
    }
  }
  return null;
}

function exportMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.some((key) => key.startsWith("."))) return null;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const target = exportTarget(record[key]);
    if (target) out[key] = target;
  }
  return out;
}

function nearestPackageDir(fromFile: string, root: string): string | null {
  let dir = path.dirname(fromFile);
  const stop = path.resolve(root);
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return path.resolve(dir);
    if (path.resolve(dir) === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadJsContext(root: string, aliases: AliasMap): JsContext {
  const baseUrls: string[] = [];
  for (const info of rootTsConfigs(root)) {
    if (info.baseUrl === undefined || !info.baseUrlDir) continue;
    const resolved = path.resolve(info.baseUrlDir, info.baseUrl);
    if (!baseUrls.includes(resolved)) baseUrls.push(resolved);
  }

  const packages = new Map<string, JsPackage>();
  const importsByDir = new Map<string, Record<string, string>>();
  for (const file of walkAll(root)) {
    if (path.basename(file) !== "package.json") continue;
    const parsed = readJsonLoose(file) as {
      name?: string;
      main?: string;
      module?: string;
      exports?: unknown;
      imports?: Record<string, unknown>;
    } | null;
    if (!parsed) continue;
    const dir = path.resolve(path.dirname(file));
    if (parsed.imports && typeof parsed.imports === "object") {
      const map: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.imports)) {
        const target = exportTarget(value);
        if (key.startsWith("#") && target && !target.startsWith("#")) map[key] = target;
      }
      importsByDir.set(dir, map);
    }
    if (typeof parsed.name !== "string" || !parsed.name) continue;
    const exportsValue = parsed.exports;
    const exports = exportMap(exportsValue);
    let entryTarget: string | null = null;
    if (typeof exportsValue === "string") entryTarget = exportsValue;
    else if (exports) entryTarget = exports["."] ?? null;
    else if (exportsValue && typeof exportsValue === "object") entryTarget = exportTarget(exportsValue);
    else entryTarget = parsed.module ?? parsed.main ?? null;
    const entry = entryTarget
      ? resolveJsFile(path.resolve(dir, entryTarget))
      : (resolveJsFile(path.join(dir, "index")) ?? resolveJsFile(path.join(dir, "src", "index")));
    if (!packages.has(parsed.name)) packages.set(parsed.name, { dir, entry, exports });
  }

  const importsFor = (fromFile: string) => {
    const dir = nearestPackageDir(fromFile, root) ?? path.resolve(root);
    const map = importsByDir.get(dir);
    return map ? { dir, map } : null;
  };

  return { root, aliases, baseUrls, packages, importsFor };
}

function matchStar(pattern: string, spec: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) return null;
  if (spec.length < prefix.length + suffix.length) return null;
  return spec.slice(prefix.length, spec.length - suffix.length);
}

function resolveJsExport(pkg: JsPackage, subpath: string): string | null {
  if (!pkg.exports) return null;
  const key = "./" + subpath;
  const direct = pkg.exports[key];
  if (direct) return resolveJsFile(path.resolve(pkg.dir, direct));
  for (const [pattern, target] of Object.entries(pkg.exports)) {
    const middle = matchStar(pattern, key);
    if (middle !== null) return resolveJsFile(path.resolve(pkg.dir, target.replace("*", middle)));
  }
  return null;
}

function resolveJsBare(fromFile: string, spec: string, ctx: JsContext): string | null {
  // Node subpath imports: "#internal/x", declared in the nearest package.json "imports".
  if (spec.startsWith("#")) {
    const found = ctx.importsFor(fromFile);
    if (!found) return null;
    const direct = found.map[spec];
    if (direct) return resolveJsFile(path.resolve(found.dir, direct));
    for (const [pattern, target] of Object.entries(found.map)) {
      const middle = matchStar(pattern, spec);
      if (middle !== null) return resolveJsFile(path.resolve(found.dir, target.replace("*", middle)));
    }
    return null;
  }

  // Workspace or self package names: "pkg", "@scope/pkg", "@scope/pkg/sub".
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const pkg = ctx.packages.get(name);
  if (pkg) {
    const subpath = parts.slice(name.split("/").length).join("/");
    if (!subpath) return pkg.entry;
    return (
      resolveJsExport(pkg, subpath) ??
      resolveJsFile(path.resolve(pkg.dir, subpath)) ??
      resolveJsFile(path.resolve(pkg.dir, "src", subpath))
    );
  }

  // An explicit baseUrl lets non-relative specifiers resolve from that directory.
  for (const base of ctx.baseUrls) {
    const hit = resolveJsFile(path.resolve(base, spec));
    if (hit) return hit;
  }
  return null;
}

function resolveJs(fromFile: string, spec: string, ctx: JsContext): string | null {
  if (spec.startsWith(".")) {
    return resolveJsFile(path.resolve(path.dirname(fromFile), spec));
  }
  const alias = resolveAlias(ctx.root, spec, ctx.aliases, resolveJsFile);
  if (alias) return alias;
  if (spec.startsWith("/") || /^[a-z]+:/i.test(spec)) return null;
  return resolveJsBare(fromFile, spec, ctx);
}

function jsEdges(root: string, files: string[], ctx: JsContext): Edge[] {
  const edges: Edge[] = [];
  const re =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"'\n]+)["']/gm;
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "js");
    for (const match of text.matchAll(re)) {
      const to = resolveJs(file, match[1], ctx);
      if (to) edges.push({ from: file, to });
    }
  }
  return edges;
}

// ---------- Python ----------
type PyValue =
  | { kind: "str"; value: string }
  | { kind: "path"; value: string }
  | { kind: "list"; items: PyValue[] }
  | { kind: "unknown" };

const PY_UNKNOWN: PyValue = { kind: "unknown" };

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === "\\") {
        current += text[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    if (")]}".includes(ch)) depth -= 1;
    if (ch === separator && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

function unquotePython(literal: string): string | null {
  const prefix = literal.match(/^[rRuUbB]{0,2}/)![0];
  const body = literal.slice(prefix.length);
  for (const q of ['"""', "'''", '"', "'"]) {
    if (body.length < 2 * q.length || !body.startsWith(q) || !body.endsWith(q)) continue;
    const inner = body.slice(q.length, body.length - q.length);
    if (q.length === 1 && (inner.includes(q) || /\r|\n/.test(inner))) return null;
    return inner.replace(/\\(.)/g, "$1");
  }
  return null;
}

function balancedSlice(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Evaluate the small subset of Python expressions that can name a module or a path
 * without running the program: string literals, names assigned such values earlier in
 * the same file, literal concatenation, f-strings whose fields are known, lists of
 * those, os.path.join / dirname / abspath, pathlib Path with parent / parents, and "/".
 * Anything else is "unknown". Runtime values are never guessed.
 */
function evalPython(expr: string, env: Map<string, PyValue>, file: string): PyValue {
  let e = expr.trim();
  for (;;) {
    if (!(e.startsWith("(") && e.endsWith(")") && balancedSlice(e.slice(1, -1)))) break;
    const inner = e.slice(1, -1);
    if (splitTopLevel(inner, ",").length !== 1 && !inner.trim().startsWith("[")) break;
    e = inner.trim();
  }
  if (!e) return PY_UNKNOWN;

  // Tuple literal: ("a", "b") or ("a",). Grouping parentheses were removed above.
  if (e.startsWith("(") && e.endsWith(")") && balancedSlice(e.slice(1, -1))) {
    const inner = e.slice(1, -1);
    const parts = splitTopLevel(inner, ",");
    if (parts.length > 1 || inner.trim().endsWith(",")) {
      const items = parts
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => evalPython(item, env, file));
      return { kind: "list", items };
    }
  }

  if (e.startsWith("[") && e.endsWith("]")) {
    const items = splitTopLevel(e.slice(1, -1), ",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => evalPython(item, env, file));
    return { kind: "list", items };
  }

  const literal = unquotePython(e);
  if (literal !== null) return { kind: "str", value: literal };

  const fstring = e.match(/^f("""|'''|"|')([\s\S]*)\1$/i);
  if (fstring) {
    let ok = true;
    const value = fstring[2].replace(/\{([^{}]+)\}/g, (_, inner: string) => {
      const v = evalPython(inner.split(/[:!]/)[0], env, file);
      if (v.kind === "str") return v.value;
      ok = false;
      return "";
    });
    return ok && !value.includes("{") ? { kind: "str", value } : PY_UNKNOWN;
  }

  const plus = splitTopLevel(e, "+");
  if (plus.length > 1) {
    const values = plus.map((part) => evalPython(part, env, file));
    if (values.every((v) => v.kind === "str"))
      return { kind: "str", value: values.map((v) => (v as { value: string }).value).join("") };
    if (values.every((v) => v.kind === "list"))
      return { kind: "list", items: values.flatMap((v) => (v as { items: PyValue[] }).items) };
    return PY_UNKNOWN;
  }

  const slash = splitTopLevel(e, "/");
  if (slash.length > 1) {
    const values = slash.map((part) => evalPython(part, env, file));
    if (values.some((v) => v.kind !== "path" && v.kind !== "str")) return PY_UNKNOWN;
    const pieces = values.map((v) => (v as { value: string }).value);
    let joined = path.resolve(path.dirname(file), pieces[0]);
    for (const piece of pieces.slice(1)) joined = path.resolve(joined, piece);
    return { kind: "path", value: joined };
  }

  if (/^[A-Za-z_]\w*$/.test(e)) {
    if (e === "__file__") return { kind: "path", value: file };
    return env.get(e) ?? PY_UNKNOWN;
  }

  // module.CONSTANT, where the constant was imported from another project file.
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(e) && env.has(e)) return env.get(e)!;

  const chain = e.match(/^(.*?\))((?:\.\w+(?:\(\))?(?:\[\d+\])?)+)$/);
  if (chain) {
    let value = evalPython(chain[1], env, file);
    const steps = chain[2].match(/\.\w+(?:\(\))?(?:\[\d+\])?/g) ?? [];
    for (const step of steps) {
      if (value.kind !== "path") return PY_UNKNOWN;
      const parents = step.match(/^\.parents\[(\d+)\]$/);
      if (step === ".parent") value = { kind: "path", value: path.dirname(value.value) };
      else if (parents) {
        let p = value.value;
        for (let n = 0; n <= Number(parents[1]); n += 1) p = path.dirname(p);
        value = { kind: "path", value: p };
      } else if (/^\.(?:resolve|absolute)\(\)$/.test(step)) continue;
      else return PY_UNKNOWN;
    }
    return value;
  }

  const call = e.match(/^([\w.]+)\(([\s\S]*)\)$/);
  if (!call || !balancedSlice(call[2])) return PY_UNKNOWN;
  const callee = call[1];
  const args = splitTopLevel(call[2], ",")
    .map((a) => a.trim())
    .filter(Boolean);
  const positional = args.filter((a) => !/^\w+\s*=[^=]/.test(a));

  if (
    /^(?:pathlib\.)?(?:Path|PurePath|PurePosixPath|PureWindowsPath|PosixPath|WindowsPath)$/.test(callee)
  ) {
    if (positional.length === 0) return PY_UNKNOWN;
    const values = positional.map((a) => evalPython(a, env, file));
    if (values.some((v) => v.kind !== "path" && v.kind !== "str")) return PY_UNKNOWN;
    const pieces = values.map((v) => (v as { value: string }).value);
    let joined = path.resolve(path.dirname(file), pieces[0]);
    for (const piece of pieces.slice(1)) joined = path.resolve(joined, piece);
    return { kind: "path", value: joined };
  }
  if (callee === "str" && positional.length === 1) {
    const v = evalPython(positional[0], env, file);
    return v.kind === "path" ? { kind: "str", value: v.value } : v;
  }
  if (
    /^(?:os\.path|osp|posixpath|ntpath)\.(?:abspath|realpath|normpath)$/.test(callee) &&
    positional.length === 1
  ) {
    const v = evalPython(positional[0], env, file);
    if (v.kind !== "path" && v.kind !== "str") return PY_UNKNOWN;
    return { kind: "path", value: path.resolve(path.dirname(file), v.value) };
  }
  if (/^(?:os\.path|osp|posixpath|ntpath)\.dirname$/.test(callee) && positional.length === 1) {
    const v = evalPython(positional[0], env, file);
    if (v.kind !== "path" && v.kind !== "str") return PY_UNKNOWN;
    return { kind: "path", value: path.dirname(path.resolve(path.dirname(file), v.value)) };
  }
  if (/^(?:os\.path|osp|posixpath|ntpath)\.join$/.test(callee) && positional.length > 0) {
    const values = positional.map((a) => evalPython(a, env, file));
    if (values.some((v) => v.kind !== "path" && v.kind !== "str")) return PY_UNKNOWN;
    const pieces = values.map((v) => (v as { value: string }).value);
    let joined = path.resolve(path.dirname(file), pieces[0]);
    for (const piece of pieces.slice(1)) joined = path.resolve(joined, piece);
    return { kind: "path", value: joined };
  }
  return PY_UNKNOWN;
}

function balancedArgs(text: string, start: number): string | null {
  let depth = 1;
  let quote: string | null = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i);
    }
  }
  return null;
}

/** Statements of a Python file, with bracketed line continuations joined. */
function pythonStatements(text: string): string[] {
  const logical = text.replace(/\\\r?\n/g, " ");
  const out: string[] = [];
  let buffer = "";
  let depth = 0;
  for (const line of logical.split("\n")) {
    buffer = buffer ? buffer + " " + line.trim() : line;
    let quote: string | null = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if ("([{".includes(ch)) depth += 1;
      else if (")]}".includes(ch)) depth -= 1;
    }
    if (depth <= 0) {
      out.push(buffer);
      buffer = "";
      depth = 0;
    }
  }
  if (buffer) out.push(buffer);
  return out;
}

type PyAnalysis = {
  /** Directories added to sys.path by expressions that could be evaluated. */
  pathDirs: string[];
  /** Module names imported dynamically whose name is known statically. */
  dynamicModules: string[];
};

function pythonIndent(statement: string): number {
  const lead = statement.match(/^[ \t]*/)![0];
  return lead.replace(/\t/g, "    ").length;
}

function pythonStringItems(value: PyValue): string[] {
  if (value.kind === "str") return [value.value];
  if (value.kind !== "list") return [];
  return value.items.flatMap((item) => (item.kind === "str" ? [item.value] : []));
}

/**
 * seeds: names bound by imports to string constants defined in other project files,
 * including "module.NAME" for constants reached through an imported module.
 */
function analyzePython(file: string, text: string, seeds?: Map<string, PyValue>): PyAnalysis {
  const env = new Map<string, PyValue>(seeds ?? []);
  const pathDirs: string[] = [];
  const dynamicModules: string[] = [];
  const addDir = (value: PyValue) => {
    if (value.kind === "list") {
      for (const item of value.items) addDir(item);
      return;
    }
    if (value.kind === "unknown") return;
    const raw = value.value;
    if (path.isAbsolute(raw)) {
      pathDirs.push(raw);
      return;
    }
    pathDirs.push(path.resolve(path.dirname(file), raw));
    pathDirs.push(path.resolve(raw));
  };

  const recordDynamic = (line: string, local: Map<string, PyValue>) => {
    for (const m of line.matchAll(/(?:\bimportlib\.import_module|\bimport_module|\b__import__)\s*\(/g)) {
      const start = (m.index ?? 0) + m[0].length;
      const argsText = balancedArgs(line, start);
      if (argsText === null) continue;
      const args = splitTopLevel(argsText, ",")
        .map((a) => a.trim())
        .filter(Boolean);
      const named = args.find((a) => /^name\s*=[^=]/.test(a));
      const first = named ? named.replace(/^name\s*=\s*/, "") : args[0];
      if (!first || /^\w+\s*=[^=]/.test(first)) continue;
      const value = evalPython(first, local, file);
      if (value.kind !== "str") continue;
      let name = value.value;
      if (name.startsWith(".")) {
        const pkgNamed = args.find((a) => /^package\s*=[^=]/.test(a));
        const pkgArg = pkgNamed ? pkgNamed.replace(/^package\s*=\s*/, "") : args[1];
        if (!pkgArg) continue;
        const pkg = evalPython(pkgArg, local, file);
        if (pkg.kind !== "str") continue;
        const dots = name.match(/^\.+/)![0].length;
        const base = pkg.value.split(".").filter(Boolean);
        if (dots - 1 >= base.length && dots > 1) continue;
        const kept = base.slice(0, Math.max(0, base.length - (dots - 1)));
        name = [...kept, ...name.slice(dots).split(".").filter(Boolean)].join(".");
      }
      if (/^[\w.]+$/.test(name)) dynamicModules.push(name);
    }
  };

  // Active for-loops whose iterable is a literal list/tuple of strings (or a name bound to one).
  type LoopScope = {
    indent: number;
    name: string;
    values: string[];
    previous: PyValue | undefined;
  };
  const loops: LoopScope[] = [];

  const withLoopValues = (line: string) => {
    if (loops.length === 0) {
      recordDynamic(line, env);
      return;
    }
    let combos: Map<string, string>[] = [new Map()];
    for (const loop of loops) {
      const next: Map<string, string>[] = [];
      for (const combo of combos) {
        for (const value of loop.values) {
          const copy = new Map(combo);
          copy.set(loop.name, value);
          next.push(copy);
        }
      }
      combos = next;
    }
    for (const combo of combos) {
      const local = new Map(env);
      for (const [name, value] of combo) local.set(name, { kind: "str", value });
      recordDynamic(line, local);
    }
  };

  const closeLoops = (indent: number) => {
    while (loops.length > 0 && indent <= loops[loops.length - 1].indent) {
      const done = loops.pop()!;
      // After the loop, Python leaves the variable at its last value.
      if (done.values.length > 0) env.set(done.name, { kind: "str", value: done.values[done.values.length - 1] });
      else if (done.previous) env.set(done.name, done.previous);
      else env.delete(done.name);
    }
  };

  const handleStatement = (statement: string, indent: number) => {
    const line = statement.trim();
    if (!line) return;
    const assign = line.match(/^([A-Za-z_]\w*)\s*(?::\s*[\w.\[\], |]+)?\s*=\s*([^=].*)$/);
    if (assign && !loops.some((loop) => loop.name === assign[1])) {
      env.set(assign[1], evalPython(assign[2], env, file));
    }

    for (const m of line.matchAll(/\bsys\.path\.(append|insert|extend)\s*\(/g)) {
      const start = (m.index ?? 0) + m[0].length;
      const argsText = balancedArgs(line, start);
      if (argsText === null) continue;
      const args = splitTopLevel(argsText, ",")
        .map((a) => a.trim())
        .filter(Boolean);
      const target = m[1] === "insert" ? args[1] : args[0];
      if (target) addDir(evalPython(target, env, file));
    }
    const plusEq = line.match(/\bsys\.path\s*\+=\s*(.+)$/);
    if (plusEq) addDir(evalPython(plusEq[1], env, file));

    withLoopValues(line);

    const forMatch = line.match(/^for\s+([A-Za-z_]\w*)\s+in\s+([\s\S]+?):\s*([\s\S]*)$/);
    if (forMatch) {
      const values = pythonStringItems(evalPython(forMatch[2], env, file));
      if (values.length > 0) {
        loops.push({ indent, name: forMatch[1], values, previous: env.get(forMatch[1]) });
        const body = forMatch[3].trim();
        if (body) {
          for (const part of splitTopLevel(body, ";")) withLoopValues(part.trim());
        }
      }
    }
  };

  for (const statement of pythonStatements(text)) {
    const indent = pythonIndent(statement);
    closeLoops(indent);
    handleStatement(statement, indent);
  }
  return { pathDirs, dynamicModules };
}

function pythonConfigRoots(root: string): string[] {
  const out: string[] = [];
  const add = (value: string) => {
    for (const item of value.replace(/[\[\]"',]/g, " ").split(/\s+/)) {
      if (item) out.push(path.resolve(root, item));
    }
  };
  for (const name of ["pytest.ini", "tox.ini", "setup.cfg"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/^[ \t]*pythonpath[ \t]*=[ \t]*(.*(?:\r?\n[ \t]+\S.*)*)/gm)) add(m[1]);
  }
  const pyproject = path.join(root, "pyproject.toml");
  if (fs.existsSync(pyproject)) {
    const text = fs.readFileSync(pyproject, "utf8");
    for (const m of text.matchAll(/^[ \t]*pythonpath[ \t]*=[ \t]*(\[[^\]]*\]|"[^"]*"|'[^']*')/gm)) add(m[1]);
  }
  return out;
}

function pythonRoots(root: string, analyses: PyAnalysis[]): string[] {
  const roots = [root];
  if (fs.existsSync(path.join(root, "src"))) roots.push(path.join(root, "src"));
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved) && fs.existsSync(resolved)) roots.push(resolved);
  };
  for (const dir of pythonConfigRoots(root)) add(dir);
  for (const analysis of analyses) for (const dir of analysis.pathDirs) add(dir);
  return roots;
}

function resolvePythonModule(roots: string[], parts: string[]): string | null {
  if (parts.length === 0) return null;
  const candidates: string[] = [];
  for (const base of roots) {
    const joined = path.join(base, ...parts);
    candidates.push(joined + ".py", path.join(joined, "__init__.py"));
  }
  return existing(candidates);
}

function pythonPackage(file: string, roots: string[]): string[] {
  let best: string | null = null;
  for (const base of roots) {
    const r = path.relative(base, path.dirname(file));
    if (r.startsWith("..") || path.isAbsolute(r)) continue;
    if (best === null || r.length < best.length) best = r;
  }
  return best ? best.split(path.sep).filter(Boolean) : [];
}

function resolvePythonAlias(
  root: string,
  parts: string[],
  aliases: AliasMap,
): string | null {
  if (parts.length === 0) return null;
  const spec = parts.join("/");
  return resolveAlias(root, spec, aliases, (base) =>
    existing([base + ".py", path.join(base, "__init__.py"), base]),
  );
}

/** Top-level names assigned a statically known string in a Python file. */
function pythonStringConstants(target: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = stripComments(fs.readFileSync(target, "utf8"), "python");
  const env = new Map<string, PyValue>();
  for (const statement of pythonStatements(text)) {
    if (pythonIndent(statement) !== 0) continue;
    const line = statement.trim();
    const assign = line.match(/^([A-Za-z_]\w*)\s*(?::\s*[\w.\[\], |]+)?\s*=\s*([^=].*)$/);
    if (!assign) continue;
    const value = evalPython(assign[2], env, target);
    env.set(assign[1], value);
    if (value.kind === "str") out.set(assign[1], value.value);
    else out.delete(assign[1]);
  }
  return out;
}

/**
 * Names this file imports from other project files that are string constants there.
 * "from pkg.consts import NAME [as N]" binds N; "import pkg.consts [as c]" binds "pkg.consts.NAME" / "c.NAME";
 * "from pkg import consts" binds "consts.NAME" when consts is a project module.
 */
function pythonImportedConstants(
  file: string,
  text: string,
  roots: string[],
  aliases: AliasMap,
): Map<string, PyValue> {
  const seeds = new Map<string, PyValue>();
  const lookup = (parts: string[]) =>
    resolvePythonModule(roots, parts) ?? resolvePythonAlias(roots[0] ?? path.dirname(file), parts, aliases);
  const bindModule = (prefix: string, target: string) => {
    if (path.resolve(target) === path.resolve(file)) return;
    for (const [name, value] of pythonStringConstants(target)) {
      seeds.set(`${prefix}.${name}`, { kind: "str", value });
    }
  };
  const logical = text.replace(/\\\r?\n/g, " ");
  for (const rawLine of logical.split("\n")) {
    const line = rawLine.trim();
    let m = line.match(/^from\s+(\.?[\w.]*)\s+import\s+(.+)$/);
    if (m) {
      const spec = m[1];
      const dots = spec.match(/^\.*/)?.[0].length ?? 0;
      const rest = spec.slice(dots).split(".").filter(Boolean);
      let baseParts: string[];
      if (dots > 0) {
        const pkg = pythonPackage(file, roots);
        if (dots - 1 > pkg.length) continue;
        baseParts = pkg.slice(0, Math.max(0, pkg.length - (dots - 1)));
      } else baseParts = [];
      const moduleParts = [...baseParts, ...rest];
      const moduleTarget =
        resolvePythonModule(roots, moduleParts) ??
        (dots === 0 ? resolvePythonAlias(roots[0] ?? path.dirname(file), moduleParts, aliases) : null);
      const names = m[2]
        .replace(/[()]/g, "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const constants = moduleTarget && path.resolve(moduleTarget) !== path.resolve(file)
        ? pythonStringConstants(moduleTarget)
        : new Map<string, string>();
      for (const item of names) {
        const parts = item.split(/\s+as\s+/).map((p) => p.trim());
        const name = parts[0];
        const local = parts[1] || name;
        if (!/^\w+$/.test(name) || !/^\w+$/.test(local)) continue;
        const constant = constants.get(name);
        if (constant !== undefined) {
          seeds.set(local, { kind: "str", value: constant });
          continue;
        }
        const sub =
          resolvePythonModule(roots, [...moduleParts, name]) ??
          (dots === 0 ? resolvePythonAlias(roots[0] ?? path.dirname(file), [...moduleParts, name], aliases) : null);
        if (sub) bindModule(local, sub);
      }
      continue;
    }
    m = line.match(/^import\s+(.+)$/);
    if (!m) continue;
    for (const item of m[1].split(",")) {
      const parts = item.trim().split(/\s+as\s+/).map((p) => p.trim());
      const name = parts[0];
      if (!/^[\w.]+$/.test(name)) continue;
      const target = lookup(name.split("."));
      if (!target) continue;
      bindModule(parts[1] || name, target);
    }
  }
  return seeds;
}

function pythonEdges(root: string, files: string[], aliases: AliasMap): Edge[] {
  const texts = new Map(
    files.map((file) => [file, stripComments(fs.readFileSync(file, "utf8"), "python")]),
  );
  const analyses = new Map(files.map((file) => [file, analyzePython(file, texts.get(file)!)]));
  const roots = pythonRoots(root, [...analyses.values()]);
  for (const file of files) {
    const seeds = pythonImportedConstants(file, texts.get(file)!, roots, aliases);
    if (seeds.size > 0) analyses.set(file, analyzePython(file, texts.get(file)!, seeds));
  }
  const edges: Edge[] = [];
  for (const file of files) {
    const text = texts.get(file)!;
    const logical = text.replace(/\\\r?\n/g, " ");
    for (const rawLine of logical.split("\n")) {
      const line = rawLine.trim();
      let m = line.match(/^import\s+(.+)$/);
      if (m) {
        for (const item of m[1].split(",")) {
          const name = item.trim().split(/\s+as\s+/)[0].trim();
          if (!/^[\w.]+$/.test(name)) continue;
          const parts = name.split(".");
          const to =
            resolvePythonModule(roots, parts) ?? resolvePythonAlias(root, parts, aliases);
          if (to) edges.push({ from: file, to });
        }
        continue;
      }
      m = line.match(/^from\s+(\.?[\w.]*)\s+import\s+(.+)$/);
      if (!m) continue;
      const spec = m[1];
      const dots = spec.match(/^\.*/)?.[0].length ?? 0;
      const rest = spec.slice(dots).split(".").filter(Boolean);
      let baseParts: string[];
      if (dots > 0) {
        const pkg = pythonPackage(file, roots);
        if (dots - 1 > pkg.length) continue;
        baseParts = pkg.slice(0, Math.max(0, pkg.length - (dots - 1)));
      } else baseParts = [];
      const moduleParts = [...baseParts, ...rest];
      const names = m[2]
        .replace(/[()]/g, "")
        .split(",")
        .map((item) => item.trim().split(/\s+as\s+/)[0].trim())
        .filter((item) => /^\w+$/.test(item));
      const moduleTarget =
        resolvePythonModule(roots, moduleParts) ??
        (dots === 0 ? resolvePythonAlias(root, moduleParts, aliases) : null);
      if (moduleTarget) edges.push({ from: file, to: moduleTarget });
      for (const name of names) {
        const sub =
          resolvePythonModule(roots, [...moduleParts, name]) ??
          (dots === 0 ? resolvePythonAlias(root, [...moduleParts, name], aliases) : null);
        if (sub) edges.push({ from: file, to: sub });
      }
    }
    for (const name of analyses.get(file)!.dynamicModules) {
      const parts = name.split(".").filter(Boolean);
      const to =
        resolvePythonModule(roots, parts) ?? resolvePythonAlias(root, parts, aliases);
      if (to) edges.push({ from: file, to });
    }
  }
  return edges;
}

// ---------- Java ----------
/** Blank string, text-block and char literals so names written inside them are not references. */
function blankJavaLiterals(text: string): string {
  return text.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    (m) => m.replace(/[^\n]/g, " "),
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function javaEdges(root: string, files: string[]): Edge[] {
  const bySuffix = new Map<string, string[]>();
  const byPackageDir = new Map<string, string[]>();
  const byDir = new Map<string, { file: string; name: string }[]>();
  const byFqcn = new Map<string, string[]>();
  for (const file of files) {
    const r = rel(root, file).replace(/\.java$/, "");
    const parts = r.split("/");
    for (let i = 0; i < parts.length; i += 1) {
      const key = parts.slice(i).join("/");
      bySuffix.set(key, [...(bySuffix.get(key) ?? []), file]);
    }
    for (let i = 0; i <= parts.length - 1; i += 1) {
      const key = parts.slice(i, -1).join("/");
      byPackageDir.set(key, [...(byPackageDir.get(key) ?? []), file]);
    }
    const dir = path.dirname(file);
    const name = path.basename(file, ".java");
    byDir.set(dir, [...(byDir.get(dir) ?? []), { file, name }]);
    const declared = stripComments(fs.readFileSync(file, "utf8"), "java").match(
      /^\s*package\s+([\w.]+)\s*;/m,
    );
    if (declared) {
      const fqcn = `${declared[1]}.${name}`;
      byFqcn.set(fqcn, [...(byFqcn.get(fqcn) ?? []), file]);
    }
  }
  const edges: Edge[] = [];
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "java");
    for (const raw of text.split("\n")) {
      const m = raw.trim().match(/^import\s+(static\s+)?([\w.*]+)\s*;/);
      if (!m) continue;
      const name = m[2];
      if (name.endsWith(".*")) {
        const key = name.slice(0, -2).split(".").join("/");
        for (const to of byPackageDir.get(key) ?? []) if (to !== file) edges.push({ from: file, to });
        continue;
      }
      const parts = name.split(".");
      for (let end = parts.length; end >= 1; end -= 1) {
        const hits = bySuffix.get(parts.slice(0, end).join("/"));
        if (hits && hits.length > 0) {
          for (const to of hits) if (to !== file) edges.push({ from: file, to });
          break;
        }
        if (!m[1] && end < parts.length) break;
      }
    }
    const code = blankJavaLiterals(text);
    // Same-package references without an import statement.
    const siblings = byDir.get(path.dirname(file)) ?? [];
    for (const sibling of siblings) {
      if (sibling.file === file) continue;
      const re = new RegExp(`\\b${sibling.name}\\b`);
      if (re.test(code)) edges.push({ from: file, to: sibling.file });
    }
    // Fully qualified references to project types written without an import.
    for (const [fqcn, targets] of byFqcn) {
      const re = new RegExp(`(?<![\\w.$])${escapeRegExp(fqcn)}(?![\\w$])`);
      if (!re.test(code)) continue;
      for (const to of targets) if (to !== file) edges.push({ from: file, to });
    }
  }
  return edges;
}

// ---------- Rust ----------
function rustModuleDir(file: string): string {
  const name = path.basename(file);
  if (name === "mod.rs" || name === "lib.rs" || name === "main.rs") return path.dirname(file);
  return file.replace(/\.rs$/, "");
}

function rustCrateRoots(root: string, files: string[]): string[] {
  return files.filter((file) => {
    const r = rel(root, file);
    return (
      r === "src/lib.rs" ||
      r === "src/main.rs" ||
      r === "lib.rs" ||
      r === "main.rs" ||
      /^src\/bin\/[^/]+\.rs$/.test(r)
    );
  });
}

function resolveRustModule(dir: string, name: string, set: Set<string>): string | null {
  for (const candidate of [path.join(dir, `${name}.rs`), path.join(dir, name, "mod.rs")]) {
    const resolved = path.resolve(candidate);
    if (set.has(resolved)) return resolved;
  }
  return null;
}

function expandRustUse(spec: string): string[] {
  const clean = spec.replace(/\s+/g, "");
  const open = clean.indexOf("{");
  if (open < 0) return [clean];
  const prefix = clean.slice(0, open);
  let depth = 0;
  let end = clean.length;
  for (let i = open; i < clean.length; i += 1) {
    if (clean[i] === "{") depth += 1;
    if (clean[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const inner = clean.slice(open + 1, end);
  const parts: string[] = [];
  let level = 0;
  let current = "";
  for (const ch of inner) {
    if (ch === "{") level += 1;
    if (ch === "}") level -= 1;
    if (ch === "," && level === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  if (current) parts.push(current);
  return parts.flatMap((part) => expandRustUse(prefix + (part === "self" ? "" : part)));
}


/**
 * Files that include!(concat!(env!("OUT_DIR"), "/...")) pull in. The generated file is
 * looked up where cargo puts it (target/**\/build/<pkg>-<hash>/out/...) when the project
 * has been built, and among checked-in sources with the same trailing path. When neither
 * exists the include stays unresolved; nothing is invented.
 */
function rustOutDirIncludes(root: string, files: string[]): string[] {
  const wanted: string[] = [];
  const re = /\binclude!\s*\(\s*concat!\s*\(([\s\S]*?)\)\s*\)/g;
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "rust");
    for (const m of text.matchAll(re)) {
      const parsed = parseRustConcat(m[1]);
      if (parsed && parsed.outDir && parsed.rest.endsWith(".rs")) wanted.push(parsed.rest.replace(/^\/+/, ""));
    }
  }
  if (wanted.length === 0) return [];
  const found: string[] = [];
  const target = path.join(root, "target");
  const generated: string[] = [];
  const walkOut = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === "out" && path.basename(path.dirname(dir)) === "build") {
        for (const f of walkAll(full)) if (f.endsWith(".rs")) generated.push(path.resolve(f));
      } else walkOut(full, depth + 1);
    }
  };
  if (fs.existsSync(target)) walkOut(target, 0);
  const norm = (p: string) => p.split(path.sep).join("/");
  for (const rest of wanted) {
    for (const f of generated) if (norm(f).endsWith("/" + rest) || norm(f).endsWith("/out/" + rest)) found.push(f);
    for (const f of files) if (norm(path.relative(root, f)).endsWith(rest) && !found.includes(f)) found.push(f);
  }
  return [...new Set(found)];
}

function parseRustConcat(args: string): { outDir: boolean; rest: string; literalOnly: boolean } | null {
  const pieces = splitTopLevel(args, ",").map((p) => p.trim()).filter(Boolean);
  let outDir = false;
  let literalOnly = true;
  let rest = "";
  for (const piece of pieces) {
    const lit = piece.match(/^"([^"]*)"$/);
    if (lit) {
      rest += lit[1];
      continue;
    }
    const env = piece.match(/^env!\s*\(\s*"(\w+)"\s*\)$/);
    if (env && env[1] === "OUT_DIR") {
      outDir = true;
      literalOnly = false;
      rest = "";
      continue;
    }
    return null;
  }
  return { outDir, rest, literalOnly };
}

/**
 * What build.rs puts at OUT_DIR/<name>, when the repository says so without building:
 * a copied or include_str! source file, or a literal string written to that file.
 * Only destinations that mention OUT_DIR (directly or through a variable) count.
 */
type RustBuildOutput = { sources: string[]; literals: string[] };

function rustStringLiteral(expr: string): string | null {
  const e = expr.trim();
  const raw = e.match(/^r(#*)"([\s\S]*)"\1$/);
  if (raw) return raw[2];
  const plain = e.match(/^"([\s\S]*)"$/);
  if (!plain) return null;
  return plain[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function rustBuildOutputs(root: string, files: string[]): Map<string, RustBuildOutput> {
  const out = new Map<string, RustBuildOutput>();
  const buildFiles = files.filter((file) => path.basename(file) === "build.rs");
  for (const build of buildFiles) {
    const text = stripComments(fs.readFileSync(build, "utf8"), "rust");
    const outVars = new Set<string>(["OUT_DIR"]);
    for (let pass = 0; pass < 3; pass += 1) {
      for (const m of text.matchAll(/\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=]+)?=\s*([^;]+);/g)) {
        const rhs = m[2];
        if ([...outVars].some((v) => new RegExp(`\\b${v}\\b`).test(rhs))) outVars.add(m[1]);
      }
    }
    const mentionsOut = (expr: string) =>
      [...outVars].some((v) => new RegExp(`\\b${v}\\b`).test(expr));
    const destName = (expr: string): string | null => {
      const e = expr.trim().replace(/^&\s*/, "");
      if (/^\w+$/.test(e)) {
        const assign = [...text.matchAll(new RegExp(`\\blet\\s+(?:mut\\s+)?${e}\\s*(?::[^=]+)?=\\s*([^;]+);`, "g"))];
        if (assign.length !== 1) return null;
        return destName(assign[0][1]);
      }
      if (!mentionsOut(e)) return null;
      const names = [...e.matchAll(/"([^"]+\.rs)"/g)].map((m) => m[1]);
      if (names.length === 0) return null;
      return names[names.length - 1].replace(/^\/+/, "");
    };
    const add = (name: string, kind: keyof RustBuildOutput, value: string) => {
      const entry = out.get(name) ?? { sources: [], literals: [] };
      if (!entry[kind].includes(value)) entry[kind].push(value);
      out.set(name, entry);
    };
    const sourceFile = (spec: string): string | null => {
      for (const base of [path.dirname(build), root]) {
        const candidate = path.resolve(base, spec);
        if (isFile(candidate) && candidate.endsWith(".rs") && insideRoot(root, candidate)) return candidate;
      }
      return null;
    };
    for (const m of text.matchAll(/\b(?:std::|tokio::)?fs::(copy|write)\s*\(/g)) {
      const start = (m.index ?? 0) + m[0].length;
      const argsText = balancedArgs(text, start);
      if (argsText === null) continue;
      const args = splitTopLevel(argsText, ",").map((a) => a.trim());
      if (args.length < 2) continue;
      const from = m[1] === "copy" ? args[0] : null;
      const dest = m[1] === "copy" ? args[1] : args[0];
      const content = m[1] === "write" ? args.slice(1).join(",") : null;
      const name = destName(dest);
      if (!name) continue;
      if (from !== null) {
        const spec = rustStringLiteral(from);
        const source = spec ? sourceFile(spec) : null;
        if (source) add(name, "sources", source);
        continue;
      }
      if (content === null) continue;
      const inc = content.trim().match(/^include_str!\s*\(\s*"([^"]+)"\s*\)$/);
      if (inc) {
        const source = sourceFile(path.relative(path.dirname(build), path.resolve(path.dirname(build), inc[1]))) ?? sourceFile(inc[1]);
        const direct = path.resolve(path.dirname(build), inc[1]);
        if (isFile(direct) && direct.endsWith(".rs")) add(name, "sources", direct);
        else if (source) add(name, "sources", source);
        continue;
      }
      const literal = rustStringLiteral(content);
      if (literal !== null) add(name, "literals", literal);
    }
  }
  return out;
}

function rustEdges(root: string, files: string[]): Edge[] {
  const set = new Set(files.map((file) => path.resolve(file)));
  const crateRoots = rustCrateRoots(root, [...set]);
  const edges: Edge[] = [];
  let buildOutputs: Map<string, RustBuildOutput> | null = null;
  const parentOf = new Map<string, string>();

  for (const file of set) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "rust");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      const inline = raw.match(/^#\[path\s*=\s*"([^"]+)"\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/);
      let prev = "";
      for (let k = i - 1; k >= 0; k -= 1) {
        const candidate = lines[k].trim();
        if (candidate === "" || (candidate.startsWith("#[") && !/^#\[path\s*=/.test(candidate))) continue;
        prev = candidate;
        break;
      }
      const pathAttr = prev.match(/^#\[path\s*=\s*"([^"]+)"\]$/);
      const modDecl = raw.match(/^(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/);
      let to: string | null = null;
      if (inline) {
        const candidate = path.resolve(path.dirname(file), inline[1]);
        if (set.has(candidate)) to = candidate;
      } else if (modDecl && pathAttr) {
        const candidate = path.resolve(path.dirname(file), pathAttr[1]);
        if (set.has(candidate)) to = candidate;
      } else if (modDecl) {
        to = resolveRustModule(rustModuleDir(file), modDecl[1], set);
      }
      if (to) {
        edges.push({ from: file, to });
        parentOf.set(to, file);
      }
      for (const inc of raw.matchAll(/\binclude!\s*\(\s*"([^"]+)"\s*\)/g)) {
        const candidate = path.resolve(path.dirname(file), inc[1]);
        if (set.has(candidate) && candidate !== file) edges.push({ from: file, to: candidate });
      }
      for (const inc of raw.matchAll(/\binclude!\s*\(\s*concat!\s*\((.*?)\)\s*\)/g)) {
        const parsed = parseRustConcat(inc[1]);
        if (!parsed) continue;
        if (parsed.literalOnly) {
          const candidate = path.resolve(path.dirname(file), parsed.rest);
          if (set.has(candidate) && candidate !== file) edges.push({ from: file, to: candidate });
          continue;
        }
        if (!parsed.outDir) continue;
        const rest = parsed.rest.replace(/^\/+/, "");
        let resolved = false;
        for (const candidate of set) {
          const n = candidate.split(path.sep).join("/");
          if (candidate !== file && n.endsWith("/" + rest)) {
            edges.push({ from: file, to: candidate });
            resolved = true;
          }
        }
        if (resolved) continue;
        // Not built and not checked in: see whether build.rs copies or writes this file from known content.
        buildOutputs ??= rustBuildOutputs(root, [...set]);
        const produced = buildOutputs.get(rest);
        if (!produced) continue;
        for (const source of produced.sources) {
          if (set.has(source) && source !== file) edges.push({ from: file, to: source });
        }
        for (const literal of produced.literals) {
          const body = stripComments(literal, "rust");
          for (const inc of body.matchAll(/\binclude!\s*\(\s*"([^"]+)"\s*\)/g)) {
            const candidate = path.resolve(path.dirname(file), inc[1]);
            if (set.has(candidate) && candidate !== file) edges.push({ from: file, to: candidate });
          }
          const names = new Set<string>();
          for (const u of body.matchAll(/\bcrate::(\w+)/g)) names.add(u[1]);
          for (const d of body.matchAll(/(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/g)) names.add(d[1]);
          for (const name of names) {
            const target = resolveRustModule(rustModuleDir(file), name, set);
            if (target && target !== file) edges.push({ from: file, to: target });
            const crate = crateRoots.find((c) => c !== file);
            if (crate) {
              const fromCrate = resolveRustModule(rustModuleDir(crate), name, set);
              if (fromCrate && fromCrate !== file) edges.push({ from: file, to: fromCrate });
            }
          }
        }
      }
    }
  }

  const crateRootOf = (file: string): string | null => {
    let current = file;
    const seen = new Set<string>();
    while (parentOf.has(current) && !seen.has(current)) {
      seen.add(current);
      current = parentOf.get(current)!;
    }
    if (crateRoots.includes(current)) return current;
    return crateRoots[0] ?? null;
  };

  for (const file of set) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "rust");
    const statements = text
      .split("\n")
      .filter((line) => /^(?:pub(?:\([^)]*\))?\s+)?use\s+/.test(line.trim()) && line.includes(";"));
    for (const statement of statements) {
      const spec = statement.replace(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+/, "").replace(/;$/, "");
      for (const item of expandRustUse(spec)) {
        const segments = item
          .split("::")
          .filter(Boolean)
          .map((s) => s.replace(/as\w+$/, ""));
        if (segments.length === 0) continue;
        let dir: string | null = null;
        let index = 0;
        const head = segments[0];
        if (head === "crate") {
          const crate = crateRootOf(file);
          if (!crate) continue;
          dir = rustModuleDir(crate);
          index = 1;
        } else if (head === "self") {
          dir = rustModuleDir(file);
          index = 1;
        } else if (head === "super") {
          let current: string | undefined = file;
          while (segments[index] === "super" && current) {
            current = parentOf.get(current);
            index += 1;
          }
          if (!current) continue;
          dir = rustModuleDir(current);
        } else {
          const crate = crateRootOf(file);
          if (!crate) continue;
          dir = rustModuleDir(crate);
        }
        let target: string | null = null;
        for (; index < segments.length; index += 1) {
          const next = resolveRustModule(dir, segments[index], set);
          if (!next) break;
          target = next;
          dir = rustModuleDir(next);
        }
        if (target && target !== file) edges.push({ from: file, to: target });
      }
    }
  }
  return edges;
}

function loadConfig(root: string): ArchConfig {
  const file = path.join(root, "arch.json");
  if (!fs.existsSync(file))
    throw new Error("arch: 没有 arch.json。先运行 gate init，再按项目架构修改 arch.json。");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`arch: arch.json 不是合法 JSON：${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("arch: arch.json 必须是对象");
  const config = parsed as ArchConfig;
  const layers = config.layers ?? {};
  for (const rule of config.forbid ?? []) {
    if (!rule || typeof rule.from !== "string" || !Array.isArray(rule.to))
      throw new Error("arch: forbid 的每一项都要有 from 和 to 数组");
    for (const name of [rule.from, ...rule.to])
      if (!(name in layers)) throw new Error(`arch: forbid 引用了未定义的层 ${name}`);
  }
  if (config.language && !(config.language in EXT))
    throw new Error(`arch: 不支持的 language ${config.language}，可用 js、python、java、rust`);
  if (config.aliases) {
    if (typeof config.aliases !== "object" || Array.isArray(config.aliases))
      throw new Error("arch: aliases 必须是对象");
    for (const [key, value] of Object.entries(config.aliases))
      if (typeof key !== "string" || typeof value !== "string")
        throw new Error("arch: aliases 的键和值都必须是字符串");
  }
  return config;
}

export function checkArchitecture(root: string): { code: number; output: string } {
  let config: ArchConfig;
  try {
    config = loadConfig(root);
  } catch (error) {
    return { code: 1, output: (error as Error).message };
  }
  jsRootForResolve = path.resolve(root);
  const language = config.language ?? detectLanguage(root);
  if (!language)
    return {
      code: 1,
      output: "arch: 识别不出语言，请在 arch.json 里写 language：js、python、java 或 rust",
    };

  const files = walkAll(root)
    .filter((file) => EXT[language].test(file))
    .map((file) => path.resolve(file));
  if (language === "rust") {
    for (const extra of rustOutDirIncludes(root, files)) if (!files.includes(extra)) files.push(extra);
  }
  const aliases = loadAliases(root, config);
  let edges: Edge[] = [];
  if (language === "js") {
    // Checked-in build output that has no source counterpart stays in the graph when referenced.
    const ctx = loadJsContext(root, aliases);
    for (let round = 0; round < 20; round += 1) {
      edges = jsEdges(root, files, ctx);
      const extra = edges
        .flatMap((edge) => [edge.from, edge.to])
        .filter((file) => !files.includes(file) && isProjectOutputFile(root, file));
      if (extra.length === 0) break;
      for (const file of extra) if (!files.includes(file)) files.push(file);
    }
  } else if (language === "python") edges = pythonEdges(root, files, aliases);
  else if (language === "java") edges = javaEdges(root, files);
  else edges = rustEdges(root, files);
  const set = new Set(files);
  edges = edges.filter(
    (edge) => set.has(edge.from) && set.has(edge.to) && edge.from !== edge.to,
  );

  const layerMatchers = Object.entries(config.layers ?? {}).map(([name, patterns]) => ({
    name,
    patterns: (Array.isArray(patterns) ? patterns : [patterns]).map(globToRegExp),
  }));
  const layersOf = (file: string) => {
    const r = rel(root, file);
    return layerMatchers
      .filter((layer) => layer.patterns.some((p) => p.test(r)))
      .map((l) => l.name);
  };

  const errors: string[] = [];
  const seen = new Set<string>();
  const report = (line: string) => {
    if (!seen.has(line)) {
      seen.add(line);
      errors.push(line);
    }
  };

  for (const edge of edges) {
    const fromLayers = layersOf(edge.from);
    const toLayers = layersOf(edge.to);
    for (const rule of config.forbid ?? []) {
      if (!fromLayers.includes(rule.from)) continue;
      for (const target of rule.to)
        if (toLayers.includes(target))
          report(
            `${rule.from}-must-not-depend-on-${target}: ${rel(root, edge.from)} -> ${rel(root, edge.to)}`,
          );
    }
  }

  if (config.noCircular !== false) {
    const graph = new Map<string, string[]>();
    for (const file of files) graph.set(file, []);
    for (const edge of edges) graph.get(edge.from)!.push(edge.to);
    const color = new Map<string, number>();
    const visit = (node: string) => {
      color.set(node, 1);
      for (const next of graph.get(node) ?? []) {
        if (color.get(next) === 1) report(`no-circular: ${rel(root, node)} -> ${rel(root, next)}`);
        else if (!color.has(next)) visit(next);
      }
      color.set(node, 2);
    };
    for (const file of files) if (!color.has(file)) visit(file);
  }

  if (errors.length > 0) return { code: 1, output: errors.join("\n") };
  return { code: 0, output: `arch: ok (${language}, ${files.length} files)` };
}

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

function loadTsconfigAliases(root: string): AliasMap {
  const out: AliasMap = [];
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      // strip // and /* */ comments commonly found in tsconfig
      raw = raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      const parsed = JSON.parse(raw) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      const baseUrl = parsed.compilerOptions?.baseUrl ?? ".";
      const paths = parsed.compilerOptions?.paths ?? {};
      for (const [key, targets] of Object.entries(paths)) {
        const prefix = key.replace(/\/?\*$/, "");
        const target = (targets[0] ?? "").replace(/\/?\*$/, "");
        if (!prefix || !target) continue;
        out.push({
          prefix,
          target: path.resolve(root, baseUrl, target),
        });
      }
    } catch {
      // ignore unreadable tsconfig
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
const JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

function resolveJsFile(base: string): string | null {
  const swapped = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
  const candidates = [
    base,
    ...JS_EXT.map((ext) => base + ext),
    ...JS_EXT.map((ext) => swapped + ext),
    ...JS_EXT.map((ext) => path.join(base, "index" + ext)),
  ];
  const found = existing(candidates);
  return found && EXT.js.test(found) ? found : null;
}

function resolveJs(fromFile: string, spec: string, aliases: AliasMap, root: string): string | null {
  if (spec.startsWith(".")) {
    return resolveJsFile(path.resolve(path.dirname(fromFile), spec));
  }
  return resolveAlias(root, spec, aliases, resolveJsFile);
}

function jsEdges(root: string, files: string[], aliases: AliasMap): Edge[] {
  const edges: Edge[] = [];
  const re =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"'\n]+)["']/gm;
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "js");
    for (const match of text.matchAll(re)) {
      const to = resolveJs(file, match[1], aliases, root);
      if (to) edges.push({ from: file, to });
    }
  }
  return edges;
}

// ---------- Python ----------
function pythonRoots(root: string, files: string[] = []): string[] {
  const roots = [root];
  if (fs.existsSync(path.join(root, "src"))) roots.push(path.join(root, "src"));
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved) && fs.existsSync(resolved)) roots.push(resolved);
  };
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "python");
    for (const match of text.matchAll(/sys\.path\.(?:append|insert)\(\s*(?:\d+\s*,\s*)?["']([^"']+)["']\s*\)/g)) {
      add(path.resolve(root, match[1]));
      add(path.resolve(path.dirname(file), match[1]));
    }
    for (const match of text.matchAll(/sys\.path\.(?:append|insert)\(\s*(?:\d+\s*,\s*)?os\.path\.join\(\s*os\.path\.dirname\(\s*(?:__file__|os\.path\.abspath\(\s*__file__\s*\))\s*\)\s*,\s*["']([^"']+)["']\s*\)\s*\)/g)) {
      add(path.resolve(path.dirname(file), match[1]));
    }
  }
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

function pythonEdges(root: string, files: string[], aliases: AliasMap): Edge[] {
  const roots = pythonRoots(root, files);
  const edges: Edge[] = [];
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "python");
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
    for (const match of text.matchAll(/(?:importlib\.import_module|import_module|__import__)\(\s*["']([\w.]+)["']/g)) {
      const parts = match[1].split(".").filter(Boolean);
      const to =
        resolvePythonModule(roots, parts) ?? resolvePythonAlias(root, parts, aliases);
      if (to) edges.push({ from: file, to });
    }
  }
  return edges;
}

// ---------- Java ----------
function javaEdges(root: string, files: string[]): Edge[] {
  const bySuffix = new Map<string, string[]>();
  const byPackageDir = new Map<string, string[]>();
  const byDir = new Map<string, { file: string; name: string }[]>();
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
    // Same-package references without an import statement.
    const siblings = byDir.get(path.dirname(file)) ?? [];
    for (const sibling of siblings) {
      if (sibling.file === file) continue;
      const re = new RegExp(`\\b${sibling.name}\\b`);
      if (re.test(text)) edges.push({ from: file, to: sibling.file });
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

function rustEdges(root: string, files: string[]): Edge[] {
  const set = new Set(files.map((file) => path.resolve(file)));
  const crateRoots = rustCrateRoots(root, [...set]);
  const edges: Edge[] = [];
  const parentOf = new Map<string, string>();

  for (const file of set) {
    const text = stripComments(fs.readFileSync(file, "utf8"), "rust");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      const inline = raw.match(/^#\[path\s*=\s*"([^"]+)"\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/);
      const prev = i > 0 ? lines[i - 1].trim() : "";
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
  const language = config.language ?? detectLanguage(root);
  if (!language)
    return {
      code: 1,
      output: "arch: 识别不出语言，请在 arch.json 里写 language：js、python、java 或 rust",
    };

  const files = walkAll(root)
    .filter((file) => EXT[language].test(file))
    .map((file) => path.resolve(file));
  const set = new Set(files);
  const aliases = loadAliases(root, config);
  let edges: Edge[] =
    language === "js"
      ? jsEdges(root, files, aliases)
      : language === "python"
        ? pythonEdges(root, files, aliases)
        : language === "java"
          ? javaEdges(root, files)
          : rustEdges(root, files);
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

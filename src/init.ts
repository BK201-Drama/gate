import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectLanguage, type Language } from "./arch.ts";

export type InitKind = "web" | "mini";

function packageRoot(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function gateVersion(): string {
  return (JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as { version: string }).version;
}

export function gateIsPrivate(): boolean {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as {
    private?: boolean;
  };
  return pkg.private === true;
}


function gitOut(args: string[]): string {
  const result = spawnSync("git", ["-C", packageRoot(), ...args], { encoding: "utf8" });
  if ((result.status ?? 1) !== 0) return "";
  return (result.stdout ?? "").trim();
}

function httpsRepository(url: string): string {
  const ssh = url.match(/^git@github\.com:(.+?)(?:\.git)?$/);
  if (ssh) return `https://github.com/${ssh[1]}.git`;
  return url;
}

function gateSource(): { repository: string; ref: string; commit?: string } | null {
  const repository = httpsRepository(gitOut(["remote", "get-url", "origin"]));
  if (!repository) return null;
  const branch = gitOut(["rev-parse", "--abbrev-ref", "HEAD"]);
  const commit = gitOut(["rev-parse", "HEAD"]);
  const ref = branch && branch !== "HEAD" ? branch : commit;
  if (!ref) return null;
  const source: { repository: string; ref: string; commit?: string } = { repository, ref };
  if (commit) {
    const remoteBranches = gitOut(["branch", "-r", "--contains", commit]);
    if (remoteBranches) source.commit = commit;
  }
  return source;
}

function scriptIsReal(command: string | undefined): boolean {
  return typeof command === "string" && command.trim().length > 0 && !/no test specified/i.test(command);
}

function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function projectFiles(cwd: string, dir = cwd, depth = 0, out: string[] = []): string[] {
  if (depth > 6) return out;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (["node_modules", ".git", ".gate", "target", "dist", "build", ".venv", "venv", "__pycache__"].includes(entry.name))
        continue;
      projectFiles(cwd, path.join(dir, entry.name), depth + 1, out);
    } else if (entry.isFile()) {
      out.push(path.relative(cwd, path.join(dir, entry.name)).split(path.sep).join("/"));
    }
  }
  return out;
}

function detectAcceptance(cwd: string, language: Language): string | null {
  const pkgPath = path.join(cwd, "package.json");
  const pkg = fs.existsSync(pkgPath) ? readJsonFile(pkgPath) : null;
  if (pkg) {
    const scripts = (pkg.scripts ?? {}) as Record<string, string>;
    for (const name of ["e2e", "test:e2e", "test", "test:unit", "unit"]) {
      if (scriptIsReal(scripts[name])) return name === "test" ? "npm test" : `npm run ${name}`;
    }
    const other = Object.keys(scripts).find((name) => /^test:.+/.test(name) && scriptIsReal(scripts[name]));
    if (other) return `npm run ${other}`;
  }
  if (language === "python") {
    const markers = ["pytest.ini", "conftest.py", "tests", "test"];
    if (markers.some((name) => fs.existsSync(path.join(cwd, name)))) return "python -m pytest";
    for (const name of ["pyproject.toml", "tox.ini", "setup.cfg"]) {
      const file = path.join(cwd, name);
      if (fs.existsSync(file) && /pytest/.test(fs.readFileSync(file, "utf8"))) return "python -m pytest";
    }
    const files = projectFiles(cwd);
    if (files.some((file) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(file))) return "python -m unittest discover";
  }
  if (language === "java") {
    if (fs.existsSync(path.join(cwd, "mvnw.cmd")) || fs.existsSync(path.join(cwd, "mvnw")))
      return process.platform === "win32" ? "mvnw.cmd test" : "./mvnw test";
    if (fs.existsSync(path.join(cwd, "pom.xml"))) return "mvn test";
    if (fs.existsSync(path.join(cwd, "gradlew.bat")) || fs.existsSync(path.join(cwd, "gradlew")))
      return process.platform === "win32" ? "gradlew.bat test" : "./gradlew test";
    if (fs.existsSync(path.join(cwd, "build.gradle")) || fs.existsSync(path.join(cwd, "build.gradle.kts")))
      return "gradle test";
  }
  if (language === "rust" && fs.existsSync(path.join(cwd, "Cargo.toml"))) return "cargo test";
  if (language === "js") {
    const files = projectFiles(cwd);
    const base = (file: string) => file.split("/").pop() ?? file;
    if (files.some((file) => /^vitest\.config\./.test(base(file)) || /^vitest\.workspace\./.test(base(file))))
      return "npx --no-install vitest run";
    if (files.some((file) => /^jest\.config\./.test(base(file)))) return "npx --no-install jest";
    if (
      files.some(
        (file) =>
          /\.(test|spec)\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/.test(file) ||
          (/^(tests?|__tests__)\//.test(file) && /\.(mjs|cjs|js|ts|mts|cts)$/.test(file)),
      )
    )
      return "node --test";
  }
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) {
    const file = path.join(cwd, name);
    if (fs.existsSync(file) && /^test\s*:/m.test(fs.readFileSync(file, "utf8"))) return "make test";
  }
  return null;
}

export function initProject(
  cwd: string,
  options: {
    kind: InitKind;
    force: boolean;
    gateBin: string;
    install: boolean;
    language?: Language;
  },
): string[] {
  const written: string[] = [];
  const version = gateVersion();
  const language = options.language ?? detectLanguage(cwd) ?? "js";
  const unpublished = gateIsPrivate();
  const invoke = "node .gate/invoke.mjs";
  const call = (args: string) =>
    unpublished ? `${invoke} ${args}` : `npx --yes gate@${version} ${args}`;

  write(cwd, "arch.json", archJson(language), options.force, written);
  write(cwd, "GATE.md", gateCard(call("arch"), detectAcceptance(cwd, language)), options.force, written);
  write(cwd, ".gate/version", `${version}\n`, true, written);
  write(cwd, ".gate/invoke.mjs", invokeScript(), true, written);
  const source = gateSource();
  if (source) {
    write(cwd, ".gate/source.json", JSON.stringify(source, null, 2) + "\n", true, written);
  }
  if (unpublished) {
    write(cwd, ".gate/home", `${packageRoot()}\n`, true, written);
    written.push("local checker hint (ignored by git; other machines use .gate/source.json)");
  } else if (fs.existsSync(path.join(cwd, ".gate/home"))) {
    fs.unlinkSync(path.join(cwd, ".gate/home"));
    written.push("removed .gate/home (published package uses npx)");
  }
  write(cwd, ".githooks/pre-commit", preCommit(call("hook --arch-only")), options.force, written);
  write(cwd, ".codex/hooks.json", codexHooks(call("hook --harness codex --arch-only")), options.force, written);
  write(cwd, ".claude/settings.json", codexHooks(call("hook --harness claude --arch-only")), options.force, written);
  write(cwd, ".cursor/hooks.json", cursorHooks(call("hook --harness cursor --arch-only")), options.force, written);
  write(cwd, ".agents/skills/gate/SKILL.md", skill(), options.force, written);
  write(cwd, "AGENTS.md", agentsMd(), options.force, written);
  write(cwd, ".github/workflows/gate.yml", workflow(unpublished), options.force, written);

  ensureIgnore(cwd, [
    ".gate/*",
    "!.gate/version",
    "!.gate/invoke.mjs",
    "!.gate/source.json",
    "GATE.report.json",
    "GATE.arch.report.json",
  ]);
  written.push(installGitHook(cwd) ? "git hook" : "git hook skipped");
  written.push(`language ${language}`);
  written.push(`checker gate@${version}`);
  if (options.install && fs.existsSync(path.join(cwd, "package.json"))) {
    const installed = spawnSync("npm", ["install"], { cwd, encoding: "utf8", shell: true });
    written.push(installed.status === 0 ? "npm install" : "npm install failed");
  }
  return written;
}

function installGitHook(cwd: string): boolean {
  const src = path.join(cwd, ".githooks", "pre-commit");
  if (!fs.existsSync(src)) return false;
  let gitDir = path.join(cwd, ".git");
  if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
    const text = fs.readFileSync(gitDir, "utf8");
    const found = text.match(/^gitdir:\s*(.+)$/m);
    if (found) gitDir = path.resolve(cwd, found[1].trim());
  }
  if (!fs.existsSync(gitDir)) return false;
  const destDir = path.join(gitDir, "hooks");
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "pre-commit");
  fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, 0o755);
  } catch {
    // Windows may not keep the executable bit.
  }
  return true;
}

function ensureIgnore(cwd: string, lines: string[]): void {
  const target = path.join(cwd, ".gitignore");
  let current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  // Old installs ignored the whole .gate directory, which would hide the version pin.
  current = current.replace(/^\.gate\/\r?$/m, "");
  const present = new Set(current.split(/\r?\n/));
  const missing = lines.filter((line) => !present.has(line));
  if (missing.length === 0 && current === (fs.existsSync(target) ? fs.readFileSync(target, "utf8") : ""))
    return;
  const prefix = current.length === 0 || current.endsWith("\n") ? current : `${current}\n`;
  fs.writeFileSync(target, `${prefix}${missing.join("\n")}\n`);
}

function write(
  cwd: string,
  relative: string,
  contents: string,
  force: boolean,
  written: string[],
): void {
  const target = path.join(cwd, relative);
  if (fs.existsSync(target) && !force) {
    written.push(`skip ${relative}`);
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  written.push(`write ${relative}`);
}

function archJson(language: Language): string {
  const roots: Record<Language, string> = {
    js: "src",
    python: "src",
    java: "src/main/java",
    rust: "src",
  };
  const base = roots[language];
  return (
    JSON.stringify(
      {
        language,
        layers: {
          domain: `${base}/**/domain/**`,
          application: `${base}/**/application/**`,
        },
        forbid: [{ from: "domain", to: ["application"] }],
        noCircular: true,
      },
      null,
      2,
    ) + "\n"
  );
}

function gateCard(archCommand: string, acceptance: string | null): string {
  const acceptanceLine =
    acceptance ??
    "node -e \"console.error('gate: 请把 GATE.md 的 acceptance 换成这个项目的验收命令'); process.exit(1)\"";
  return `---
status: approved
acceptance:
  - ${acceptanceLine}
architecture:
  - ${archCommand}
max_attempts: 3
attempts: 0
---

# 检查命令

这里只登记长期检查，不写本次需求。架构规则在 arch.json。
`;
}

function invokeScript(): string {
  return `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const version = fs.readFileSync(path.join(here, "version"), "utf8").trim();
const args = process.argv.slice(2);

function binOf(home) {
  if (!home) return null;
  const bin = path.join(home, "bin", "gate.js");
  return fs.existsSync(bin) ? bin : null;
}

function runBin(bin) {
  const result = spawnSync(process.execPath, [bin, ...args], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

const fromEnv = binOf(process.env.GATE_HOME);
if (fromEnv) runBin(fromEnv);

const homeFile = path.join(here, "home");
if (fs.existsSync(homeFile)) {
  const local = binOf(fs.readFileSync(homeFile, "utf8").trim());
  if (local) runBin(local);
}

const sourceFile = path.join(here, "source.json");
if (fs.existsSync(sourceFile)) {
  const source = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
  const key = String(source.commit || source.ref || version).replace(/[^A-Za-z0-9._-]/g, "_");
  const cacheRoot = path.join(os.homedir(), ".cache", "gate", "checkers");
  const cache = path.join(cacheRoot, key);
  let bin = binOf(cache);
  if (bin && !source.commit && source.ref && source.ref !== "HEAD") {
    const fetched = spawnSync("git", ["-C", cache, "fetch", "--depth", "1", "origin", source.ref], { encoding: "utf8" });
    if ((fetched.status ?? 1) === 0)
      spawnSync("git", ["-C", cache, "reset", "--hard", "FETCH_HEAD"], { encoding: "utf8" });
    bin = binOf(cache);
  }
  if (!bin) {
    fs.mkdirSync(cacheRoot, { recursive: true });
    const tmp = cache + ".tmp-" + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    const cloneArgs = ["clone", "--depth", "1"];
    if (source.ref && source.ref !== "HEAD") cloneArgs.push("--branch", source.ref);
    cloneArgs.push(source.repository, tmp);
    const cloned = spawnSync("git", cloneArgs, { encoding: "utf8" });
    if ((cloned.status ?? 1) !== 0) {
      console.error("gate: 无法获取检查器 " + source.repository + "\\n" + (cloned.stderr || cloned.stdout || ""));
      process.exit(2);
    }
    if (source.commit) {
      let checked = spawnSync("git", ["-C", tmp, "checkout", "--quiet", source.commit], { encoding: "utf8" });
      if ((checked.status ?? 1) !== 0) {
        spawnSync("git", ["-C", tmp, "fetch", "--depth", "1", "origin", source.commit], { encoding: "utf8" });
        checked = spawnSync("git", ["-C", tmp, "checkout", "--quiet", source.commit], { encoding: "utf8" });
      }
      if ((checked.status ?? 1) !== 0) {
        console.error("gate: 远程没有提交 " + source.commit + "，改用 " + source.ref);
      }
    }
    fs.rmSync(cache, { recursive: true, force: true });
    fs.renameSync(tmp, cache);
    bin = binOf(cache);
  }
  if (!bin) {
    console.error("gate: 取到的检查器里没有 bin/gate.js");
    process.exit(2);
  }
  runBin(bin);
}

const result = spawnSync("npx", ["--yes", "gate@" + version, ...args], {
  stdio: "inherit",
  shell: true,
  env: process.env,
});
process.exit(result.status ?? 1);
`;
}

function preCommit(command: string): string {
  return `#!/bin/sh
${command}
exit $?
`;
}

function codexHooks(command: string): string {
  return JSON.stringify(
    {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command, timeout: 600 }] }],
      },
    },
    null,
    2,
  ) + "\n";
}

function cursorHooks(command: string): string {
  return JSON.stringify(
    {
      version: 1,
      hooks: { stop: [{ command, timeout: 600, loop_limit: 3 }] },
    },
    null,
    2,
  ) + "\n";
}

function skill(): string {
  return `---
name: gate
description: gate 检查失败后，按返回的原文修改代码。
---

停止钩子只跑架构检查。架构是否合格由 \`gate arch\` 按 \`arch.json\` 判定，不要自己通读仓库来判断架构。

失败结果回到会话时，按原文修改代码，然后停。不要放宽 \`arch.json\`，不要删掉 \`GATE.md\` 里的命令。最多 3 轮。第 3 轮仍失败，把报告留给人。

通过时不会有后续文字，不要再解释。
`;
}

function agentsMd(): string {
  return `# gate

这个仓库用 gate 做检查。架构规则写在 \`arch.json\`，由 \`gate arch\` 判定。

一轮结束时的停止钩子只查架构。通过时没有后续文字。失败时按返回原文改代码，不要改规则放水，最多 3 轮。

完整测试和验收不在每次停止时运行。改动完成后，在功能分支上提交，运行 \`gate ship\` 推送该分支，然后开 PR。不要直接推送 main。PR 打开时由 Codex 审查一次。
`;
}

function workflow(unpublished: boolean): string {
  const run = unpublished
    ? "node .gate/invoke.mjs hook"
    : "npx --yes gate@" + gateVersion() + " hook";
  return `name: gate
on:
  pull_request:
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: ${run}
`;
}

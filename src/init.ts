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
  write(cwd, "GATE.md", gateCard(call("arch")), options.force, written);
  write(cwd, ".gate/version", `${version}\n`, true, written);
  write(cwd, ".gate/invoke.mjs", invokeScript(), true, written);
  if (unpublished) {
    write(cwd, ".gate/home", `${packageRoot()}\n`, true, written);
    written.push("local checker (package is private; not on npm yet)");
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
  if (unpublished) {
    written.push("skip .github/workflows/gate.yml until gate is published");
  } else {
    write(cwd, ".github/workflows/gate.yml", workflow(version), options.force, written);
  }

  ensureIgnore(cwd, [
    ".gate/*",
    "!.gate/version",
    "!.gate/invoke.mjs",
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

function gateCard(archCommand: string): string {
  return `---
status: approved
acceptance:
  - node -e "console.error('gate: 请把 GATE.md 的 acceptance 换成这个项目的验收命令'); process.exit(1)"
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
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const version = fs.readFileSync(path.join(here, "version"), "utf8").trim();
const homeFile = path.join(here, "home");
const args = process.argv.slice(2);
let result;
if (fs.existsSync(homeFile)) {
  const home = fs.readFileSync(homeFile, "utf8").trim();
  const bin = path.join(home, "bin", "gate.js");
  if (!fs.existsSync(bin)) {
    console.error(\`gate: .gate/home 指向的检查器不存在：\${bin}\\n请在本机重新运行 gate init，或发布 gate 后删掉 .gate/home。\`);
    process.exit(2);
  }
  result = spawnSync(process.execPath, [bin, ...args], { stdio: "inherit" });
} else {
  result = spawnSync("npx", ["--yes", \`gate@\${version}\`, ...args], {
    stdio: "inherit",
    shell: true,
    env: process.env,
  });
}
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

function workflow(version: string): string {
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
      - run: npx --yes gate@${version} hook
`;
}

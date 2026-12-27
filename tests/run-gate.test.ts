import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const template = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../templates/run-gate.mjs",
);

const author = {
  GIT_AUTHOR_NAME: "gate",
  GIT_AUTHOR_EMAIL: "gate@local",
  GIT_COMMITTER_NAME: "gate",
  GIT_COMMITTER_EMAIL: "gate@local",
};

function runNode(dir: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...author, ...extra },
    input: args.includes("--harness") ? '{"status":"completed"}' : undefined,
  });
}

function project(acceptance: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-gate-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(template, path.join(dir, "scripts", "run-gate.mjs"));
  fs.writeFileSync(
    path.join(dir, "GATE.md"),
    `---
status: approved
acceptance:
  - ${acceptance}
architecture:
  - node -e "process.exit(0)"
max_attempts: 3
attempts: 0
---
`,
  );
  spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  return dir;
}

test("plain run writes a passing report and does not commit", () => {
  const dir = project('node -e "process.exit(0)"');
  const result = runNode(dir, ["scripts/run-gate.mjs"]);
  assert.equal(result.status, 0);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
  assert.notEqual(head.status, 0);
  const report = JSON.parse(
    fs.readFileSync(path.join(dir, "GATE.report.json"), "utf8"),
  );
  assert.equal(report.passed, true);
  assert.equal(report.architecture[0].exitCode, 0);
  assert.equal(report.acceptance[0].exitCode, 0);
});

test("failure exits 1", () => {
  const dir = project('node -e "process.exit(1)"');
  const result = runNode(dir, ["scripts/run-gate.mjs"]);
  assert.equal(result.status, 1);
  const report = JSON.parse(
    fs.readFileSync(path.join(dir, "GATE.report.json"), "utf8"),
  );
  assert.equal(report.passed, false);
});

test("cursor harness does not repeat a tree it already checked", () => {
  const dir = project('node -e "process.exit(0)"');
  const once = runNode(dir, ["scripts/run-gate.mjs", "--harness", "cursor"]);
  assert.equal(once.status, 0);
  assert.equal(once.stdout.trim(), "{}");
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
  assert.notEqual(head.status, 0, "hooks must not commit without --publish");
  fs.rmSync(path.join(dir, "GATE.report.json"));
  const twice = runNode(dir, ["scripts/run-gate.mjs", "--harness", "cursor"]);
  assert.equal(twice.stdout.trim(), "{}");
  assert.equal(fs.existsSync(path.join(dir, "GATE.report.json")), false);
});

test("publish commits only after the full gate passes", () => {
  const publish = ["scripts/run-gate.mjs", "--harness", "cursor", "--publish"];
  const subject = (dir: string) =>
    spawnSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" });
  const passing = project('node -e "process.exit(0)"');
  runNode(passing, [...publish, "--arch-only"]);
  assert.notEqual(subject(passing).status, 0);
  runNode(passing, publish);
  assert.match(subject(passing).stdout, /passed arch and e2e/);
  const failing = project('node -e "process.exit(1)"');
  runNode(failing, publish);
  assert.notEqual(subject(failing).status, 0);
});

test("arch-only skips acceptance and keeps its own report", () => {
  const dir = project('node -e "process.exit(1)"');
  const result = runNode(dir, ["scripts/run-gate.mjs", "--arch-only"]);
  assert.equal(result.status, 0);
  const report = JSON.parse(
    fs.readFileSync(path.join(dir, "GATE.arch.report.json"), "utf8"),
  );
  assert.equal(report.archOnly, true);
  assert.equal(fs.existsSync(path.join(dir, "GATE.report.json")), false);
});

test("hook templates run the fast tier and never publish", () => {
  const templates = path.dirname(template);
  for (const name of [
    "claude-settings.json",
    "codex-hooks.json",
    "cursor-hooks.json",
    "pre-commit",
  ]) {
    const text = fs.readFileSync(path.join(templates, name), "utf8");
    assert.match(text, /--arch-only/, name);
    assert.doesNotMatch(text, /--publish/, name);
  }
});

test("editing an already changed file is checked again", () => {
  const dir = project("node check.mjs");
  fs.writeFileSync(
    path.join(dir, "check.mjs"),
    'import fs from "node:fs";\nprocess.exit(fs.readFileSync("code.txt", "utf8") === "good" ? 0 : 1);\n',
  );
  const stop = (code: string) => {
    fs.writeFileSync(path.join(dir, "code.txt"), code);
    return runNode(dir, ["scripts/run-gate.mjs", "--harness", "cursor"]).stdout;
  };
  assert.match(stop("bad"), /attempts=1/);
  assert.match(stop("worse"), /attempts=2/);
  assert.equal(stop("good").trim(), "{}");
  const report = JSON.parse(
    fs.readFileSync(path.join(dir, "GATE.report.json"), "utf8"),
  );
  assert.equal(report.passed, true);
});

test("an unchanged failure goes quiet after three strikes", () => {
  const dir = project('node -e "process.exit(1)"');
  const stop = () =>
    runNode(dir, ["scripts/run-gate.mjs", "--harness", "cursor"]).stdout;
  assert.match(stop(), /attempts=1/);
  assert.match(stop(), /attempts=2/);
  assert.match(stop(), /已失败 3 次/);
  assert.equal(stop().trim(), "{}");
});

test("publish leaves secret files unstaged", () => {
  const dir = project('node -e "process.exit(0)"');
  fs.writeFileSync(path.join(dir, ".env"), "TOKEN=nope\n");
  fs.writeFileSync(path.join(dir, "note.txt"), "ok\n");
  const result = runNode(dir, [
    "scripts/run-gate.mjs",
    "--harness",
    "cursor",
    "--publish",
  ]);
  assert.match(result.stdout, /未纳入提交：\.env/);
  const files = spawnSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" });
  assert.match(files.stdout, /note\.txt/);
  assert.doesNotMatch(files.stdout, /(^|\n)\.env(\n|$)/);
});

test("a nested commit does not run the checks again", () => {
  const dir = project('node -e "process.exit(1)"');
  const result = runNode(dir, ["scripts/run-gate.mjs"], { GATE_CHECKED: "1" });
  assert.equal(result.status, 0);
  assert.equal(fs.existsSync(path.join(dir, "GATE.report.json")), false);
});

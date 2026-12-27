import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const templates = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../templates",
);
const pass = { verdict: "pass", summary: "ok", findings: [] };
const finding = { file: "a.txt", line: 1, problem: "loses data", fix: "keep it" };
const block = {
  verdict: "block",
  summary: "bad",
  findings: [{ severity: "blocking", ...finding }],
};

function project() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ship-"));
  const dir = path.join(base, "app");
  const remote = path.join(base, "remote.git");
  const bin = path.join(base, "bin");
  for (const item of [path.join(dir, "scripts"), bin])
    fs.mkdirSync(item, { recursive: true });

  // A stand-in reviewer: counts calls and replays reply.json.
  const fake = path.join(bin, "fake.mjs");
  fs.writeFileSync(
    fake,
    `import fs from "node:fs";
import path from "node:path";
const here = ${JSON.stringify(bin)};
fs.appendFileSync(path.join(here, "calls"), "x");
fs.writeFileSync(path.join(here, "prompt"), fs.readFileSync(0, "utf8"));
const reply = path.join(here, "reply.json");
if (!fs.existsSync(reply)) process.exit(1);
const out = process.argv[process.argv.indexOf("--output-last-message") + 1];
fs.copyFileSync(reply, out);
const edit = path.join(here, "edit");
if (fs.existsSync(edit)) fs.writeFileSync("a.txt", "changed during review");
`,
  );
  fs.writeFileSync(path.join(bin, "codex.cmd"), `@node "${fake}" %*\r\n`);
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec node "${fake}" "$@"\n`, { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("GIT_") && key.toUpperCase() !== "PATH") env[key] = value;
  env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
  const write = (file: string, text: string) =>
    fs.writeFileSync(path.join(dir, file), text);
  const commit = (file: string, text: string) => {
    write(file, text);
    git("add", "-A");
    git("commit", "-q", "-m", `change ${file}`);
  };

  for (const name of ["run-gate.mjs", "ship.mjs"])
    fs.copyFileSync(path.join(templates, name), path.join(dir, "scripts", name));
  write(".gitignore", ".gate/\nGATE*.report.json\n");
  write(
    "GATE.md",
    '---\nacceptance:\n  - node check.mjs\narchitecture:\n  - node -e "process.exit(0)"\n---\n',
  );
  write(
    "check.mjs",
    'import fs from "node:fs";\nprocess.exit(fs.readFileSync("a.txt", "utf8").includes("broken") ? 1 : 0);\n',
  );
  spawnSync("git", ["init", "-q", "--bare", remote], { env });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", remote);
  commit("a.txt", "v0");
  git("push", "-q", "-u", "origin", "main");

  return {
    git,
    write,
    commit,
    reply: (value: unknown) =>
      fs.writeFileSync(path.join(bin, "reply.json"), JSON.stringify(value)),
    editDuringReview: () => fs.writeFileSync(path.join(bin, "edit"), ""),
    calls: () => {
      const file = path.join(bin, "calls");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").length : 0;
    },
    ship: (...args: string[]) => {
      const result = spawnSync(process.execPath, ["scripts/ship.mjs", ...args], {
        cwd: dir,
        encoding: "utf8",
        // Codex on Windows leaves git config variables without their values.
        // GATE_CHECKED must not let ship skip its own gate run.
        env: {
          ...env,
          GATE_CHECKED: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
        },
      });
      return { code: result.status, text: `${result.stdout}${result.stderr}` };
    },
    pushed: () =>
      git("rev-parse", "HEAD").stdout ===
      spawnSync("git", ["rev-parse", "main"], { cwd: remote, encoding: "utf8", env }).stdout,
  };
}

test("a passing review pushes the reviewed commit", () => {
  const p = project();
  p.commit("a.txt", "v1");
  p.reply(pass);
  assert.equal(p.ship("--dry-run").code, 0);
  assert.equal(p.pushed(), false);
  const result = p.ship();
  assert.equal(result.code, 0, result.text);
  assert.equal(p.pushed(), true);
  assert.equal(p.calls(), 1, "the same commit is not reviewed twice");
  assert.match(p.ship().text, /没有需要推送/);
});

test("a blocked review does not push until the fix passes", () => {
  const p = project();
  p.commit("a.txt", "v1");
  p.reply(block);
  const first = p.ship();
  assert.equal(first.code, 1);
  assert.match(first.text, /loses data/);
  assert.equal(p.ship().code, 1);
  assert.equal(p.calls(), 1);
  p.commit("a.txt", "v2");
  p.reply(pass);
  assert.equal(p.ship().code, 0);
  assert.equal(p.pushed(), true);
});

test("a blocking finding wins over a pass verdict", () => {
  const p = project();
  p.commit("a.txt", "v1");
  p.reply({ ...block, verdict: "pass" });
  assert.equal(p.ship().code, 1);
  assert.equal(p.pushed(), false);
});

test("three blocked rounds hand the decision to the user", () => {
  const p = project();
  p.reply(block);
  for (const text of ["v1", "v2", "v3"]) {
    p.commit("a.txt", text);
    assert.equal(p.ship().code, 1);
  }
  p.commit("a.txt", "v4");
  p.reply(pass);
  assert.equal(p.ship().code, 2);
  assert.equal(p.calls(), 3);
  assert.equal(p.ship("--again").code, 0);
  assert.equal(p.pushed(), true);
});

test("a crashed or unreadable review never pushes", () => {
  const p = project();
  p.commit("a.txt", "v1");
  assert.equal(p.ship().code, 2);
  p.reply({ verdict: "looks fine" });
  assert.equal(p.ship().code, 2);
  assert.equal(p.pushed(), false);
});

test("a failing gate stops before the review", () => {
  const p = project();
  p.reply(pass);
  p.commit("a.txt", "broken");
  assert.equal(p.ship().code, 1);
  assert.equal(p.calls(), 0);
  assert.equal(p.pushed(), false);
});

test("a project without GATE.md is never pushed", () => {
  const p = project();
  p.reply(pass);
  p.git("rm", "-q", "GATE.md");
  p.commit("a.txt", "v1");
  assert.equal(p.ship().code, 2);
  assert.equal(p.calls(), 0);
  assert.equal(p.pushed(), false);
});

test("secrets stop the push even when a later commit removes them", () => {
  const p = project();
  p.reply(pass);
  const token = `ghp_${"a1B2".repeat(9)}`;
  p.commit("a.txt", token);
  p.commit("a.txt", "clean");
  const result = p.ship();
  assert.equal(result.code, 1);
  assert.match(result.text, /a\.txt/);
  assert.ok(!result.text.includes(token), "the secret itself is not printed");
  assert.equal(p.calls(), 0);
  const q = project();
  q.reply(pass);
  q.commit(".env", "A=1\n");
  assert.equal(q.ship().code, 1);
});

test("uncommitted work and edits during review are not pushed", () => {
  const p = project();
  p.reply(pass);
  p.commit("a.txt", "v1");
  p.write("a.txt", "v2");
  assert.equal(p.ship().code, 2);
  assert.equal(p.calls(), 0);
  p.commit("a.txt", "v2");
  p.editDuringReview();
  assert.equal(p.ship().code, 2);
  assert.equal(p.pushed(), false);
});

test("a diverged remote is refused, never forced", () => {
  const p = project();
  p.reply(pass);
  p.commit("a.txt", "theirs");
  p.git("push", "-q", "origin", "main");
  p.git("reset", "-q", "--hard", "HEAD~1");
  p.commit("a.txt", "ours");
  assert.equal(p.ship().code, 2);
  assert.equal(p.calls(), 0);
  assert.equal(p.pushed(), false);
});

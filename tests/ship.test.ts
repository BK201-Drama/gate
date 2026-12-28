import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const gateBin = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../bin/gate.js",
);

function project() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ship-"));
  const dir = path.join(base, "app");
  const remote = path.join(base, "remote.git");
  fs.mkdirSync(dir, { recursive: true });

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("GIT_")) env[key] = value;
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

  write(".gitignore", ".gate/*\n!.gate/version\nGATE*.report.json\n");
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
  git("checkout", "-q", "-b", "feature");

  return {
    dir,
    git,
    write,
    commit,
    ship: (...args: string[]) => {
      const result = spawnSync(process.execPath, [gateBin, "ship", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...env,
          GATE_CHECKED: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
        },
      });
      return { code: result.status, text: `${result.stdout}${result.stderr}` };
    },
    remoteHas: (branch: string, rev: string) =>
      spawnSync("git", ["rev-parse", branch], { cwd: remote, encoding: "utf8", env }).stdout.trim() === rev,
    head: () => git("rev-parse", "HEAD").stdout.trim(),
  };
}

test("ship pushes the feature branch after gate and secret scan", () => {
  const p = project();
  p.commit("a.txt", "v1");
  assert.equal(p.ship("--dry-run").code, 0);
  assert.equal(p.remoteHas("feature", p.head()), false);
  const result = p.ship();
  assert.equal(result.code, 0, result.text);
  assert.equal(p.remoteHas("feature", p.head()), true);
  assert.match(result.text, /PR/);
  assert.doesNotMatch(result.text, /AI 审查/);
});

test("ship refuses to push main", () => {
  const p = project();
  p.git("checkout", "-q", "main");
  p.commit("a.txt", "v1");
  const result = p.ship();
  assert.equal(result.code, 2);
  assert.match(result.text, /不要直接推送 main/);
  assert.equal(p.remoteHas("main", p.head()), false);
});

test("a failing gate stops the push", () => {
  const p = project();
  p.commit("a.txt", "broken");
  const result = p.ship();
  assert.equal(result.code, 1, result.text);
  assert.equal(p.remoteHas("feature", p.head()), false);
});

test("a project without GATE.md is never pushed", () => {
  const p = project();
  p.git("rm", "-q", "GATE.md");
  p.commit("a.txt", "v1");
  assert.equal(p.ship().code, 2);
  assert.equal(p.remoteHas("feature", p.head()), false);
});

test("secrets stop the push even when a later commit removes them", () => {
  const p = project();
  const token = `ghp_${"a1B2".repeat(9)}`;
  p.commit("a.txt", token);
  p.commit("a.txt", "clean");
  const result = p.ship();
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /a\.txt/);
  assert.ok(!result.text.includes(token), "the secret itself is not printed");
  const q = project();
  q.commit(".env", "A=1\n");
  assert.equal(q.ship().code, 1);
});

test("uncommitted work is not pushed", () => {
  const p = project();
  p.commit("a.txt", "v1");
  p.write("a.txt", "v2");
  assert.equal(p.ship().code, 2);
  assert.equal(p.remoteHas("feature", p.head()), false);
});

test("a diverged remote is refused, never forced", () => {
  const p = project();
  p.commit("a.txt", "theirs");
  p.git("push", "-q", "origin", "feature");
  p.git("reset", "-q", "--hard", "HEAD~1");
  p.commit("a.txt", "ours");
  assert.equal(p.ship().code, 2);
  assert.equal(p.remoteHas("feature", p.head()), false);
});

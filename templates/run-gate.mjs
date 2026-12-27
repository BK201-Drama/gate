import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const harnessFlag = process.argv.indexOf("--harness");
const harness = harnessFlag >= 0 ? process.argv[harnessFlag + 1] : "";
const archOnly = process.argv.includes("--arch-only");

if (process.env.GATE_CHECKED === "1") process.exit(0);

// Codex injects git config with empty values; Windows drops those variables and
// every git command then fails. The injected settings are not needed here.
for (let i = 0; i < Number(process.env.GIT_CONFIG_COUNT ?? 0); i += 1)
  if (process.env[`GIT_CONFIG_VALUE_${i}`] === undefined)
    delete process.env.GIT_CONFIG_COUNT;

function emit(followup, exitCode = 0) {
  if (!harness) {
    const stream = exitCode === 0 ? process.stdout : process.stderr;
    if (followup) stream.write(`${followup}\n`);
    process.exit(exitCode);
  }
  if (!followup) {
    process.stdout.write("{}\n");
    process.exit(0);
  }
  if (harness === "cursor") {
    process.stdout.write(`${JSON.stringify({ followup_message: followup })}\n`);
  } else {
    process.stdout.write(
      `${JSON.stringify({ decision: "block", reason: followup })}\n`,
    );
  }
  process.exit(0);
}

function loadCommands() {
  const file = path.join(root, "GATE.md");
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { architecture: [], acceptance: [] };
  const close = text.indexOf("\n---", 3);
  const yaml = close < 0 ? "" : text.slice(4, close);
  const architecture = [];
  const acceptance = [];
  let list = null;
  for (const line of yaml.split("\n")) {
    if (!line.trim()) continue;
    const item = line.match(/^  - (.*)$/);
    if (item) {
      if (list) list.push(item[1]);
      continue;
    }
    const key = line.match(/^([a-z_]+):/);
    if (!key) continue;
    if (key[1] === "architecture") list = architecture;
    else if (key[1] === "acceptance") list = acceptance;
    else list = null;
  }
  return { architecture, acceptance };
}

// Identity of what gets checked: HEAD plus the bytes of every changed file.
// Status lines alone stay the same when an already modified file is edited again.
function fingerprint() {
  const status = git([
    "status",
    "--porcelain",
    "-z",
    "--no-renames",
    "--untracked-files=all",
  ]);
  if ((status.status ?? 1) !== 0) return null;
  const hash = createHash("sha256");
  hash.update(git(["rev-parse", "--verify", "-q", "HEAD"]).stdout ?? "");
  for (const entry of (status.stdout ?? "").split("\0")) {
    const file = entry.slice(3);
    if (
      !file ||
      file.includes(".gate/") ||
      file.endsWith("GATE.report.json") ||
      file.endsWith("GATE.arch.report.json")
    )
      continue;
    let content = "absent";
    try {
      content = createHash("sha256")
        .update(fs.readFileSync(path.join(root, file)))
        .digest("hex");
    } catch {
      // Deleted files and nested repositories have no bytes to read.
    }
    hash.update(`\0${entry}\0${content}`);
  }
  return hash.digest("hex");
}

function stampPath() {
  return path.join(root, ".gate", archOnly ? "stamp-arch.json" : "stamp.json");
}

function readStamp() {
  try {
    return JSON.parse(fs.readFileSync(stampPath(), "utf8"));
  } catch {
    return null;
  }
}

function writeStamp(stamp) {
  fs.mkdirSync(path.dirname(stampPath()), { recursive: true });
  fs.writeFileSync(stampPath(), `${JSON.stringify(stamp)}\n`);
}

function git(args, env = process.env) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", env });
}

function run(command) {
  const result = spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    maxBuffer: 10_000_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-8000);
  return { command, exitCode: result.status ?? 1, output };
}

async function readInput() {
  if (!harness || process.stdin.isTTY) return {};
  const raw = await new Response(process.stdin).text();
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const input = await readInput();
if (harness === "cursor" && input.status && input.status !== "completed")
  emit("");

const card = loadCommands();
if (!card) emit("");
if (card.architecture.length === 0 || card.acceptance.length === 0) {
  emit(
    "gate 被拒绝：GATE.md 的 architecture 和 acceptance 都不能空。不要改代码，把这句话告诉用户。",
    2,
  );
}

const before = fingerprint();
const stamp = readStamp();
// A failed tree is checked again until its third strike has been reported;
// after that, stay quiet until the content changes.
if (
  harness &&
  before !== null &&
  stamp?.fingerprint === before &&
  (stamp.passed || stamp.strikes >= 3)
)
  emit("");

const architecture = card.architecture.map(run);
// Fast tier: the stop hook gates architecture only. Acceptance (e2e) belongs to
// the full tier — `gate check`, CI, or an explicit `npm run gate`.
const acceptance = archOnly ? [] : card.acceptance.map(run);
const passed = [...architecture, ...acceptance].every(
  (step) => step.exitCode === 0,
);
const strikes = passed ? 0 : (stamp?.strikes ?? 0) + 1;
const report = archOnly
  ? { passed, attempts: strikes, archOnly: true, architecture }
  : { passed, attempts: strikes, architecture, acceptance };
fs.writeFileSync(
  path.join(root, archOnly ? "GATE.arch.report.json" : "GATE.report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
// Stamp the tree that was checked, so edits made during the run are not skipped.
writeStamp({ fingerprint: before, strikes, passed });

const failed = [...architecture, ...acceptance].filter(
  (step) => step.exitCode !== 0,
);
const summary = [
  `passed=${passed} attempts=${strikes}`,
  ...[...architecture, ...acceptance].map(
    (step) =>
      `${step.exitCode === 0 ? "通过" : "失败"} ${step.command} 退出码 ${step.exitCode}`,
  ),
].join("\n");

if (passed) emit("");
if (strikes >= 3) {
  emit(
    `gate 已失败 ${strikes} 次。用中文把报告告诉用户，不要再改代码。\n${summary}\n${failed
      .map((step) => step.output)
      .join("\n")
      .slice(-4000)}`,
    1,
  );
}
emit(
  `gate 失败。按下面原文改，不要放宽 GATE.md 里的命令，也不要改规则来放水。改完就停。\n${summary}\n${failed
    .map((step) => step.output)
    .join("\n")
    .slice(-4000)}`,
  1,
);

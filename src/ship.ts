import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Push the current feature branch after the full gate and a local secret scan.
// Review happens once on the pull request (Codex GitHub review), not here.
export function ship(root: string, argv: string[]): number {
  const dryRun = argv.includes("--dry-run");

  for (let i = 0; i < Number(process.env.GIT_CONFIG_COUNT ?? 0); i += 1)
    if (process.env[`GIT_CONFIG_VALUE_${i}`] === undefined)
      delete process.env.GIT_CONFIG_COUNT;

  const SECRETS = [
    /gh[pousr]_[A-Za-z0-9]{30,}/,
    /github_pat_[A-Za-z0-9_]{30,}/,
    /sk-[A-Za-z0-9_-]{24,}/,
    /AKIA[0-9A-Z]{16}/,
    /xox[abprs]-[A-Za-z0-9-]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  const SECRET_FILES = /(^|\/)(\.env(\.(?!example$|sample$)[^/]+)?|credentials\.json|id_rsa|id_ed25519|[^/]+\.(pem|pfx|p12))$/;

  const stop = (code: number, message: string): number => {
    (code === 0 ? process.stdout : process.stderr).write(`${message}\n`);
    return code;
  };

  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 200_000_000,
    });
    return {
      ok: result.status === 0,
      out: (result.stdout ?? "").trim(),
      err: (result.stderr ?? "").trim(),
    };
  };

  if (!fs.existsSync(path.join(root, "GATE.md")))
    return stop(2, "未推送：没有 GATE.md，无法确认改动通过检查。");
  const branchResult = git("symbolic-ref", "--short", "HEAD");
  if (!branchResult.ok) return stop(2, "未推送：当前不在分支上");
  const branch = branchResult.out;
  if (branch === "main" || branch === "master")
    return stop(2, `未推送：不要直接推送 ${branch}。请在功能分支上提交，再运行 gate ship，然后开 PR。`);
  if (git("status", "--porcelain", "--untracked-files=no").out)
    return stop(2, "未推送：还有未提交的改动。先用能说明改动的信息提交，再运行。");

  const fetched = git("fetch", "--quiet", "origin");
  if (!fetched.ok) return stop(2, `未推送：连不上远程\n${fetched.err}`);

  const head = git("rev-parse", "HEAD").out;
  const remoteBranch = git("rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`);
  let base = "";
  if (remoteBranch.ok) base = remoteBranch.out;
  else {
    for (const name of ["main", "master"]) {
      const found = git("merge-base", "HEAD", `refs/remotes/origin/${name}`);
      if (found.ok) {
        base = found.out;
        break;
      }
    }
  }
  if (!base)
    return stop(2, "未推送：远程还没有 main 或 master，第一次推送请手动完成。");
  if (!git("merge-base", "--is-ancestor", base, head).ok)
    return stop(2, `未推送：远程分支有本地没有的提交，先合并或变基。`);
  if (base === head) return stop(0, "没有需要推送的提交。");

  const hits: string[] = [];
  const files = git("-c", "core.quotepath=false", "log", "--format=", "--name-only", "--diff-filter=d", `${base}..${head}`);
  if (!files.ok) return stop(2, `未推送：读不到改动文件\n${files.err}`);
  for (const file of new Set(files.out.split("\n")))
    if (SECRET_FILES.test(file)) hits.push(`${file}（凭证类文件）`);
  const patch = git("-c", "core.quotepath=false", "log", "-p", "--format=", "--no-ext-diff", `${base}..${head}`);
  if (!patch.ok) return stop(2, `未推送：读不到改动内容\n${patch.err}`);
  let file = "";
  for (const line of patch.out.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "").trim();
    else if (line.startsWith("+") && SECRETS.some((rule) => rule.test(line)))
      hits.push(`${file}（疑似密钥，内容不显示）`);
  }
  const secrets = [...new Set(hits)];
  if (secrets.length)
    return stop(1, `未推送：发现疑似密钥。从提交历史里移除，不要只在新提交里删掉。\n- ${secrets.join("\n- ")}`);

  const cli = fileURLToPath(new URL("../bin/gate.js", import.meta.url));
  const gate = spawnSync(process.execPath, [cli, "hook"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 100_000_000,
    env: { ...process.env, GATE_CHECKED: "" },
  });
  if (gate.status !== 0)
    return stop(1, `未推送：gate 没有通过。\n${`${gate.stdout ?? ""}${gate.stderr ?? ""}`.slice(-4000)}`);

  if (git("rev-parse", "HEAD").out !== head || git("status", "--porcelain", "--untracked-files=no").out)
    return stop(2, "未推送：检查期间代码又变了，提交后重新运行。");

  if (dryRun) return stop(0, "gate 和密钥扫描通过，--dry-run 未推送。");
  const pushed = git("push", "origin", `${head}:refs/heads/${branch}`);
  if (!pushed.ok) return stop(2, `推送失败\n${pushed.err}`);
  const pr = openPullRequest(git, root, branch);
  return stop(
    0,
    `已推送功能分支 ${branch}（${head.slice(0, 7)}）。${pr}不要直接推送 main。`,
  );
}

function openPullRequest(
  git: (...args: string[]) => { ok: boolean; out: string; err: string },
  root: string,
  branch: string,
): string {
  const remote = git("remote", "get-url", "origin");
  if (!remote.ok || !/github\.com[:/]/i.test(remote.out))
    return "请开 PR；PR 打开时由 Codex 审查一次。";
  const view = spawnSync("gh", ["pr", "view", branch, "--json", "url"], {
    cwd: root,
    encoding: "utf8",
  });
  if ((view.status ?? 1) === 0) {
    try {
      const url = (JSON.parse(view.stdout || "{}") as { url?: string }).url;
      if (url) return `已有 PR：${url}。PR 打开时由 Codex 审查一次。`;
    } catch {
      // fall through and try to create
    }
  }
  const base = git("rev-parse", "--verify", "-q", "refs/remotes/origin/main").ok ? "main" : "master";
  const created = spawnSync("gh", ["pr", "create", "--base", base, "--head", branch, "--fill"], {
    cwd: root,
    encoding: "utf8",
  });
  if ((created.status ?? 1) === 0) {
    const url = (created.stdout || "").trim();
    return `已开 PR${url ? "：" + url : ""}。PR 打开时由 Codex 审查一次。`;
  }
  const detail = (created.stderr || created.stdout || created.error?.message || "gh 不可用").trim();
  return `分支已推送，但没有自动开 PR（${detail}）。请手动开 PR。`;
}

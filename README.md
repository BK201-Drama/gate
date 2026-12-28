# gate

检查器。架构规则由项目自己的 `arch.json` 配置，可以写成 DDD，也可以写成以前的分层。判定由 `gate arch` 完成，不交给模型通读仓库。

检查器代码留在 gate 包里。项目里只保留配置、很短的钩子、版本记录，以及本地启动器 `.gate/invoke.mjs`，不复制检查器源码。

## 安装

gate 接到项目上，不装进 Codex。

在项目目录运行一次（从本仓库）：

```bash
node /path/to/gate/bin/gate.js init
```

发布到 npm 之后也可以：

```bash
npx gate init
```

`gate init` 一次写入：

- `arch.json`：这个项目的架构规则
- `GATE.md`：长期检查命令
- `.gate/version`：锁定的检查器版本
- `.gate/invoke.mjs`：统一入口。未发布时读 `.gate/home` 指向本机 gate；发布后走 `npx gate@<版本>`
- `.gate/home`：仅未发布时写入，指向本机 gate 安装目录（已 gitignore）
- `.codex/hooks.json`、`.claude/settings.json`、`.cursor/hooks.json`：一轮结束时调用 invoke，只查架构
- `.githooks/pre-commit`：提交前只查架构
- `.agents/skills/gate/SKILL.md`：失败后按原文改代码
- `AGENTS.md`

Python、Java、Rust 项目也可以初始化，不会为此创建 `package.json`。检查器本身用 Node 运行，所以执行检查的电脑需要 Node。项目语言可以不是 JS。

可用 `--lang=js`、`--lang=python`、`--lang=java`、`--lang=rust` 指定语言。

当前包仍是 `private`，没有发布。未发布时 GitHub Actions 工作流不会写入；发布并把 `private` 去掉后再 `init --force` 会补上。

## 架构规则

```json
{
  "language": "js",
  "layers": {
    "domain": "src/domain/**",
    "application": "src/application/**"
  },
  "forbid": [{ "from": "domain", "to": ["application"] }],
  "noCircular": true,
  "aliases": { "@app": "src/application" }
}
```

`gate arch` 读取 `arch.json`，按 import 关系判定。

- `aliases`：可选。把非相对路径的导入前缀映射到目录，例如 `@app/service` → `src/application/service`。
- JS/TS 还会读取 `tsconfig.json` / `jsconfig.json` 的 `compilerOptions.paths`（`arch.json` 里的 aliases 优先）。

当前能看到的引用：

- JS/TS：相对路径的 `import`、`export ... from`、`import()`、`require()`，以及上面的别名。不解析裸包名。
- Python：`import`、`from ... import`，包括相对导入；也可用 aliases。从项目根和 `src` 解析。不处理运行时改 `sys.path` 或 `importlib`。
- Java：`import` / `import static`，以及同目录下未写 import 的类型名引用。
- Rust：`mod name;`，以及 `use crate::`、`self::`、`super::` 和能解析到本 crate 模块的路径。不处理宏生成的模块。

## 开发时

停止钩子只跑架构检查。通过时输出 `{}`，不追加说明。失败时返回短摘要和截断后的失败输出。同一份内容已经通过，或已经失败 3 次，就保持安静。完整测试和验收不在每次停止时运行。

手动检查：

```bash
node bin/gate.js arch
node bin/gate.js hook --arch-only
node bin/gate.js hook
```

接入项目后：

```bash
node .gate/invoke.mjs arch
node .gate/invoke.mjs hook --arch-only
```

## 推送

在功能分支上提交，然后：

```bash
node bin/gate.js ship
# 或
node .gate/invoke.mjs ship
```

依次跑完整 gate 和本地密钥扫描，通过后只推送当前功能分支。不要直接推送 main。然后开 PR。PR 打开时由 Codex 做一次审查。ship 不再做本地 AI 审查。`gate ship --dry-run` 只检查不推送。

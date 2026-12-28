# gate

检查器。架构规则由项目自己的 `arch.json` 配置，可以写成 DDD，也可以写成以前的分层。判定由 `gate arch` 完成，不交给模型通读仓库。

检查器代码留在 gate 包里。项目里只保留配置、很短的钩子和版本记录，不复制 `scripts/arch.mjs`、`scripts/run-gate.mjs`。

## 安装

gate 接到项目上，不装进 Codex。

发布到 npm 之后，在项目目录运行：

```bash
npx gate init
```

现在这个包还是 private，没有发布。在本仓库里用：

```bash
node bin/gate.js init
```

`gate init` 一次写入：

- `arch.json`：这个项目的架构规则
- `GATE.md`：长期检查命令
- `.gate/version`：锁定的检查器版本
- `.codex/hooks.json`、`.claude/settings.json`、`.cursor/hooks.json`：一轮结束时调用锁定版本的 gate，只查架构
- `.githooks/pre-commit`：提交前只查架构
- `.agents/skills/gate/SKILL.md`：失败后按原文改代码
- `AGENTS.md`

Python、Java、Rust 项目也可以初始化，不会为此创建 `package.json`。检查器本身用 Node 运行，所以执行检查的电脑需要 Node。项目语言可以不是 JS。

可用 `--lang=js`、`--lang=python`、`--lang=java`、`--lang=rust` 指定语言。

## 架构规则

```json
{
  "language": "js",
  "layers": {
    "domain": "src/domain/**",
    "application": "src/application/**"
  },
  "forbid": [{ "from": "domain", "to": ["application"] }],
  "noCircular": true
}
```

`gate arch` 读取 `arch.json`，按 import 关系判定。

当前能看到的引用：

- JS/TS：相对路径的 `import`、`export ... from`、`import()`、`require()`。不解析路径别名和裸包名。
- Python：`import`、`from ... import`，包括相对导入。从项目根和 `src` 解析。不处理运行时改 `sys.path` 或 `importlib`。
- Java：`import` 和 `import static`。同一包内不写 import 的引用看不到。
- Rust：`mod name;`，以及 `use crate::`、`self::`、`super::` 和能解析到本 crate 模块的路径。不处理宏生成的模块。

## 开发时

停止钩子只跑架构检查。通过时输出 `{}`，不追加说明。失败时返回短摘要和截断后的失败输出。同一份内容已经通过，或已经失败 3 次，就保持安静。完整测试和验收不在每次停止时运行。

手动检查：

```bash
node bin/gate.js arch
node bin/gate.js hook --arch-only
node bin/gate.js hook
```

发布后，钩子使用 `npx --yes gate@<版本> hook --arch-only`。

## 推送

在功能分支上提交，然后：

```bash
node bin/gate.js ship
```

依次跑完整 gate 和本地密钥扫描，通过后只推送当前功能分支。不要直接推送 main。然后开 PR。PR 打开时由 Codex 做一次审查。ship 不再做本地 AI 审查。`gate ship --dry-run` 只检查不推送。

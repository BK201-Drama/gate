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
- `.gate/invoke.mjs`：统一入口。先看 `GATE_HOME` 和本机 `.gate/home`；路径不存在时按 `.gate/source.json` 把检查器取到用户缓存，不把检查器源码放进项目
- `.gate/source.json`：检查器的 git 仓库和分支。换机器不用重写本机路径
- `.gate/home`：仅未发布时写入的本机提示，已 gitignore。路径失效时会被跳过
- `.codex/hooks.json`、`.claude/settings.json`、`.cursor/hooks.json`：一轮结束时调用 invoke，只查架构
- `.githooks/pre-commit`：提交前只查架构
- `.agents/skills/gate/SKILL.md`：失败后按原文改代码
- `AGENTS.md`
- `.github/workflows/gate.yml`：PR 上运行完整 gate。未发布时调用 `node .gate/invoke.mjs hook`，不调用下载不到的 `npx gate@0.1.0`

Python、Java、Rust 项目也可以初始化，不会为此创建 `package.json`。检查器本身用 Node 运行，所以执行检查的电脑需要 Node。项目语言可以不是 JS。

可用 `--lang=js`、`--lang=python`、`--lang=java`、`--lang=rust` 指定语言。

当前包仍是 `private`，没有发布。未发布时 PR 检查通过项目里的 `.gate/invoke.mjs` 获取检查器。若当前提交还没推到远程，其他机器拿到的是该分支在远程上的版本。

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
- JS/TS 还会读取 `tsconfig.json` / `jsconfig.json` 的 `compilerOptions.paths`，并沿 `extends` 读取相对路径或本地文件里的配置（`arch.json` 里的 aliases 优先）。

当前能看到的引用：

- JS/TS：相对路径的 `import`、`export ... from`、`import()`、`require()`，以及上面的别名。裸包名会继续尝试：最近的 `package.json` 里的 `imports`（`#...`）、仓库内 `package.json` 的包名（含 workspace 包及其 `exports` 子路径），以及 `tsconfig.json` / `jsconfig.json` 明确写出（或经 `extends` 继承）的 `baseUrl`。指向仓库外的第三方包（如 `react`）不会产生依赖。包入口、`exports`、`imports` 或导入路径指向 `dist`、`build`、`out` 时，如果能找到对应源码（按 tsconfig 的 `outDir`/`rootDir`，或 `src/` 下、包目录下的同名文件），就记到源码上；找不到源码但构建文件已签入时，把该构建文件纳入依赖图。`node_modules` 下的文件不算项目文件。
- Python：`import`、`from ... import`，包括相对导入；也可用 aliases。从项目根和 `src` 解析。`importlib.import_module`、`__import__` 的模块名如果能在不运行代码的情况下确定，就会纳入：字面量、同一文件里先前赋值为这类表达式的变量、字面量拼接、字段已知的 f-string，以及带已知 `package` 的相对名。`sys.path.append` / `insert` / `extend` / `+=` 同理，支持字面量、变量、`os.path.join` / `dirname` / `abspath`、`pathlib.Path(__file__)` 的 `parent` / `parents[n]` 和 `/`。`pytest.ini`、`tox.ini`、`setup.cfg`、`pyproject.toml` 里的 `pythonpath` 也算模块根。`for` 循环变量如果遍历的是字符串字面量组成的列表或元组（或赋值为这种字面量的名字），会逐个纳入。从项目内其他文件导入的字符串常量，只要它在那个文件里被赋成静态可知的字符串，也会纳入。来自环境变量、函数返回值、运行时才知道的循环内容等名字和路径仍然看不到，检查器不会猜测它们。
- Java：`import` / `import static`，同目录下未写 import 的类型名引用，以及未写 import 的全限定项目类型名（如 `demo.ui.Screen`）。注释和字符串里的名字不算引用。
- Rust：`mod name;`、`#[path = "..."] mod ...;`（中间隔着其他属性也可以）、字面量 `include!("...")`、字面量拼接的 `include!(concat!(...))`，以及 `use crate::`、`self::`、`super::` 和能解析到本 crate 模块的路径。`include!(concat!(env!("OUT_DIR"), "/x.rs"))` 会在项目已构建时查找 `target/**/build/*/out/` 下的生成文件，或查找仓库里签入的同名路径文件；没构建且没有签入时，如果 `build.rs` 用 `fs::copy` 或 `include_str!` 把仓库里的某个 `.rs` 放到这个位置，就记到那个源文件；如果 `build.rs` 写入的是字符串字面量，就按字面量里的 `crate::`、`mod` 和 `include!` 记录。其余情况（例如构建脚本调用代码生成器）看不到。过程宏在编译期展开出来的模块不在源码里，仍然看不到。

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

依次跑完整 gate 和本地密钥扫描，通过后只推送当前功能分支。不要直接推送 main。远程是 GitHub 且本机有 `gh` 时，ship 会打开或复用该分支的 PR。`gh` 不可用时，推送仍然成功，并提示手动开 PR。PR 打开时由 Codex 做一次审查。ship 不再做本地 AI 审查。`gate ship --dry-run` 只检查不推送，也不开 PR。

`gate init` 会尽量登记已有的验收命令：`package.json` 里的 `e2e` / `test:e2e` / `test` / `test:unit` / `unit` / 其他 `test:*` 脚本，vitest 或 jest 配置，JS/TS 的 `*.test.*` / `*.spec.*` 或 `test/`、`tests/` 下的文件（`node --test`），`python -m pytest`，只有 `test_*.py` / `*_test.py` 时的 `python -m unittest discover`，Maven/Gradle 的 `test`，`cargo test`，以及带 `test:` 目标的 Makefile（`make test`）。找不到时仍留下需要替换的失败占位，避免在没有验收命令时假装通过。

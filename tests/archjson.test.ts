import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gate = path.join(root, "bin/gate.js");

function project(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gate-archjson-"));
}

function write(dir: string, file: string, text: string) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function arch(dir: string) {
  return spawnSync(process.execPath, [gate, "arch"], { cwd: dir, encoding: "utf8" });
}

function init(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [gate, "init", ...args], { cwd: dir, encoding: "utf8" });
}

test("arch.json forbid rule fails a forbidden dependency", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "src/domain/**", application: "src/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "src/application/service.ts", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '../application/service.ts';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("arch.json can describe older layering and allow the reverse", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "js",
    layers: { ui: "src/ui/**", data: "src/data/**" },
    forbid: [{ from: "data", to: ["ui"] }],
    noCircular: false,
  }));
  write(dir, "src/data/store.ts", "export const n = 1;\n");
  write(dir, "src/ui/page.ts", "import { n } from '../data/store.ts';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("circular imports fail when noCircular is true", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({ language: "js", layers: {}, forbid: [], noCircular: true }));
  write(dir, "src/a.ts", "import './b.ts';\n");
  write(dir, "src/b.ts", "import './a.ts';\n");
  const result = arch(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no-circular/);
});

test("init does not copy checker sources", () => {
  const dir = project();
  const result = init(dir);
  assert.equal(result.status, 0, result.stderr);
  for (const file of [
    "scripts/arch.mjs",
    "scripts/run-gate.mjs",
    "scripts/ship.mjs",
    "scripts/install-git-hook.mjs",
    ".dependency-cruiser.cjs",
  ]) {
    assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  }
  assert.equal(fs.existsSync(path.join(dir, "arch.json")), true);
  assert.equal(fs.existsSync(path.join(dir, "GATE.md")), true);
  assert.equal(fs.existsSync(path.join(dir, ".gate/version")), true);
  assert.equal(fs.existsSync(path.join(dir, ".agents/skills/gate/SKILL.md")), true);
  assert.match(fs.readFileSync(path.join(dir, ".codex/hooks.json"), "utf8"), /node \.gate\/invoke\.mjs hook --harness codex --arch-only/);
  assert.match(fs.readFileSync(path.join(dir, "GATE.md"), "utf8"), /node \.gate\/invoke\.mjs arch/);
  assert.equal(fs.existsSync(path.join(dir, ".gate/invoke.mjs")), true);
  assert.equal(fs.existsSync(path.join(dir, ".gate/home")), true);
  assert.equal(fs.existsSync(path.join(dir, ".github/workflows/gate.yml")), true);
  const workflow = fs.readFileSync(path.join(dir, ".github/workflows/gate.yml"), "utf8");
  assert.match(workflow, /node \.gate\/invoke\.mjs hook/);
  assert.doesNotMatch(workflow, /npx --yes gate@/);
  const home = fs.readFileSync(path.join(dir, ".gate/home"), "utf8").trim();
  assert.equal(fs.existsSync(path.join(home, "bin/gate.js")), true);
});

for (const [lang, marker, file] of [
  ["python", "pyproject.toml", "app.py"],
  ["java", "pom.xml", "src/main/java/App.java"],
  ["rust", "Cargo.toml", "src/lib.rs"],
] as const) {
  test(`${lang} init does not create package.json`, () => {
    const dir = project();
    write(dir, marker, "\n");
    write(dir, file, "\n");
    const result = init(dir);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.existsSync(path.join(dir, "package.json")), false);
    const config = JSON.parse(fs.readFileSync(path.join(dir, "arch.json"), "utf8"));
    assert.equal(config.language, lang);
  });
}

test("python forbidden import fails", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "python",
    layers: { domain: "app/domain/**", application: "app/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "app/application/service.py", "VALUE = 1\n");
  write(dir, "app/domain/order.py", "from app.application.service import VALUE\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("java forbidden import fails", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "java",
    layers: { domain: "src/main/java/**/domain/**", ui: "src/main/java/**/ui/**" },
    forbid: [{ from: "domain", to: ["ui"] }],
    noCircular: true,
  }));
  write(dir, "src/main/java/demo/ui/Screen.java", "package demo.ui;\npublic class Screen {}\n");
  write(dir, "src/main/java/demo/domain/Order.java", "package demo.domain;\nimport demo.ui.Screen;\npublic class Order {}\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-ui/);
});

test("rust forbidden use fails", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "rust",
    layers: { domain: "src/domain.rs", ui: "src/ui.rs" },
    forbid: [{ from: "domain", to: ["ui"] }],
    noCircular: true,
  }));
  write(dir, "src/lib.rs", "mod domain;\nmod ui;\n");
  write(dir, "src/ui.rs", "pub fn show() {}\n");
  write(dir, "src/domain.rs", "use crate::ui;\npub fn order() { ui::show(); }\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-ui/);
});

test("js arch.json aliases resolve non-relative imports", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "src/domain/**", application: "src/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
    aliases: { "@app": "src/application" },
  }));
  write(dir, "src/application/service.ts", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '@app/service.ts';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("js tsconfig paths are used when aliases are omitted", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "src/domain/**", application: "src/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "tsconfig.json", JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/application/*"] } },
  }));
  write(dir, "src/application/service.ts", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '@app/service.ts';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("java same-package type use without import is detected", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "java",
    layers: {
      domain: "src/main/java/demo/domain/Order.java",
      helper: "src/main/java/demo/domain/Helper.java",
    },
    forbid: [{ from: "domain", to: ["helper"] }],
    noCircular: true,
  }));
  write(dir, "src/main/java/demo/domain/Helper.java", "package demo.domain;\npublic class Helper {}\n");
  write(dir, "src/main/java/demo/domain/Order.java", "package demo.domain;\npublic class Order { Helper h; }\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-helper/);
});

test("local invoke.mjs runs gate arch before publish", () => {
  const dir = project();
  const result = init(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  write(dir, "src/domain/ok.ts", "export const n = 1;\n");
  const archResult = spawnSync(process.execPath, [path.join(dir, ".gate/invoke.mjs"), "arch"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(archResult.status, 0, archResult.stderr + archResult.stdout);
  assert.match(archResult.stdout, /arch: ok/);
});

test("init records a portable checker source instead of only a machine path", () => {
  const dir = project();
  const result = init(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const sourcePath = path.join(dir, ".gate/source.json");
  assert.equal(fs.existsSync(sourcePath), true);
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  assert.match(source.repository, /github\.com\/BK201-Drama\/gate/);
  assert.equal(typeof source.ref, "string");
  const ignore = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
  assert.match(ignore, /!\.gate\/source\.json/);
});

test("invoke uses source.json when the machine-local home path is missing", () => {
  const dir = project();
  assert.equal(init(dir).status, 0);
  write(dir, ".gate/home", "Z:/missing-gate-home\n");
  write(dir, ".gate/source.json", JSON.stringify({
    repository: root,
    ref: "HEAD",
  }));
  write(dir, "src/domain/ok.ts", "export const n = 1;\n");
  const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), "gate-cache-"));
  const archResult = spawnSync(process.execPath, [path.join(dir, ".gate/invoke.mjs"), "arch"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HOME: cacheHome, USERPROFILE: cacheHome },
  });
  assert.equal(archResult.status, 0, archResult.stderr + archResult.stdout);
  assert.match(archResult.stdout, /arch: ok/);
});

test("python importlib literal import is checked", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "python",
    layers: { domain: "app/domain/**", application: "app/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "app/application/service.py", "VALUE = 1\n");
  write(dir, "app/domain/order.py", "import importlib\nservice = importlib.import_module('app.application.service')\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("python sys.path literal adds a module root", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "python",
    layers: { domain: "app/domain/**", application: "libs/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "libs/application/service.py", "VALUE = 1\n");
  write(dir, "app/domain/order.py", "import sys\nsys.path.append('libs')\nfrom application.service import VALUE\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("rust path attribute and include are checked", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "rust",
    layers: { domain: "src/domain.rs", ui: "src/legacy/screen.rs" },
    forbid: [{ from: "domain", to: ["ui"] }],
    noCircular: false,
  }));
  write(dir, "src/lib.rs", "mod domain;\n");
  write(dir, "src/legacy/screen.rs", "pub fn show() {}\n");
  write(dir, "src/domain.rs", "#[path = \"legacy/screen.rs\"]\nmod screen;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-ui/);

  const included = project();
  write(included, "arch.json", JSON.stringify({
    language: "rust",
    layers: { domain: "src/domain.rs", ui: "src/ui_part.rs" },
    forbid: [{ from: "domain", to: ["ui"] }],
    noCircular: false,
  }));
  write(included, "src/ui_part.rs", "pub fn show() {}\n");
  write(included, "src/domain.rs", "include!(\"ui_part.rs\");\n");
  const includedResult = arch(included);
  assert.equal(includedResult.status, 1, includedResult.stderr + includedResult.stdout);
  assert.match(includedResult.stderr, /domain-must-not-depend-on-ui/);
});

test("init writes a detected acceptance command when the project has tests", () => {
  const dir = project();
  write(dir, "Cargo.toml", "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n");
  write(dir, "src/lib.rs", "\n");
  const result = init(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const card = fs.readFileSync(path.join(dir, "GATE.md"), "utf8");
  assert.match(card, /cargo test/);
  assert.doesNotMatch(card, /请把 GATE.md 的 acceptance/);
});

test("python dynamic import through a variable, concatenation or f-string is checked", () => {
  for (const source of [
    "import importlib\nname = 'app.application.service'\nimportlib.import_module(name)\n",
    "import importlib\nimportlib.import_module('app.' + 'application.service')\n",
    "import importlib\npart = 'application'\nimportlib.import_module(f'app.{part}.service')\n",
    "import importlib\nimportlib.import_module('.service', package='app.application')\n",
  ]) {
    const dir = project();
    write(dir, "arch.json", JSON.stringify({
      language: "python",
      layers: { domain: "app/domain/**", application: "app/application/**" },
      forbid: [{ from: "domain", to: ["application"] }],
      noCircular: true,
    }));
    write(dir, "app/application/service.py", "VALUE = 1\n");
    write(dir, "app/domain/order.py", source);
    const result = arch(dir);
    assert.equal(result.status, 1, source + result.stderr + result.stdout);
    assert.match(result.stderr, /domain-must-not-depend-on-application/);
  }
});

test("python dynamic import with a runtime-only name adds no dependency", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "python",
    layers: { domain: "app/domain/**", application: "app/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "app/application/service.py", "VALUE = 1\n");
  write(dir, "app/domain/order.py", "import importlib, os\nimportlib.import_module(os.environ['MOD'])\n");
  const result = arch(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("python sys.path built with pathlib or a variable adds a module root", () => {
  for (const source of [
    "import sys\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'libs'))\nfrom application.service import VALUE\n",
    "import sys, os\nROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))\nsys.path.append(os.path.join(ROOT, 'libs'))\nfrom application.service import VALUE\n",
    "import sys\nsys.path.extend(['libs'])\nfrom application.service import VALUE\n",
  ]) {
    const dir = project();
    write(dir, "arch.json", JSON.stringify({
      language: "python",
      layers: { domain: "app/domain/**", application: "libs/application/**" },
      forbid: [{ from: "domain", to: ["application"] }],
      noCircular: true,
    }));
    write(dir, "libs/application/service.py", "VALUE = 1\n");
    write(dir, "app/domain/order.py", source);
    const result = arch(dir);
    assert.equal(result.status, 1, source + result.stderr + result.stdout);
    assert.match(result.stderr, /domain-must-not-depend-on-application/);
  }
});

test("python pytest pythonpath is a module root", () => {
  const dir = project();
  write(dir, "pyproject.toml", "[tool.pytest.ini_options]\npythonpath = ['libs']\n");
  write(dir, "arch.json", JSON.stringify({
    language: "python",
    layers: { domain: "app/domain/**", application: "libs/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "libs/application/service.py", "VALUE = 1\n");
  write(dir, "app/domain/order.py", "from application.service import VALUE\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);
});

test("js bare specifiers resolve through baseUrl, workspace packages and imports", () => {
  const cases = [
    {
      order: "import { n } from 'application/service';\n",
      extra: { "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "src" } }) },
      target: "src/application/service.ts",
    },
    {
      order: "import { n } from '@acme/application';\n",
      extra: {
        "packages/application/package.json": JSON.stringify({ name: "@acme/application", main: "src/index.ts" }),
        "packages/application/src/index.ts": "export const n = 1;\n",
      },
      target: "packages/application/src/index.ts",
    },
    {
      order: "import { n } from '#app/service';\n",
      extra: { "package.json": JSON.stringify({ name: "x", imports: { "#app/*": "./src/application/*" } }) },
      target: "src/application/service.ts",
    },
  ];
  for (const item of cases) {
    const dir = project();
    write(dir, "arch.json", JSON.stringify({
      language: "js",
      layers: { domain: "src/domain/**", application: ["src/application/**", "packages/**"] },
      forbid: [{ from: "domain", to: ["application"] }],
      noCircular: true,
    }));
    write(dir, "src/application/service.ts", "export const n = 1;\n");
    write(dir, "src/domain/order.ts", item.order);
    for (const [file, text] of Object.entries(item.extra)) write(dir, file, text);
    const result = arch(dir);
    assert.equal(result.status, 1, item.order + result.stderr + result.stdout);
    assert.match(result.stderr, /domain-must-not-depend-on-application/);
    assert.match(result.stderr, new RegExp(item.target.replace(/[.]/g, "\\.")));
  }
});

test("js external bare package names are not treated as project files", () => {
  const dir = project();
  write(dir, "package.json", JSON.stringify({ name: "x", dependencies: { react: "1" } }));
  write(dir, "arch.json", JSON.stringify({ language: "js", layers: {}, forbid: [], noCircular: true }));
  write(dir, "src/domain/order.ts", "import React from 'react';\nimport fs from 'node:fs';\n");
  const result = arch(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("rust OUT_DIR include resolves to the generated file when it exists", () => {
  const dir = project();
  write(dir, "Cargo.toml", "[package]\nname = \"d\"\n");
  write(dir, "arch.json", JSON.stringify({
    language: "rust",
    layers: { domain: "src/domain.rs", application: "target/**/application.rs" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: false,
  }));
  write(dir, "src/lib.rs", "mod domain;\n");
  write(dir, "src/domain.rs", "include!(concat!(env!(\"OUT_DIR\"), \"/application.rs\"));\n");
  write(dir, "target/debug/build/d-abc/out/application.rs", "pub fn a() {}\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);

  const missing = project();
  write(missing, "Cargo.toml", "[package]\nname = \"d\"\n");
  write(missing, "arch.json", JSON.stringify({ language: "rust", layers: {}, forbid: [], noCircular: true }));
  write(missing, "src/lib.rs", "mod domain;\n");
  write(missing, "src/domain.rs", "include!(concat!(env!(\"OUT_DIR\"), \"/application.rs\"));\n");
  const missingResult = arch(missing);
  assert.equal(missingResult.status, 0, missingResult.stderr + missingResult.stdout);
  assert.match(missingResult.stdout, /rust, 2 files/);
});

test("init finds acceptance from test files and keeps the failing placeholder otherwise", () => {
  const withTests = project();
  write(withTests, "src/math.test.ts", "\n");
  assert.equal(init(withTests).status, 0);
  assert.match(fs.readFileSync(path.join(withTests, "GATE.md"), "utf8"), /node --test/);

  const unit = project();
  write(unit, "pyproject.toml", "[project]\nname = \"x\"\n");
  write(unit, "pkg/test_calc.py", "\n");
  assert.equal(init(unit).status, 0);
  assert.match(fs.readFileSync(path.join(unit, "GATE.md"), "utf8"), /python -m unittest discover/);

  const none = project();
  assert.equal(init(none).status, 0);
  const card = fs.readFileSync(path.join(none, "GATE.md"), "utf8");
  assert.match(card, /请把 GATE.md 的 acceptance/);
  assert.match(card, /process\.exit\(1\)/);
});

const forbidDomainApp = JSON.stringify({
  language: "js",
  layers: { domain: ["src/domain/**", "packages/*/src/domain/**"], application: ["src/application/**", "packages/**/src/application/**", "packages/application/**"] },
  forbid: [{ from: "domain", to: ["application"] }],
  noCircular: true,
});

test("js package entry or exports pointing at dist maps back to source", () => {
  const cases: Record<string, string>[] = [
    {
      "packages/application/package.json": JSON.stringify({ name: "@acme/application", main: "dist/index.js" }),
      "packages/application/src/index.ts": "export const n = 1;\n",
    },
    {
      "packages/application/package.json": JSON.stringify({ name: "@acme/application", exports: { ".": { import: "./dist/index.js" } } }),
      "packages/application/src/index.ts": "export const n = 1;\n",
    },
    {
      "package.json": JSON.stringify({ name: "x", imports: { "#app": "./dist/application/service.js" } }),
      "src/application/service.ts": "export const n = 1;\n",
    },
  ];
  const specs = ["@acme/application", "@acme/application", "#app"];
  cases.forEach((extra, i) => {
    const dir = project();
    write(dir, "arch.json", forbidDomainApp);
    write(dir, "src/domain/order.ts", `import { n } from '${specs[i]}';\nexport const id = n;\n`);
    for (const [file, text] of Object.entries(extra)) write(dir, file, text);
    const result = arch(dir);
    assert.equal(result.status, 1, specs[i] + result.stderr + result.stdout);
    assert.match(result.stderr, /domain-must-not-depend-on-application/);
    assert.match(result.stderr, /src\/(index|application\/service)\.ts/);
  });
});

test("js relative import of a missing dist file maps to source, and tsconfig outDir/rootDir is used", () => {
  const dir = project();
  write(dir, "arch.json", forbidDomainApp);
  write(dir, "src/application/service.ts", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '../../dist/application/service.js';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /src\/domain\/order\.ts -> src\/application\/service\.ts/);

  const custom = project();
  write(custom, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "lib/domain/**", application: "lib/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(custom, "tsconfig.json", JSON.stringify({ compilerOptions: { outDir: "dist", rootDir: "lib" } }));
  write(custom, "lib/application/service.ts", "export const n = 1;\n");
  write(custom, "lib/domain/order.ts", "import { n } from '../../dist/application/service.js';\nexport const id = n;\n");
  const customResult = arch(custom);
  assert.equal(customResult.status, 1, customResult.stderr + customResult.stdout);
  assert.match(customResult.stderr, /lib\/application\/service\.ts/);
});

test("js checked-in dist file without a source counterpart stays in the graph", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "src/domain/**", application: "dist/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
  }));
  write(dir, "dist/application/service.js", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '../../dist/application/service.js';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /src\/domain\/order\.ts -> dist\/application\/service\.js/);
});

test("js imports under node_modules are not project files", () => {
  const dir = project();
  write(dir, "arch.json", JSON.stringify({ language: "js", layers: {}, forbid: [], noCircular: true }));
  write(dir, "node_modules/dep/dist/index.js", "import '../../other/index.js';\n");
  write(dir, "node_modules/other/index.js", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import dep from '../node_modules/dep/dist/index.js';\n");
  const result = arch(dir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /js, 1 files/);
});

test("js tsconfig extends inherits paths and baseUrl, and cycles stop", () => {
  const dir = project();
  write(dir, "arch.json", forbidDomainApp);
  write(dir, "tsconfig.base.json", JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/application/*"] } },
  }));
  write(dir, "tsconfig.json", JSON.stringify({ extends: "./tsconfig.base.json" }));
  write(dir, "src/application/service.ts", "export const n = 1;\n");
  write(dir, "src/domain/order.ts", "import { n } from '@app/service';\nexport const id = n;\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-application/);

  const base = project();
  write(base, "arch.json", forbidDomainApp);
  write(base, "configs/base.json", JSON.stringify({ compilerOptions: { baseUrl: "../src" } }));
  write(base, "jsconfig.json", JSON.stringify({ extends: "./configs/base.json" }));
  write(base, "src/application/service.ts", "export const n = 1;\n");
  write(base, "src/domain/order.ts", "import { n } from 'application/service';\nexport const id = n;\n");
  const baseResult = arch(base);
  assert.equal(baseResult.status, 1, baseResult.stderr + baseResult.stdout);
  assert.match(baseResult.stderr, /domain-must-not-depend-on-application/);

  const cycle = project();
  write(cycle, "arch.json", JSON.stringify({ language: "js", layers: {}, forbid: [], noCircular: true }));
  write(cycle, "tsconfig.json", JSON.stringify({ extends: "./a.json" }));
  write(cycle, "a.json", JSON.stringify({ extends: "./tsconfig.json" }));
  write(cycle, "src/a.ts", "export const n = 1;\n");
  const cycleResult = arch(cycle);
  assert.equal(cycleResult.status, 0, cycleResult.stderr + cycleResult.stdout);

  const wins = project();
  write(wins, "arch.json", JSON.stringify({
    language: "js",
    layers: { domain: "src/domain/**", application: "src/application/**" },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: true,
    aliases: { "@app": "src/domain" },
  }));
  write(wins, "tsconfig.base.json", JSON.stringify({ compilerOptions: { paths: { "@app/*": ["src/application/*"] } } }));
  write(wins, "tsconfig.json", JSON.stringify({ extends: "./tsconfig.base.json" }));
  write(wins, "src/application/service.ts", "export const n = 1;\n");
  write(wins, "src/domain/other.ts", "export const n = 2;\n");
  write(wins, "src/domain/order.ts", "import { n } from '@app/other';\nexport const id = n;\n");
  const winsResult = arch(wins);
  assert.equal(winsResult.status, 0, winsResult.stderr + winsResult.stdout);
});

const pyForbid = JSON.stringify({
  language: "python",
  layers: { domain: "app/domain/**", application: "app/application/**" },
  forbid: [{ from: "domain", to: ["application"] }],
  noCircular: true,
});

test("python dynamic import over a literal loop or imported string constant is checked", () => {
  const cases: { order: string; extra?: Record<string, string> }[] = [
    { order: "import importlib\nfor name in ['app.application.service']:\n    importlib.import_module(name)\n" },
    { order: "import importlib\nfor name in ('app.application.service',):\n    importlib.import_module(name)\n" },
    { order: "import importlib\nmods = ['app.application.service']\nfor name in mods:\n    __import__(name)\n" },
    { order: "import importlib\nfor name in ['app.application.service']: importlib.import_module(name)\n" },
    {
      order: "import importlib\nfrom app.constants import SERVICE\nimportlib.import_module(SERVICE)\n",
      extra: { "app/constants.py": "SERVICE = 'app.application.service'\n" },
    },
    {
      order: "import importlib\nfrom app.constants import SERVICE as S\nimportlib.import_module(S)\n",
      extra: { "app/constants.py": "SERVICE = 'app.' + 'application.service'\n" },
    },
    {
      order: "import importlib\nimport app.constants as c\nimportlib.import_module(c.SERVICE)\n",
      extra: { "app/constants.py": "SERVICE = 'app.application.service'\n" },
    },
    {
      order: "import importlib\nfrom .names import SERVICE\nimportlib.import_module(SERVICE)\n",
      extra: { "app/domain/names.py": "SERVICE = 'app.application.service'\n" },
    },
  ];
  for (const item of cases) {
    const dir = project();
    write(dir, "arch.json", pyForbid);
    write(dir, "app/application/service.py", "VALUE = 1\n");
    write(dir, "app/domain/order.py", item.order);
    for (const [file, text] of Object.entries(item.extra ?? {})) write(dir, file, text);
    const result = arch(dir);
    assert.equal(result.status, 1, item.order + result.stderr + result.stdout);
    assert.match(result.stderr, /domain-must-not-depend-on-application/);
  }
});

test("python loop over a runtime iterable or imported non-literal constant adds no dependency", () => {
  for (const item of [
    { order: "import importlib\nfor name in load():\n    importlib.import_module(name)\n", extra: {} },
    {
      order: "import importlib, os\nfrom app.constants import SERVICE\nimportlib.import_module(SERVICE)\n",
      extra: { "app/constants.py": "import os\nSERVICE = os.environ['MOD']\n" },
    },
  ]) {
    const dir = project();
    write(dir, "arch.json", pyForbid);
    write(dir, "app/application/service.py", "VALUE = 1\n");
    write(dir, "app/domain/order.py", item.order);
    for (const [file, text] of Object.entries(item.extra)) write(dir, file, text);
    const result = arch(dir);
    assert.equal(result.status, 0, item.order + result.stderr + result.stdout);
  }
});

test("java fully qualified type use without import is detected, but not in comments or strings", () => {
  const config = JSON.stringify({
    language: "java",
    layers: { domain: "src/main/java/demo/domain/**", ui: "src/main/java/demo/ui/**" },
    forbid: [{ from: "domain", to: ["ui"] }],
    noCircular: true,
  });
  const dir = project();
  write(dir, "arch.json", config);
  write(dir, "src/main/java/demo/ui/Screen.java", "package demo.ui;\npublic class Screen {}\n");
  write(dir, "src/main/java/demo/domain/Order.java", "package demo.domain;\npublic class Order { demo.ui.Screen s; }\n");
  const result = arch(dir);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /domain-must-not-depend-on-ui/);

  for (const order of [
    "package demo.domain;\npublic class Order { /* demo.ui.Screen */ }\n",
    "package demo.domain;\npublic class Order {\n  // demo.ui.Screen\n}\n",
    "package demo.domain;\npublic class Order { String s = \"demo.ui.Screen\"; }\n",
    "package demo.domain;\npublic class Order { other.demo.ui.Screen s; }\n",
  ]) {
    const clean = project();
    write(clean, "arch.json", config);
    write(clean, "src/main/java/demo/ui/Screen.java", "package demo.ui;\npublic class Screen {}\n");
    write(clean, "src/main/java/demo/domain/Order.java", order);
    const cleanResult = arch(clean);
    assert.equal(cleanResult.status, 0, order + cleanResult.stderr + cleanResult.stdout);
  }
});

test("rust unbuilt OUT_DIR include follows what build.rs copies or writes", () => {
  const config = JSON.stringify({
    language: "rust",
    layers: { domain: "src/domain.rs", application: ["src/generated_src.rs", "src/application.rs"] },
    forbid: [{ from: "domain", to: ["application"] }],
    noCircular: false,
  });
  const copied = project();
  write(copied, "Cargo.toml", "[package]\nname = \"d\"\n");
  write(copied, "arch.json", config);
  write(copied, "src/lib.rs", "mod domain;\n");
  write(copied, "src/generated_src.rs", "pub fn a() {}\n");
  write(copied, "src/domain.rs", "include!(concat!(env!(\"OUT_DIR\"), \"/application.rs\"));\n");
  write(copied, "build.rs", "use std::path::PathBuf;\nfn main() {\n    let out_dir = std::env::var(\"OUT_DIR\").unwrap();\n    let dest = PathBuf::from(&out_dir).join(\"application.rs\");\n    std::fs::copy(\"src/generated_src.rs\", dest).unwrap();\n}\n");
  const copiedResult = arch(copied);
  assert.equal(copiedResult.status, 1, copiedResult.stderr + copiedResult.stdout);
  assert.match(copiedResult.stderr, /src\/domain\.rs -> src\/generated_src\.rs/);

  const literal = project();
  write(literal, "Cargo.toml", "[package]\nname = \"d\"\n");
  write(literal, "arch.json", config);
  write(literal, "src/lib.rs", "mod domain;\nmod application;\n");
  write(literal, "src/application.rs", "pub fn a() {}\n");
  write(literal, "src/domain.rs", "include!(concat!(env!(\"OUT_DIR\"), \"/gen.rs\"));\n");
  write(literal, "build.rs", "fn main() {\n    let out = std::env::var(\"OUT_DIR\").unwrap();\n    std::fs::write(std::path::Path::new(&out).join(\"gen.rs\"), \"pub use crate::application::a;\\n\").unwrap();\n}\n");
  const literalResult = arch(literal);
  assert.equal(literalResult.status, 1, literalResult.stderr + literalResult.stdout);
  assert.match(literalResult.stderr, /domain-must-not-depend-on-application/);

  const unknown = project();
  write(unknown, "Cargo.toml", "[package]\nname = \"d\"\n");
  write(unknown, "arch.json", config);
  write(unknown, "src/lib.rs", "mod domain;\n");
  write(unknown, "src/domain.rs", "include!(concat!(env!(\"OUT_DIR\"), \"/application.rs\"));\n");
  write(unknown, "build.rs", "fn main() { prost_build::compile_protos(&[\"a.proto\"], &[\"proto\"]).unwrap(); }\n");
  const unknownResult = arch(unknown);
  assert.equal(unknownResult.status, 0, unknownResult.stderr + unknownResult.stdout);
});

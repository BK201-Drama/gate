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

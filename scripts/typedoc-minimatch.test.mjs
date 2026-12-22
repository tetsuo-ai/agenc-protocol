import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TYPEDOC = join(ROOT, "node_modules/typedoc/bin/typedoc");
const ADAPTER = new URL("typedoc-minimatch.mjs", import.meta.url).href;
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

test("every package that uses TypeDoc starts it with the minimatch adapter", () => {
  const users = readdirSync(join(ROOT, "packages"))
    .map((name) => json(join(ROOT, "packages", name, "package.json")))
    .filter((manifest) => manifest.devDependencies?.typedoc);
  assert.deepEqual(users.map(({ name }) => name).sort(), [
    "@tetsuo-ai/marketplace-mcp",
    "@tetsuo-ai/marketplace-sdk",
    "@tetsuo-ai/marketplace-tools",
  ]);
  for (const { name, scripts } of users)
    assert.equal(
      scripts["docs:api"],
      "node --import ../../scripts/typedoc-minimatch.mjs ../../node_modules/typedoc/bin/typedoc",
      name,
    );
});

// TypeDoc walks into a folder only if the pattern can still match below it, so
// the fixture has files at several depths, beside the pattern and in
// node_modules.
const FILES = [
  "src/index.ts",
  "src/deep/one.ts",
  "src/deep/deeper/two.ts",
  "src/deep/node_modules/skipped/three.ts",
  "src/far/four.ts",
  "other/five.ts",
];

for (const { pattern, expected } of [
  { pattern: "src/deep/deeper/two.ts", expected: ["two"] },
  { pattern: "src/**/*.ts", expected: ["four", "index", "one", "two"] },
  { pattern: "src/{deep,far}/**/*.ts", expected: ["four", "one", "two"] },
  { pattern: "*/deep/*.ts", expected: ["one"] },
]) {
  test(`TypeDoc finds the entry points of ${pattern}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "agenc-typedoc-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const write = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const file of FILES) {
      const name = file.slice(file.lastIndexOf("/") + 1, -".ts".length);
      write(file, `export const from_${name} = true;\n`);
    }
    write("package.json", JSON.stringify({ name: "typedoc-fixture" }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { types: [] } }));
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        ADAPTER,
        TYPEDOC,
        "--alwaysCreateEntryPointModule",
        "--json",
        "docs.json",
        pattern,
      ],
      { cwd: root, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const documented = json(join(root, "docs.json"))
      .children.flatMap((module) => module.children)
      .map(({ name }) => name.replace(/^from_/, ""));
    assert.deepEqual(documented.sort(), expected);
  });
}

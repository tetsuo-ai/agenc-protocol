import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const repositoryRoot = new URL("../", import.meta.url);
const manifest = JSON.parse(
  await readFile(new URL("package.json", repositoryRoot), "utf8"),
);
const lock = JSON.parse(
  await readFile(new URL("package-lock.json", repositoryRoot), "utf8"),
);

const allowedRootKeys = [
  "allowScripts",
  "description",
  "devDependencies",
  "engines",
  "name",
  "overrides",
  "packageManager",
  "private",
  "scripts",
  "version",
  "workspaces",
];

test("private workspace root cannot become a publishable runtime package", () => {
  assert.equal(manifest.private, true);
  assert.deepEqual(Object.keys(manifest).sort(), allowedRootKeys);
  assert.equal(manifest.dependencies, undefined);

  const lockRoot = lock.packages?.[""];
  assert.ok(lockRoot, "package-lock is missing its root package record");
  assert.equal(lockRoot.dependencies, undefined);
  assert.deepEqual(lockRoot.devDependencies, manifest.devDependencies);
  assert.deepEqual(lockRoot.workspaces, manifest.workspaces);
});

function lockedPaths(name) {
  return Object.keys(lock.packages).filter((path) =>
    path.endsWith(`node_modules/${name}`),
  );
}

// The copy that the package at `path` loads: the nearest node_modules wins.
function resolvedFrom(path, name) {
  let from = path;
  for (;;) {
    const nested = `${from}/node_modules/${name}`;
    if (lock.packages[nested]) return nested;
    const parent = from.lastIndexOf("/node_modules/");
    if (parent < 0) return `node_modules/${name}`;
    from = from.slice(0, parent);
  }
}

function followsRange(version, range) {
  const rule = /^(\^?)(\d+)\.(\d+)\.(\d+)$/.exec(range);
  assert.ok(rule, `unsupported override range ${range}`);
  if (rule[1] === "") return version === range;
  const locked = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!locked) return false;
  const want = rule.slice(2).map(Number);
  const have = locked.slice(1).map(Number);
  // A caret range keeps every number up to the first one that is not zero.
  const fixed = want.findIndex((part) => part !== 0);
  const differs = want.findIndex((part, index) => part !== have[index]);
  return differs < 0 || (differs > fixed && have[differs] > want[differs]);
}

// npm ci installs a lock that was resolved before an override was added, so an
// override only counts once the lock follows it.
test("every npm override is in effect in the lock", () => {
  const check = (path, range) => {
    const version = lock.packages[path]?.version;
    assert.ok(
      followsRange(version, range),
      `${path} is ${version}, the override asks for ${range}`,
    );
  };
  for (const [name, rule] of Object.entries(manifest.overrides)) {
    const paths = lockedPaths(name);
    assert.ok(paths.length > 0, `${name} has an override but is not locked`);
    for (const path of paths) {
      if (typeof rule === "string") {
        check(path, rule);
      } else {
        for (const [dependency, range] of Object.entries(rule))
          check(resolvedFrom(path, dependency), range);
      }
    }
  }
});

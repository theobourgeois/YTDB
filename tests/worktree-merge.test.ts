import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeWorktreeSets } from "../src/lib/migrations/merge";
import type { MigrationOrigin, MigrationSet, MigrationStep } from "../src/lib/migrations/types";

const dev: MigrationOrigin = { branch: "dev", path: "/repo" };
const featureA: MigrationOrigin = { branch: "t3/a", path: "/wt/a" };
const featureB: MigrationOrigin = { branch: "t3/b", path: "/wt/b" };

function step(version: string, sql = `-- ${version}`): MigrationStep {
  return {
    version,
    name: `step ${version}`,
    applyPath: `apply/${version}.sql`,
    applySql: sql,
    checksum: sql,
    transaction: "wrapped-by-ytdb",
  } as MigrationStep;
}

function set(name: string, steps: MigrationStep[], importedAt = 1): MigrationSet {
  return { id: `repo:${name}`, name, importedAt, steps, skipped: [] };
}

test("a worktree's copy that matches the saved folder changes nothing", () => {
  const base = set("careers", [step("0001")]);
  const [merged] = mergeWorktreeSets([base], dev, [{ origin: featureA, set: set("careers", [step("0001")], 99) }]);
  assert.equal(merged, base);
});

test("new versions from a worktree are added and tagged with its branch", () => {
  const base = set("careers", [step("0001"), step("0002")]);
  const [merged] = mergeWorktreeSets([base], dev, [
    { origin: featureA, set: set("careers", [step("0001"), step("0002"), step("0003")], 5) },
  ]);
  assert.deepEqual(merged.steps.map((item) => item.version), ["0001", "0002", "0003"]);
  assert.equal(merged.steps[0].origins, undefined);
  assert.deepEqual(merged.steps[2].origins, [featureA]);
  assert.deepEqual(merged.origins, [featureA]);
  assert.equal(merged.importedAt, 5);
  assert.equal(merged.conflicts, undefined);
});

test("a set only worktrees have is listed, with every worktree that holds it", () => {
  const merged = mergeWorktreeSets([], dev, [
    { origin: featureA, set: set("polls", [step("0001")], 1) },
    { origin: featureB, set: set("polls", [step("0001")], 2) },
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].steps[0].origins, [featureB, featureA]);
  assert.deepEqual(merged[0].origins, [featureB, featureA]);
});

test("the saved folder's SQL wins over a worktree's different copy, and says so", () => {
  const [merged] = mergeWorktreeSets([set("careers", [step("0001", "old")])], dev, [
    { origin: featureA, set: set("careers", [step("0001", "new")], 9) },
  ]);
  assert.equal(merged.steps[0].applySql, "old");
  assert.deepEqual(merged.conflicts, [{ version: "0001", used: dev, others: [featureA] }]);
});

test("two worktrees adding the same version differently use the newest and flag it", () => {
  const merged = mergeWorktreeSets([set("careers", [step("0001")])], dev, [
    { origin: featureA, set: set("careers", [step("0001"), step("0002", "a")], 1) },
    { origin: featureB, set: set("careers", [step("0001"), step("0002", "b")], 2) },
  ]);
  assert.equal(merged[0].steps[1].applySql, "b");
  assert.deepEqual(merged[0].conflicts, [{ version: "0002", used: featureB, others: [featureA] }]);
});

test("versions sort numerically after merging", () => {
  const [merged] = mergeWorktreeSets([set("x", [step("0009")])], dev, [
    { origin: featureA, set: set("x", [step("0010"), step("0002")]) },
  ]);
  assert.deepEqual(merged.steps.map((item) => item.version), ["0002", "0009", "0010"]);
});

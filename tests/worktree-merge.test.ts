import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeWorktreeSets } from "../src/lib/migrations/merge";
import { alignToLedgers, summarize } from "../src/lib/migrations/status";
import type { LedgerResult, MigrationOrigin, MigrationSet, MigrationStep } from "../src/lib/migrations/types";

const dev: MigrationOrigin = { branch: "dev", path: "/repo" };
const featureA: MigrationOrigin = { branch: "t3/a", path: "/wt/a" };
const featureB: MigrationOrigin = { branch: "t3/b", path: "/wt/b" };

function step(version: string, sql = `-- ${version}`, name = `step ${version}`): MigrationStep {
  return {
    version,
    name,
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

function ledger(setName: string, versions: string[]): LedgerResult {
  return {
    initialized: true,
    schema: "maintenance",
    entries: versions.map((version) => ({
      version,
      name: "",
      checksum: "",
      setName,
      appliedAt: "",
      durationMs: null,
      appliedBy: null,
    })),
  };
}

test("a migration one branch renumbered is listed once, under the first version seen", () => {
  const merged = mergeWorktreeSets([set("watches", [step("0001")])], dev, [
    { origin: featureA, set: set("watches", [step("0001"), step("0004", "add subs", "subs")], 2) },
    { origin: featureB, set: set("watches", [step("0001"), step("0005", "add subs", "subs")], 1) },
  ]);
  assert.deepEqual(merged[0].steps.map((item) => item.version), ["0001", "0004"]);
  assert.deepEqual(merged[0].steps[1].aliases, ["0005"]);
  assert.deepEqual(merged[0].steps[1].origins, [featureA, featureB]);
  assert.equal(merged[0].conflicts, undefined);
});

test("a branch renumbering a version the saved folder has adds nothing new", () => {
  const [merged] = mergeWorktreeSets([set("watches", [step("0004", "add subs", "subs")])], dev, [
    { origin: featureA, set: set("watches", [step("0005", "add subs", "subs")], 9) },
  ]);
  assert.deepEqual(merged.steps.map((item) => item.version), ["0004"]);
  assert.deepEqual(merged.steps[0].aliases, ["0005"]);
  assert.equal(merged.origins, undefined);
  assert.equal(merged.importedAt, 1);
});

test("the same SQL under another name is a different migration", () => {
  const [merged] = mergeWorktreeSets([set("x", [step("0001", "same", "one")])], dev, [
    { origin: featureA, set: set("x", [step("0002", "same", "two")]) },
  ]);
  assert.deepEqual(merged.steps.map((item) => item.version), ["0001", "0002"]);
});

test("a renumbered step takes the version the ledger ran it as", () => {
  const merged = set("watches", [step("0001"), { ...step("0005", "add subs", "subs"), aliases: ["0004"] }]);
  const [aligned] = alignToLedgers([merged], [ledger("watches", ["0001", "0004"])]);
  assert.deepEqual(aligned.steps.map((item) => item.version), ["0001", "0004"]);
  assert.deepEqual(aligned.steps[1].aliases, ["0005"]);
  assert.deepEqual(summarize(aligned, ledger("watches", ["0001", "0004"])), {
    total: 2,
    applied: 2,
    drifted: 0,
    pending: 0,
    foreign: 0,
  });
});

test("a renumbered step never takes a version another step holds", () => {
  const merged = set("watches", [step("0004", "other"), { ...step("0005", "add subs", "subs"), aliases: ["0004"] }]);
  const [aligned] = alignToLedgers([merged], [ledger("watches", ["0004"])]);
  assert.equal(aligned, merged);
});

test("sets with nothing renumbered come back as they were", () => {
  const plain = set("x", [step("0001")]);
  assert.equal(alignToLedgers([plain], [ledger("x", ["0001"])])[0], plain);
});

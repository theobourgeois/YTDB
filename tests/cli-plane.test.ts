import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { closePools } from "../src/lib/db/pool";
import { pickProject, readProjects, syncProjects } from "../src/cli/config";
import { detail, readSnapshot, rehearse, runSteps, status, timeline } from "../src/cli/plane";

const admin = process.env.YTDB_TEST_DATABASE_URL!;
assert.match(admin, /^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/postgres$/);
const urlFor = (name: string) => admin.replace(/\/postgres$/, `/${name}`);

let root = "";
let main = "";
let feature = "";

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
}

async function writeStep(checkout: string, set: string, file: string, apply: string, revert?: string) {
  const dir = join(checkout, "db", "migrations", set);
  await mkdir(join(dir, "apply"), { recursive: true });
  await writeFile(join(dir, "apply", file), apply);
  if (revert !== undefined) {
    await mkdir(join(dir, "revert"), { recursive: true });
    await writeFile(join(dir, "revert", file), revert);
  }
}

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ytdb-cli-")));
  main = join(root, "repo");
  feature = join(root, "feature");
  const client = new Client({ connectionString: admin });
  await client.connect();
  for (const name of ["cli_dev", "cli_prod"]) {
    await client.query(`DROP DATABASE IF EXISTS ${name}`);
    await client.query(`CREATE DATABASE ${name}`);
  }
  await client.end();

  await mkdir(main);
  git(main, "init", "-q", "-b", "main");
  await writeStep(main, "widgets", "0001_create.sql", "CREATE TABLE widgets (id int);", "DROP TABLE widgets;");
  await writeFile(join(main, "db", "migrations", "widgets", "README.md"), "# Widgets\nApply before the widget deploy.");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "widgets");
  git(main, "worktree", "add", "-q", "-b", "feature", feature);
  await writeStep(feature, "gadgets", "0001_create.sql", "CREATE TABLE gadgets (id int);", "DROP TABLE gadgets;");
  await writeStep(feature, "gadgets", "0002_column.sql", "ALTER TABLE gadgets ADD COLUMN name text;", "ALTER TABLE gadgets DROP COLUMN name;");

  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      projects: [
        {
          name: "app",
          migrations: join(main, "db", "migrations"),
          environments: [
            { name: "dev", url: urlFor("cli_dev") },
            { name: "prod", urlEnv: "YTDB_TEST_PROD_URL" },
          ],
        },
      ],
    }),
    { mode: 0o600 },
  );
  process.env.YTDB_CONFIG = config;
  process.env.YTDB_TEST_PROD_URL = urlFor("cli_prod");
});

after(async () => {
  await closePools();
  await rm(root, { recursive: true, force: true });
});

async function snapshotIn(cwd: string) {
  const { projects, warning } = await readProjects();
  assert.equal(warning, null);
  const { project, checkout } = await pickProject(projects, join(cwd, "db"));
  return readSnapshot(project, checkout);
}

test("a worktree's status lists only the migrations its branch adds", async () => {
  const snapshot = await snapshotIn(feature);
  assert.equal(snapshot.branch?.name, "feature");
  assert.deepEqual(snapshot.branch?.sets, ["gadgets"]);
  const result = status(snapshot);
  assert.equal(result.scope, "branch");
  assert.deepEqual(result.sets.map((set) => set.name), ["gadgets"]);
  assert.equal(result.pendingElsewhere, 1);
  assert.equal(snapshot.project.environments.find((item) => item.name === "prod")?.protected, true);
});

test("the main checkout falls back to everything still pending", async () => {
  const result = status(await snapshotIn(main));
  assert.equal(result.scope, "pending");
  assert.deepEqual(result.sets.map((set) => set.name), ["widgets"]);
  assert.equal(result.sets[0].note, "# Widgets\nApply before the widget deploy.");
});

test("apply runs a range on dev, and prod refuses without confirmation", async () => {
  let snapshot = await snapshotIn(feature);
  const first = await runSteps(snapshot, "apply", { set: "gadgets", environment: "dev", to: "0001" });
  assert.deepEqual(first.steps.map((step) => [step.version, step.status]), [["0001", "ok"]]);

  await assert.rejects(runSteps(snapshot, "apply", { set: "gadgets", environment: "prod" }), /prod is protected/);
  await assert.rejects(
    runSteps(snapshot, "apply", { set: "gadgets", environment: "prod", confirm: "dev" }),
    /prod is protected/,
  );

  snapshot = await snapshotIn(feature);
  const rest = await runSteps(snapshot, "apply", { set: "gadgets", environment: "dev" });
  assert.deepEqual(rest.steps.map((step) => step.version), ["0002"]);

  snapshot = await snapshotIn(feature);
  const steps = detail(snapshot, "gadgets", false).steps;
  assert.deepEqual(
    steps.map((step) => step.environments.map((item) => `${item.environment}:${item.status}`)),
    [["dev:applied", "prod:pending"], ["dev:applied", "prod:pending"]],
  );
});

test("a dry run proves the SQL without keeping it", async () => {
  const snapshot = await snapshotIn(feature);
  const { result } = await rehearse(snapshot, { set: "gadgets", environment: "prod", confirm: "prod" });
  assert.equal(result.failed, null);
  assert.equal(result.steps.length, 2);
  const after = await snapshotIn(feature);
  assert.equal(detail(after, "gadgets", false).steps[0].environments[1].status, "pending");
});

test("a step older than one already run is held back unless allowed", async () => {
  const snapshot = await snapshotIn(feature);
  await runSteps(snapshot, "apply", { set: "gadgets", environment: "prod", confirm: "prod", versions: ["0002"], recordOnly: true });
  const later = await snapshotIn(feature);
  await assert.rejects(
    runSteps(later, "apply", { set: "gadgets", environment: "prod", confirm: "prod" }),
    /0001 come before 0002/,
  );
  const outcome = await runSteps(later, "apply", {
    set: "gadgets",
    environment: "prod",
    confirm: "prod",
    allowOutOfOrder: true,
  });
  assert.deepEqual(outcome.steps.map((step) => [step.version, step.status]), [["0001", "ok"]]);
});

test("revert goes newest first down to the version asked for, and the timeline merges environments", async () => {
  const snapshot = await snapshotIn(feature);
  const outcome = await runSteps(snapshot, "revert", { set: "gadgets", environment: "dev", to: "0002" });
  assert.deepEqual(outcome.steps.map((step) => step.version), ["0002"]);

  const { events, errors } = await timeline(snapshot.project, { set: "gadgets" });
  assert.deepEqual(errors, []);
  assert.equal(events[0].environment, "dev");
  assert.equal(events[0].kind, "reverted");
  assert.deepEqual(new Set(events.map((event) => event.environment)), new Set(["dev", "prod"]));
});

test("a failing step stops the run and skips the rest", async () => {
  await writeStep(feature, "broken", "0001_bad.sql", "SELECT * FROM no_such_table;");
  await writeStep(feature, "broken", "0002_fine.sql", "SELECT 1;");
  const snapshot = await snapshotIn(feature);
  const outcome = await runSteps(snapshot, "apply", { set: "broken", environment: "dev" });
  assert.deepEqual(outcome.steps.map((step) => step.status), ["failed", "skipped"]);
  assert.match(outcome.steps[0].error ?? "", /no_such_table/);
});

async function withConfig<T>(path: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.YTDB_CONFIG;
  process.env.YTDB_CONFIG = path;
  try {
    return await run();
  } finally {
    process.env.YTDB_CONFIG = previous;
  }
}

test("saving from the browser merges into the file and keeps what was written by hand", async () => {
  const path = join(root, "sync", "config.json");
  const migrations = join(main, "db", "migrations");
  await mkdir(join(root, "sync"));
  await writeFile(
    path,
    JSON.stringify({
      editor: "kept",
      projects: [
        { name: "other", migrations: join(root, "elsewhere"), environments: [{ name: "x", url: "postgres://x" }] },
        {
          name: "mine",
          base: "develop",
          migrations,
          environments: [
            { name: "dev", url: "postgres://old", protected: true },
            { name: "ci", urlEnv: "CI_DATABASE_URL" },
          ],
        },
      ],
    }),
  );
  const exported = [
    {
      migrations: `${migrations}/`,
      ledgerSchema: "maintenance",
      environments: [
        { name: "dev", url: "postgres://user:secret@localhost/dev" },
        { name: "Production", url: "postgres://prod" },
      ],
    },
  ];

  await withConfig(path, async () => {
    const preview = await syncProjects(exported, false);
    assert.equal(preview.written, false);
    assert.deepEqual(preview.kept, ["other"]);
    assert.equal(preview.projects[0].name, "mine");
    assert.equal(preview.projects[0].state, "changed");
    assert.deepEqual(preview.projects[0].environments, [
      { name: "dev", protected: true, fromVariable: false },
      { name: "Production", protected: true, fromVariable: false },
      { name: "ci", protected: false, fromVariable: true },
    ]);
    assert.match(await readFile(path, "utf8"), /postgres:\/\/old/);

    await syncProjects(exported, true);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.editor, "kept");
    assert.deepEqual(saved.projects.map((item: { name: string }) => item.name), ["other", "mine"]);
    assert.equal(saved.projects[1].base, "develop");
    assert.equal(saved.projects[1].environments[0].url, "postgres://user:secret@localhost/dev");
    assert.deepEqual(saved.projects[1].environments[2], { name: "ci", urlEnv: "CI_DATABASE_URL" });

    assert.equal((await syncProjects(exported, false)).projects[0].state, "same");
    const unprotected = [{ ...exported[0], environments: [{ ...exported[0].environments[0], protected: false }] }];
    assert.equal((await syncProjects(unprotected, false)).projects[0].state, "changed");
  });
});

test("a new file is named after the repository, and a broken one is left alone", async () => {
  const path = join(root, "fresh", "config.json");
  const exported = [
    { migrations: join(main, "db", "migrations"), ledgerSchema: "maintenance", environments: [{ name: "main", url: "postgres://m" }] },
  ];
  await withConfig(path, async () => {
    const preview = await syncProjects(exported, false);
    assert.equal(preview.exists, false);
    assert.equal(preview.projects[0].state, "new");
    assert.equal(preview.projects[0].name, "repo");
    assert.equal(preview.projects[0].environments[0].protected, true);
    await syncProjects(exported, true);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await writeFile(path, "{ not json");
    await assert.rejects(syncProjects(exported, true), /left alone/);
    assert.equal(await readFile(path, "utf8"), "{ not json");
  });
});

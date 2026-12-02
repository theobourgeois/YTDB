import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "pg";
import { closePools } from "../src/lib/db/pool";
import { pickProject, readProjects, syncProjects } from "../src/cli/config";
import { main as runCli } from "../src/cli/main";
import { createServer } from "../src/cli/mcp";
import { detail, readSnapshot, rehearse, runSteps, status, timeline } from "../src/cli/plane";
import { formatRelease } from "../src/cli/format";
import { parseRolloutNote, release } from "../src/cli/release";
import type { Project } from "../src/cli/config";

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

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

/** An agent session over an in-memory link; `answer` plays the person when the server asks. */
async function agent(answer?: (message: string) => { action: "accept" | "decline" | "cancel"; content?: Record<string, string> }) {
  const client = new McpClient({ name: "test", version: "0" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  const asked: string[] = [];
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const message = String(request.params.message);
      asked.push(message);
      return answer(message);
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer("test");
  await server.connect(serverSide);
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: { cwd: join(feature, "db"), ...args } })) as ToolResult;
    return { error: result.isError === true, text: result.content.map((item) => item.text).join("\n") };
  };
  return { call, asked, close: () => client.close() };
}

async function stepState(set: string, environment: string): Promise<string[]> {
  const snapshot = await snapshotIn(feature);
  return detail(snapshot, set, false).steps.map(
    (step) => step.environments.find((item) => item.environment === environment)!.status,
  );
}

test("apply never reaches a protected environment, and apply_protected only reaches protected ones", async () => {
  await writeStep(feature, "tools", "0001_create.sql", "CREATE TABLE tools (id int);", "DROP TABLE tools;");
  const session = await agent();
  try {
    const plain = await session.call("apply", { set: "tools", environment: "prod" });
    assert.equal(plain.error, true);
    assert.match(plain.text, /apply_protected/);
    const wrongTool = await session.call("apply_protected", { set: "tools", environment: "dev", confirm: "dev" });
    assert.match(wrongTool.text, /not protected; use apply/);
    const wrongName = await session.call("apply_protected", { set: "tools", environment: "prod", confirm: "dev" });
    assert.match(wrongName.text, /pass confirm: "prod"/);
    assert.deepEqual(await stepState("tools", "prod"), ["pending"]);

    const dev = await session.call("apply", { set: "tools", environment: "dev" });
    assert.equal(dev.error, false, dev.text);
    assert.deepEqual(await stepState("tools", "dev"), ["applied"]);

    // Without a way to ask the person, the confirm the agent passes is the gate.
    const prod = await session.call("apply_protected", { set: "tools", environment: "prod", confirm: "prod" });
    assert.equal(prod.error, false, prod.text);
    assert.deepEqual(await stepState("tools", "prod"), ["applied"]);
  } finally {
    await session.close();
  }
});

test("a client that can ask puts the exact steps to the person, and only their typed name runs them", async () => {
  await writeStep(feature, "parts", "0001_create.sql", "CREATE TABLE parts (id int);", "DROP TABLE parts;");
  await writeStep(feature, "parts", "0002_column.sql", "ALTER TABLE parts ADD COLUMN name text;", "ALTER TABLE parts DROP COLUMN name;");
  let reply: { action: "accept" | "decline"; content?: Record<string, string> } = { action: "decline" };
  const session = await agent(() => reply);
  try {
    const declined = await session.call("apply_protected", { set: "parts", environment: "prod", confirm: "prod" });
    assert.match(declined.text, /did not approve/);
    assert.match(session.asked[0], /Apply 2 steps of parts on prod \(protected\)/);
    assert.match(session.asked[0], /0001 create\n {2}0002 column/);

    reply = { action: "accept", content: { confirm: "dev" } };
    assert.match((await session.call("apply_protected", { set: "parts", environment: "prod", confirm: "prod" })).text, /did not match/);
    assert.deepEqual(await stepState("parts", "prod"), ["pending", "pending"]);

    reply = { action: "accept", content: { confirm: "prod" } };
    const approved = await session.call("apply_protected", { set: "parts", environment: "prod", confirm: "prod", to: "0001" });
    assert.equal(approved.error, false, approved.text);
    assert.deepEqual(await stepState("parts", "prod"), ["applied", "pending"]);

    const asked = session.asked.length;
    const revert = await session.call("revert_protected", { set: "parts", environment: "prod", confirm: "prod" });
    assert.equal(revert.error, false, revert.text);
    assert.match(session.asked[asked], /Revert 1 step of parts on prod/);
    assert.deepEqual(await stepState("parts", "prod"), ["pending", "pending"]);
  } finally {
    await session.close();
  }
});

test("the terminal commands show the plan and refuse to run unasked without a terminal", async () => {
  await writeStep(feature, "bolts", "0001_create.sql", "CREATE TABLE bolts (id int);", "DROP TABLE bolts;");
  const cwd = process.cwd();
  const errors: string[] = [];
  const write = console.error;
  const log = console.log;
  console.error = (...items: unknown[]) => void errors.push(items.join(" "));
  console.log = () => {};
  process.chdir(feature);
  try {
    assert.equal(await runCli(["apply", "bolts", "--env", "dev"], "test"), 1);
    assert.match(errors.join("\n"), /Apply 1 step of bolts on dev:\n {2}0001 create[\s\S]*pass --yes/);
    assert.equal(await runCli(["apply", "bolts", "--env", "prod", "--yes"], "test"), 1);
    assert.match(errors.at(-1) ?? "", /pass --confirm prod/);
    assert.equal(await runCli(["apply", "bolts", "--env", "prod", "--confirm", "dev"], "test"), 1);
    assert.deepEqual(await stepState("bolts", "dev"), ["pending"]);
    assert.deepEqual(await stepState("bolts", "prod"), ["pending"]);

    assert.equal(await runCli(["apply", "bolts", "--env", "dev", "--yes"], "test"), 0);
    assert.equal(await runCli(["apply", "bolts", "--env", "prod", "--confirm", "prod"], "test"), 0);
    assert.deepEqual(await stepState("bolts", "prod"), ["applied"]);
    assert.equal(await runCli(["revert", "bolts", "--env", "dev", "--yes"], "test"), 0);
    assert.deepEqual(await stepState("bolts", "dev"), ["pending"]);
  } finally {
    process.chdir(cwd);
    console.error = write;
    console.log = log;
  }
});

test("a README splits into before, after, rollout and revert by its headings", () => {
  const note = parseRolloutNote(
    [
      "# Feeds",
      "Calendar feeds.",
      "## Before deploying the code",
      "1. Apply 0001.",
      "### Studio server",
      "Restart it.",
      "## After applying",
      "Check the table.",
      "## After deploying the code",
      "```sql",
      "# not a heading",
      "```",
      "## Revert order",
      "0002 then 0001.",
      "## Tables",
      "Just notes.",
    ].join("\n"),
  );
  assert.deepEqual(note.before, [{ heading: "Before deploying the code", body: "1. Apply 0001.\n### Studio server\nRestart it." }]);
  assert.deepEqual(note.rollout.map((section) => section.heading), ["After applying"]);
  assert.deepEqual(note.after, [{ heading: "After deploying the code", body: "```sql\n# not a heading\n```" }]);
  assert.deepEqual(note.revert.map((section) => section.heading), ["Revert order"]);
  assert.equal(note.unsorted, false);

  assert.deepEqual(parseRolloutNote("# Multi-account rollout (per environment)\n1. Apply 0001.").rollout, [
    { heading: "Multi-account rollout (per environment)", body: "1. Apply 0001." },
  ]);
  assert.equal(parseRolloutNote("# Widgets\nApply before the widget deploy.").unsorted, true);
});

test("release lists what the head branch brings, where each environment stands, and the README's steps", async () => {
  const origin = join(root, "release-origin.git");
  const clone = join(root, "release");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  await mkdir(clone);
  git(clone, "init", "-q", "-b", "main");
  git(clone, "remote", "add", "origin", origin);
  await writeStep(clone, "older", "0001_create.sql", "CREATE TABLE older (id int);", "DROP TABLE older;");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "older");
  git(clone, "push", "-q", "origin", "main", "main:dev");
  git(clone, "checkout", "-q", "-b", "dev");
  await writeStep(clone, "feeds", "0001_create.sql", "CREATE TABLE feeds (id int);", "DROP TABLE feeds;");
  await writeStep(clone, "feeds", "0002_token.sql", "ALTER TABLE feeds ADD COLUMN token text;");
  await writeFile(
    join(clone, "db", "migrations", "feeds", "README.md"),
    "# Feeds\n\n## Before deploying the code\nApply 0001 and 0002.\n\n## After deploying the code\nBackfill tokens.\n\n## Revert\n0002 first.\n",
  );
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "Add calendar feeds");
  git(clone, "push", "-q", "origin", "dev");

  const project: Project = {
    name: "release-app",
    migrations: join(clone, "db", "migrations"),
    ledgerSchema: "ytdb",
    base: null,
    release: {},
    environments: [
      { name: "dev", url: urlFor("cli_dev"), protected: false },
      { name: "prod", url: urlFor("cli_prod"), protected: true },
    ],
  };
  await runSteps(await readSnapshot(project, clone), "apply", { set: "feeds", environment: "dev", to: "0001" });

  const plan = await release(project);
  assert.equal(plan.head.ref, "origin/dev");
  assert.equal(plan.base.ref, "origin/main");
  assert.deepEqual(plan.sets.map((set) => set.name), ["feeds"]);
  const [feeds] = plan.sets;
  assert.deepEqual(
    feeds.steps.map((step) => [step.version, step.states.map((item) => item.state), step.hasRevert]),
    [
      ["0001", ["applied", "pending"], true],
      ["0002", ["pending", "pending"], false],
    ],
  );
  assert.deepEqual(feeds.steps[0].sources.map((source) => source.kind === "commit" && source.subject), ["Add calendar feeds"]);
  assert.equal(feeds.rollout?.before[0].body, "Apply 0001 and 0002.");
  assert.equal(feeds.rollout?.after[0].body, "Backfill tokens.");
  assert.ok(plan.warnings.some((warning) => /not a GitHub repository/.test(warning)));

  const text = formatRelease(plan);
  assert.match(text, /Before deploying:\n {5}Apply 0001 and 0002\./);
  assert.match(text, /After deploying:\n {5}Backfill tokens\./);
  assert.match(text, /dev: feeds \(1 pending\)/);
  assert.match(text, /prod: feeds \(2 pending\)/);
  assert.match(text, /0002 token +dev pending {3}prod pending {2}\(no revert\)/);

  const narrowed = await release(project, { base: "origin/dev" });
  assert.deepEqual(narrowed.sets, []);
});

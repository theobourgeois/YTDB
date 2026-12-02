import { randomUUID } from "node:crypto";
import {
  readLedger,
  readMigrationTimeline,
  rehearseMigrations,
  runMigration,
} from "@/lib/db/migrate";
import { compareVersions } from "@/lib/migrations/parse";
import { branchChanges, readRepo } from "@/lib/migrations/repo";
import {
  alignToLedgers,
  applyPlan,
  foreignEntries,
  ledgerEntry,
  outOfOrderSteps,
  revertPlan,
  scopeLedger,
  selectedApplyPlan,
  selectedRevertPlan,
  stepStatus,
  summarize,
  type RunPlan,
  type SetSummary,
} from "@/lib/migrations/status";
import type { TimelineEvent, TimelineKind } from "@/lib/migrations/timeline";
import type {
  LedgerEntry,
  LedgerResult,
  MigrationDirection,
  MigrationSet,
  MigrationStep,
  RehearsalResult,
  StepStatus,
} from "@/lib/migrations/types";
import { findEnvironment, type Environment, type Project } from "./config";

export type LedgerRead = { environment: string; ledger: LedgerResult | null; error: string | null };

/** What the folder holds and what every environment has run, read once and shared by every answer. */
export type Snapshot = {
  project: Project;
  /** The checkout read, when the command runs inside one; null reads every worktree folded together. */
  checkout: string | null;
  git: { branch: string; commit: string; dirty: boolean } | null;
  branch: { name: string; base: string; sets: string[] } | null;
  sets: MigrationSet[];
  ledgers: LedgerRead[];
};

/** What every environment has run. An environment that cannot be read says why instead of failing the rest. */
export function readLedgers(project: Project): Promise<LedgerRead[]> {
  return Promise.all(
    project.environments.map(async (environment): Promise<LedgerRead> => {
      if (!environment.url) {
        return { environment: environment.name, ledger: null, error: "no connection string" };
      }
      try {
        return { environment: environment.name, ledger: await readLedger(environment.url, project.ledgerSchema), error: null };
      } catch (error) {
        return { environment: environment.name, ledger: null, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}

export async function readSnapshot(project: Project, checkout: string | null): Promise<Snapshot> {
  const [repo, changes, ledgers] = await Promise.all([
    readRepo(project.migrations, checkout),
    checkout ? branchChanges(project.migrations, checkout, project.base) : Promise.resolve(null),
    readLedgers(project),
  ]);
  return {
    project,
    checkout: repo.checkout,
    git: repo.git,
    branch: changes ? { name: changes.branch, base: changes.base, sets: changes.names } : null,
    sets: alignToLedgers(repo.sets, ledgers.map((read) => read.ledger)),
    ledgers,
  };
}

function ledgerFor(snapshot: Snapshot, environment: string): LedgerRead {
  return snapshot.ledgers.find((read) => read.environment === environment)!;
}

export function findSet(snapshot: Snapshot, name: string): MigrationSet {
  const set = snapshot.sets.find((item) => item.name.toLowerCase() === name.toLowerCase());
  if (set) return set;
  const close = snapshot.sets
    .filter((item) => item.name.toLowerCase().includes(name.toLowerCase()))
    .map((item) => item.name)
    .slice(0, 8);
  throw new Error(`No migration "${name}"${close.length ? `. Did you mean: ${close.join(", ")}` : ""}`);
}

export type Standing = { environment: string; summary: SetSummary | null; error: string | null };

export type SetStatus = {
  name: string;
  onBranch: boolean;
  steps: number;
  note: string | null;
  standings: Standing[];
};

export type StatusScope = "branch" | "pending" | "all";

function standings(snapshot: Snapshot, set: MigrationSet): Standing[] {
  return snapshot.ledgers.map((read) => ({
    environment: read.environment,
    summary: read.ledger ? summarize(set, read.ledger) : null,
    error: read.error,
  }));
}

function needsWork(standing: Standing): boolean {
  return !standing.summary || standing.summary.pending > 0 || standing.summary.drifted > 0;
}

export type Status = {
  scope: StatusScope;
  sets: SetStatus[];
  /** Sets outside the scope that some environment still has to run. */
  pendingElsewhere: number;
};

/**
 * The sets worth looking at. `branch` is what the checkout has added or changed;
 * with nothing there it falls back to `pending`, everything some environment
 * still has to run.
 */
export function status(snapshot: Snapshot, requested?: StatusScope): Status {
  const onBranch = new Set(snapshot.branch?.sets ?? []);
  const all = snapshot.sets
    .map((set) => ({
      name: set.name,
      onBranch: onBranch.has(set.name),
      steps: set.steps.length,
      note: set.note ?? null,
      standings: standings(snapshot, set),
    }))
    .sort((a, b) => Number(b.onBranch) - Number(a.onBranch) || a.name.localeCompare(b.name));
  const pending = all.filter((set) => set.standings.some(needsWork));

  let scope = requested ?? (onBranch.size > 0 ? "branch" : "pending");
  if (scope === "branch" && onBranch.size === 0 && !requested) scope = "pending";
  const sets = scope === "all" ? all : scope === "branch" ? all.filter((set) => set.onBranch) : pending;
  const shown = new Set(sets.map((set) => set.name));
  return { scope, sets, pendingElsewhere: pending.filter((set) => !shown.has(set.name)).length };
}

export type StepDetail = {
  version: string;
  name: string;
  applyPath: string;
  revertPath: string | null;
  transaction: MigrationStep["transaction"];
  environments: { environment: string; status: StepStatus; appliedAt: string | null; appliedBy: string | null }[];
  applySql?: string;
  revertSql?: string;
};

export type MigrationDetail = {
  name: string;
  onBranch: boolean;
  folder: string | null;
  note: string | null;
  steps: StepDetail[];
  /** Ledger rows no file accounts for, per environment. */
  foreign: { environment: string; entries: Pick<LedgerEntry, "version" | "name" | "appliedAt">[] }[];
  conflicts: string[];
};

export function detail(snapshot: Snapshot, name: string, withSql: boolean): MigrationDetail {
  const set = findSet(snapshot, name);
  const scoped = snapshot.ledgers.map((read) => ({
    environment: read.environment,
    ledger: scopeLedger(read.ledger, set.name),
  }));
  return {
    name: set.name,
    onBranch: snapshot.branch?.sets.includes(set.name) ?? false,
    folder: set.source?.path ?? null,
    note: set.note ?? null,
    steps: set.steps.map((step) => ({
      version: step.version,
      name: step.name,
      applyPath: step.applyPath,
      revertPath: step.revertPath ?? null,
      transaction: step.transaction,
      environments: scoped.map(({ environment, ledger }) => {
        const entry = ledgerEntry(step, ledger);
        return {
          environment,
          status: stepStatus(step, ledger),
          appliedAt: entry?.appliedAt ?? null,
          appliedBy: entry?.appliedBy ?? null,
        };
      }),
      ...(withSql ? { applySql: step.applySql, revertSql: step.revertSql } : {}),
    })),
    foreign: scoped
      .map(({ environment, ledger }) => ({
        environment,
        entries: foreignEntries(set, ledger).map(({ version, name, appliedAt }) => ({ version, name, appliedAt })),
      }))
      .filter((item) => item.entries.length > 0),
    conflicts: (set.conflicts ?? []).map(
      (conflict) =>
        `${conflict.version}: using ${conflict.used.branch}'s copy; ${conflict.others.map((other) => other.branch).join(", ")} differ`,
    ),
  };
}

export type RunRequest = {
  set: string;
  environment: string;
  /** Apply: the last version to run. Revert: the oldest version to revert, after everything newer. */
  to?: string;
  /** Exactly these versions instead of a range. */
  versions?: string[];
  /** Writes or removes the ledger row without running any SQL. */
  recordOnly?: boolean;
  /** The environment's name, required for a protected one. */
  confirm?: string;
  /** Lets an apply run steps older than one this environment already has. */
  allowOutOfOrder?: boolean;
};

export type StepOutcome = {
  version: string;
  name: string;
  status: "ok" | "failed" | "skipped";
  durationMs?: number;
  statements?: number;
  error?: string;
};

export type RunOutcome = {
  environment: string;
  set: string;
  direction: MigrationDirection;
  recordOnly: boolean;
  steps: StepOutcome[];
  /** Why the plan stopped short of what was asked, when it did. */
  blockedBy: string | null;
};

function guard(environment: Environment, confirm: string | undefined): void {
  if (!environment.protected || confirm === environment.name) return;
  throw new Error(
    `${environment.name} is protected. Ask the user, then pass confirm: "${environment.name}" to run against it.`,
  );
}

function plan(
  snapshot: Snapshot,
  set: MigrationSet,
  environment: Environment,
  direction: MigrationDirection,
  request: RunRequest,
): RunPlan {
  const read = ledgerFor(snapshot, environment.name);
  if (!read.ledger) throw new Error(`Could not read ${environment.name}'s ledger: ${read.error ?? "unknown error"}`);
  const ledger = scopeLedger(read.ledger, set.name);
  const versions = request.versions?.length ? new Set(request.versions) : null;
  if (versions) {
    const known = new Set(set.steps.map((step) => step.version));
    const unknown = [...versions].filter((version) => !known.has(version));
    if (unknown.length) throw new Error(`${set.name} has no version ${unknown.join(", ")}`);
  }
  if (request.to !== undefined && !set.steps.some((step) => step.version === request.to)) {
    throw new Error(`${set.name} has no version ${request.to}`);
  }
  if (direction === "apply") {
    return versions ? selectedApplyPlan(set, ledger, versions) : applyPlan(set, ledger, request.to);
  }
  return versions ? selectedRevertPlan(set, ledger, versions) : revertPlan(set, ledger, request.to);
}

/** What a run would do, worked out before anyone is asked to approve it. */
export type PreparedRun = {
  environment: Environment;
  set: MigrationSet;
  direction: MigrationDirection;
  recordOnly: boolean;
  steps: MigrationStep[];
  blockedBy: RunPlan["blockedBy"];
};

/** Resolves a run to its exact steps, refusing out-of-order applies, without touching the database. */
export function prepare(snapshot: Snapshot, direction: MigrationDirection, request: RunRequest): PreparedRun {
  const environment = findEnvironment(snapshot.project, request.environment);
  const set = findSet(snapshot, request.set);
  const { steps, blockedBy } = plan(snapshot, set, environment, direction, request);

  if (direction === "apply" && !request.allowOutOfOrder) {
    const late = outOfOrderSteps(scopeLedger(ledgerFor(snapshot, environment.name).ledger, set.name), steps);
    if (late) {
      throw new Error(
        `${late.steps.map((step) => step.version).join(", ")} come before ${late.after}, which ${environment.name} already has. ` +
          `They were probably merged after it ran and may not expect it. Check, then pass allowOutOfOrder: true.`,
      );
    }
  }
  return { environment, set, direction, recordOnly: request.recordOnly === true, steps, blockedBy };
}

export async function runSteps(
  snapshot: Snapshot,
  direction: MigrationDirection,
  request: RunRequest,
): Promise<RunOutcome> {
  guard(findEnvironment(snapshot.project, request.environment), request.confirm);
  return execute(snapshot, prepare(snapshot, direction, request), request.confirm);
}

/** Runs a prepared plan as it stands. A protected environment still needs its name as `confirm`. */
export async function execute(snapshot: Snapshot, prepared: PreparedRun, confirm: string | undefined): Promise<RunOutcome> {
  const { environment, set, direction, recordOnly, steps, blockedBy } = prepared;
  guard(environment, confirm);
  const outcomes: StepOutcome[] = [];
  let stopped = false;
  for (const step of steps) {
    if (stopped) {
      outcomes.push({ version: step.version, name: step.name, status: "skipped" });
      continue;
    }
    const sql = direction === "apply" ? step.applySql : step.revertSql;
    if (!sql && !recordOnly) {
      outcomes.push({ version: step.version, name: step.name, status: "failed", error: "No revert file for this migration." });
      stopped = true;
      continue;
    }
    try {
      const result = await runMigration(environment.url, {
        runId: randomUUID(),
        direction,
        version: step.version,
        name: step.name,
        checksum: step.checksum,
        setName: set.name,
        sql: sql ?? "",
        revertSql: direction === "apply" ? step.revertSql : undefined,
        ledgerSchema: snapshot.project.ledgerSchema,
        recordOnly,
      });
      outcomes.push({
        version: step.version,
        name: step.name,
        status: "ok",
        durationMs: result.durationMs,
        statements: result.statements,
      });
    } catch (error) {
      outcomes.push({
        version: step.version,
        name: step.name,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      stopped = true;
    }
  }

  return {
    environment: environment.name,
    set: set.name,
    direction,
    recordOnly,
    steps: outcomes,
    blockedBy: blockedBy ? `${blockedBy.version} ${blockedBy.name} has no revert file` : null,
  };
}

export async function rehearse(
  snapshot: Snapshot,
  request: Pick<RunRequest, "set" | "environment" | "to" | "versions" | "confirm">,
): Promise<{ environment: string; set: string; result: RehearsalResult }> {
  const environment = findEnvironment(snapshot.project, request.environment);
  guard(environment, request.confirm);
  const set = findSet(snapshot, request.set);
  const { steps } = plan(snapshot, set, environment, "apply", request);
  if (steps.length === 0) throw new Error(`${environment.name} has nothing pending in ${set.name}.`);
  const result = await rehearseMigrations(environment.url, {
    steps: steps.map((step) => ({ version: step.version, name: step.name, sql: step.applySql })),
  });
  return { environment: environment.name, set: set.name, result };
}

export async function timeline(
  project: Project,
  request: { environment?: string; set?: string; kind?: TimelineKind; limit?: number },
): Promise<{ events: (TimelineEvent & { environment: string })[]; errors: string[] }> {
  const environments = request.environment
    ? [findEnvironment(project, request.environment)]
    : project.environments.filter((environment) => environment.url);
  const errors: string[] = [];
  const pages = await Promise.all(
    environments.map(async (environment) => {
      try {
        const page = await readMigrationTimeline(environment.url, project.ledgerSchema, {
          setName: request.set,
          kind: request.kind,
        });
        return page.events.map((event) => ({ ...event, environment: environment.name }));
      } catch (error) {
        errors.push(`${environment.name}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    }),
  );
  const events = pages
    .flat()
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || compareVersions(b.version, a.version))
    .slice(0, request.limit ?? 20);
  return { events, errors };
}

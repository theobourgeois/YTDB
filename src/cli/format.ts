import type { TimelineEvent } from "@/lib/migrations/timeline";
import type { RehearsalResult } from "@/lib/migrations/types";
import type { MigrationDetail, PreparedRun, RunOutcome, Snapshot, Standing, Status } from "./plane";

/** The first line of a note that says something, trimmed to fit a status row. */
function headline(note: string | null, width = 100): string | null {
  const line = note
    ?.split("\n")
    .map((text) => text.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > width ? `${line.slice(0, width - 1)}…` : line;
}

function standingText(standing: Standing, total: number): string {
  if (!standing.summary) return `${standing.environment} ?`;
  const { applied, drifted, foreign } = standing.summary;
  const marks = [
    drifted ? `${drifted} edited since run` : "",
    foreign ? `${foreign} unknown in ledger` : "",
  ].filter(Boolean);
  const count = applied === total && !drifted ? "✓" : `${applied}/${total}`;
  return `${standing.environment} ${count}${marks.length ? ` (${marks.join(", ")})` : ""}`;
}

/** Local wall-clock time, since these are read by whoever just ran them. */
function stamp(iso: string, withTime = true): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return withTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : day;
}

export function formatHeader(snapshot: Snapshot): string {
  const where = snapshot.branch
    ? snapshot.branch.name === snapshot.branch.base
      ? snapshot.branch.name
      : `${snapshot.branch.name} (vs ${snapshot.branch.base})`
    : snapshot.git
      ? `${snapshot.git.branch}, every worktree`
      : "folder";
  const lines = [`${snapshot.project.name} · ${where}`];
  for (const read of snapshot.ledgers) {
    if (read.error) lines.push(`  ! ${read.environment}: ${read.error}`);
  }
  return lines.join("\n");
}

export function formatStatus(snapshot: Snapshot, status: Status): string {
  const lines = [formatHeader(snapshot), ""];
  const label =
    status.scope === "branch"
      ? "Migrations this branch adds or changes"
      : status.scope === "pending"
        ? "Migrations some environment has not run"
        : "Every migration";
  if (status.sets.length === 0) {
    lines.push(status.scope === "branch" ? "This branch changes no migrations." : `${label}: none.`);
  } else {
    lines.push(`${label}:`);
    const width = Math.min(40, Math.max(...status.sets.map((set) => set.name.length)));
    for (const set of status.sets) {
      const name = set.name.padEnd(width);
      const marker = set.onBranch && status.scope !== "branch" ? "*" : " ";
      lines.push(`${marker} ${name}  ${set.standings.map((standing) => standingText(standing, set.steps)).join("   ")}`);
      const note = headline(set.note);
      if (note) lines.push(`  ${" ".repeat(width)}  ${note}`);
    }
  }
  if (status.pendingElsewhere > 0) {
    lines.push("", `${status.pendingElsewhere} other migration(s) are still pending somewhere (scope "pending" lists them).`);
  }
  return lines.join("\n");
}

export function formatDetail(detail: MigrationDetail): string {
  const lines = [`${detail.name}${detail.onBranch ? " (changed on this branch)" : ""}`];
  if (detail.folder) lines.push(detail.folder);
  if (detail.note) lines.push("", "Note:", detail.note.trim());
  lines.push("", "Steps:");
  for (const step of detail.steps) {
    const states = step.environments
      .map((item) => `${item.environment} ${item.status}${item.appliedAt ? ` ${stamp(item.appliedAt, false)}` : ""}`)
      .join(" · ");
    lines.push(`  ${step.version} ${step.name}  —  ${states}`);
    lines.push(`    apply: ${step.applyPath}${step.revertPath ? `  revert: ${step.revertPath}` : "  (no revert file)"}`);
    if (step.transaction === "unwrapped") lines.push("    runs outside a transaction (ytdb:no-transaction)");
    if (step.applySql !== undefined) lines.push("", indent(step.applySql.trim()), "");
    if (step.revertSql) lines.push("    -- revert --", indent(step.revertSql.trim()), "");
  }
  for (const item of detail.foreign) {
    lines.push(
      "",
      `${item.environment} has run versions no file here accounts for: ${item.entries.map((entry) => `${entry.version} ${entry.name}`).join(", ")}`,
    );
  }
  for (const conflict of detail.conflicts) lines.push(`Conflict: ${conflict}`);
  return lines.join("\n");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}

export function formatRun(outcome: RunOutcome): string {
  const verb = outcome.recordOnly
    ? outcome.direction === "apply" ? "Marked" : "Unmarked"
    : outcome.direction === "apply" ? "Applied" : "Reverted";
  if (outcome.steps.length === 0) {
    return `Nothing to ${outcome.direction} in ${outcome.set} on ${outcome.environment}.${outcome.blockedBy ? ` Stopped: ${outcome.blockedBy}.` : ""}`;
  }
  const lines = [`${outcome.set} on ${outcome.environment}:`];
  for (const step of outcome.steps) {
    const text =
      step.status === "ok"
        ? `${verb} in ${step.durationMs}ms`
        : step.status === "failed"
          ? `FAILED: ${step.error}`
          : "skipped";
    lines.push(`  ${step.version} ${step.name} — ${text}`);
  }
  if (outcome.blockedBy) lines.push(`Stopped before ${outcome.blockedBy}.`);
  return lines.join("\n");
}

export function formatRehearsal(environment: string, set: string, result: RehearsalResult): string {
  const lines = [`Dry run of ${set} on ${environment} (rolled back, nothing kept):`];
  for (const step of result.steps) lines.push(`  ${step.version} ok in ${step.durationMs}ms`);
  if (result.failed) lines.push(`  ${result.failed.version} FAILED: ${result.failed.error}`);
  else lines.push("Every step ran cleanly.");
  return lines.join("\n");
}

export function formatTimeline(events: (TimelineEvent & { environment: string })[], errors: string[]): string {
  const lines = events.length
    ? events.map(
        (event) =>
          `${stamp(event.startedAt)}  ${event.environment.padEnd(8)} ${event.kind.padEnd(9)} ${event.setName} ${event.version} ${event.name}` +
          `${event.appliedBy ? `  by ${event.appliedBy}` : ""}${event.error ? `\n    ${event.error}` : ""}`,
      )
    : ["No runs recorded."];
  for (const error of errors) lines.push(`! ${error}`);
  return lines.join("\n");
}

/** The verb a plan is asked about in, like "Apply" or "Mark as reverted". */
export function planVerb(prepared: Pick<PreparedRun, "direction" | "recordOnly">): string {
  if (prepared.recordOnly) return prepared.direction === "apply" ? "Mark as run" : "Mark as not run";
  return prepared.direction === "apply" ? "Apply" : "Revert";
}

/** Exactly which steps a run would touch, for whoever approves it. */
export function formatPlan(prepared: PreparedRun): string {
  const { environment, set, steps, blockedBy } = prepared;
  const where = `${set.name} on ${environment.name}${environment.protected ? " (protected)" : ""}`;
  if (steps.length === 0) {
    return `Nothing to ${prepared.direction} in ${where}.${blockedBy ? ` ${blockedBy.version} ${blockedBy.name} has no revert file.` : ""}`;
  }
  const lines = [`${planVerb(prepared)} ${steps.length} step${steps.length === 1 ? "" : "s"} of ${where}:`];
  for (const step of steps) {
    lines.push(`  ${step.version} ${step.name}${step.transaction === "unwrapped" ? "  (outside a transaction)" : ""}`);
  }
  if (blockedBy) lines.push(`Stops before ${blockedBy.version} ${blockedBy.name}, which has no revert file.`);
  return lines.join("\n");
}

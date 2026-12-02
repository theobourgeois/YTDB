import type { TimelineEvent } from "@/lib/migrations/timeline";
import type { RehearsalResult, StepStatus } from "@/lib/migrations/types";
import type { MigrationDetail, PreparedRun, RunOutcome, Snapshot, Standing, Status } from "./plane";
import type { NoteSection, ReleasePlan, ReleaseSource } from "./release";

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

const STATE_TEXT: Record<StepStatus, string> = {
  applied: "✓",
  pending: "pending",
  drifted: "edited since run",
  unknown: "?",
};

function sourceText(source: ReleaseSource): string {
  if (source.kind === "commit") return `${source.sha.slice(0, 7)} ${source.subject}`;
  const suffix = source.kind === "planned" ? ` (open, ${source.planned === "label" ? "labelled" : "pinned"} for the release)` : "";
  return `#${source.number} ${source.title}${suffix}`;
}

function indentLines(text: string, prefix: string): string[] {
  return text.split("\n").map((line) => (line.trim() ? `${prefix}${line}` : ""));
}

function sectionLines(label: string, sections: NoteSection[]): string[] {
  if (sections.length === 0) return [];
  const lines = [`   ${label}:`];
  for (const section of sections) {
    if (sections.length > 1) lines.push(`     ${section.heading}`);
    lines.push(...indentLines(section.body, "     "));
  }
  return lines;
}

export function formatRelease(plan: ReleasePlan): string {
  const lines = [
    `${plan.project} · release ${plan.head.ref} (${plan.head.sha.slice(0, 7)}) → ${plan.base.ref} (${plan.base.sha.slice(0, 7)})`,
    `${plan.commits} commit(s), ${plan.pullRequests} merged pull request(s).`,
  ];
  for (const failure of plan.ledgerErrors) lines.push(`  ! ${failure.environment}: ${failure.error}`);
  for (const warning of plan.warnings) lines.push(`  ! ${warning}`);
  lines.push("");

  if (plan.sets.length === 0) {
    lines.push("No migrations in this release.");
  } else {
    lines.push("Migrations, in the order they arrived:");
    plan.sets.forEach((set, index) => {
      lines.push("", `${index + 1}. ${set.name}`);
      const width = Math.max(...set.steps.map((step) => `${step.version} ${step.name}`.length));
      for (const step of set.steps) {
        const states = step.states.map((item) => `${item.environment} ${STATE_TEXT[item.state]}`).join("   ");
        const marks = [step.modified ? "edited" : "", step.hasRevert ? "" : "no revert"].filter(Boolean);
        lines.push(`   ${`${step.version} ${step.name}`.padEnd(width)}  ${states}${marks.length ? `  (${marks.join(", ")})` : ""}`);
      }
      const sources = [...new Set(set.steps.flatMap((step) => step.sources.map(sourceText)))];
      lines.push(`   From ${sources.join("; ")}`);
      const rollout = set.rollout;
      if (!rollout) {
        lines.push("   No README beside it, so nothing says what has to happen around the deploy.");
      } else if (rollout.unsorted) {
        lines.push("   README (no Before/After deploying headings):", ...indentLines(set.note!.trim(), "     "));
      } else {
        lines.push(
          ...sectionLines("Before deploying", rollout.before),
          ...sectionLines("Rollout", rollout.rollout),
          ...sectionLines("After deploying", rollout.after),
        );
        if (rollout.revert.length > 0) lines.push(`   Revert: in the README under "${rollout.revert[0].heading}".`);
      }
    });
  }

  const environments = plan.sets[0]?.remaining.map((item) => item.environment) ?? [];
  if (environments.length > 0) {
    lines.push("", "Still to run:");
    for (const environment of environments) {
      if (plan.ledgerErrors.some((item) => item.environment === environment)) {
        lines.push(`  ${environment}: can't tell, its ledger could not be read`);
        continue;
      }
      const owed = plan.sets.flatMap((set) => {
        const item = set.remaining.find((candidate) => candidate.environment === environment);
        if (!item) return [];
        const parts = [
          item.pending ? `${item.pending} pending` : "",
          item.drifted ? `${item.drifted} edited since run` : "",
          item.unknown ? `${item.unknown} unknown` : "",
        ].filter(Boolean);
        return parts.length ? [`${set.name} (${parts.join(", ")})`] : [];
      });
      lines.push(`  ${environment}: ${owed.length ? owed.join(", ") : "nothing"}`);
    }
  }

  if (plan.unplanned.length > 0) {
    lines.push("", "Open pull requests with migrations, not in this release:");
    for (const item of plan.unplanned) lines.push(`  #${item.number} ${item.title} (${item.sets.join(", ")})`);
  }
  return lines.join("\n");
}

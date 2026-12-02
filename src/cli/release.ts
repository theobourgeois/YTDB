import { compareVersions } from "@/lib/migrations/parse";
import type { LedgerResult, StepStatus } from "@/lib/migrations/types";
import { readRelease } from "@/lib/releases/read";
import { DEFAULT_RELEASE_SETTINGS, type ReleaseMigration, type ReleaseSettings } from "@/lib/releases/types";
import type { Project } from "./config";
import { readLedgers, type LedgerRead } from "./plane";

export type NoteSection = { heading: string; body: string };

/** A README split by what each part is for, going by its headings. */
export type RolloutNote = {
  /** Steps that must be done before the code ships, like a migration it reads. */
  before: NoteSection[];
  /** Steps that must wait until the code is live, like a cutover or a backfill. */
  after: NoteSection[];
  /** Steps whose timing the heading does not say: "Rollout", "Apply order", "Deploy". */
  rollout: NoteSection[];
  revert: NoteSection[];
  /** No heading said what any part is for, so the whole note is the only guide. */
  unsorted: boolean;
};

const SECTION_HEADING = /^(#{1,2})\s+(.+?)\s*#*\s*$/;

function kindOf(heading: string): keyof Omit<RolloutNote, "unsorted"> | null {
  if (/\b(revert|roll ?back|undo)/i.test(heading)) return "revert";
  if (/\bbefore\b/i.test(heading)) return "before";
  // "After applying" is still part of running the SQL; only after the code ships is its own step.
  if (/\bafter\b/i.test(heading) && !/\bappl/i.test(heading)) return "after";
  if (/\b(roll ?out|appl(y|ying|ied)|deploy\w*|order|steps)\b/i.test(heading)) return "rollout";
  return null;
}

/**
 * Splits a migration README at its top two heading levels. Deeper headings stay
 * inside the section above them, and a `#` inside a code block is not a heading.
 */
export function parseRolloutNote(note: string): RolloutNote {
  const parsed: RolloutNote = { before: [], after: [], rollout: [], revert: [], unsorted: true };
  let current: { heading: string; lines: string[] } | null = null;
  let fenced = false;
  const close = () => {
    if (!current) return;
    const kind = kindOf(current.heading);
    if (kind) parsed[kind].push({ heading: current.heading, body: current.lines.join("\n").trim() });
  };
  for (const line of note.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : SECTION_HEADING.exec(line);
    if (match) {
      close();
      current = { heading: match[2], lines: [] };
    } else {
      current?.lines.push(line);
    }
  }
  close();
  parsed.unsorted = parsed.before.length + parsed.after.length + parsed.rollout.length === 0;
  return parsed;
}

/** Where a pull request, commit or planned pull request brought a migration in. */
export type ReleaseSource =
  | { kind: "pull-request"; number: number; title: string; url: string; at: string | null }
  | { kind: "commit"; sha: string; subject: string; url: string | null; at: string }
  | { kind: "planned"; number: number; title: string; url: string; planned: "label" | "pinned" };

export type ReleaseStep = {
  version: string;
  name: string;
  path: string;
  /** Edited rather than added by the release, which usually means it already ran somewhere. */
  modified: boolean;
  hasRevert: boolean;
  /** Every change that brought it, oldest first. */
  sources: ReleaseSource[];
  /** Where each environment stands on it. `unknown` when the ledger could not be read. */
  states: { environment: string; state: StepStatus }[];
};

export type ReleaseSetPlan = {
  name: string;
  steps: ReleaseStep[];
  /** The README as the head branch has it. */
  note: string | null;
  rollout: RolloutNote | null;
  /** Steps each environment has not run, or ran before the file changed. */
  remaining: { environment: string; pending: number; drifted: number; unknown: number }[];
};

export type ReleasePlan = {
  project: string;
  repo: string | null;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  commits: number;
  pullRequests: number;
  /** In the order they arrived on the head branch, which is the order to run them. */
  sets: ReleaseSetPlan[];
  /** Open pull requests with migrations that are not marked for this release. */
  unplanned: { number: number; title: string; url: string; sets: string[] }[];
  ledgerErrors: { environment: string; error: string }[];
  warnings: string[];
};

/** Where an environment stands on a file from another branch, matched by set and version, else by name. */
function stateOf(migration: ReleaseMigration, ledger: LedgerResult | null): StepStatus {
  if (!ledger) return "unknown";
  const entries = ledger.entries.filter((entry) => entry.setName === migration.setName);
  const entry =
    entries.find((item) => item.version === migration.version) ?? entries.find((item) => item.name === migration.name);
  if (!entry) return "pending";
  if (migration.checksum && entry.checksum && entry.checksum !== migration.checksum) return "drifted";
  return "applied";
}

function sourceTime(source: ReleaseSource): string {
  return source.kind === "planned" ? "￿" : (source.at ?? "");
}

/**
 * What has to run before the head branch ships to the base: every migration the
 * release adds or changes, where each environment stands on it, and the steps its
 * README gives for before and after the deploy. Nothing is written anywhere.
 */
export async function release(
  project: Project,
  overrides: Partial<Pick<ReleaseSettings, "base" | "head">> = {},
): Promise<ReleasePlan> {
  const given = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value));
  const settings: ReleaseSettings = { ...DEFAULT_RELEASE_SETTINGS, ...project.release, ...given };
  const [read, ledgers] = await Promise.all([
    readRelease({ root: project.migrations, ...settings, pinned: [], migrations: true }),
    readLedgers(project),
  ]);

  const found: { migration: ReleaseMigration; source: ReleaseSource }[] = [
    ...read.pullRequests.flatMap((item) =>
      item.migrations.map((migration) => ({
        migration,
        source: { kind: "pull-request", number: item.number, title: item.title, url: item.url, at: item.mergedAt } as const,
      })),
    ),
    ...read.direct.flatMap((commit) =>
      commit.migrations.map((migration) => ({
        migration,
        source: { kind: "commit", sha: commit.sha, subject: commit.subject, url: commit.url, at: commit.date } as const,
      })),
    ),
    ...read.open
      .filter((item) => item.planned)
      .flatMap((item) =>
        item.migrations.map((migration) => ({
          migration,
          source: { kind: "planned", number: item.number, title: item.title, url: item.url, planned: item.planned! } as const,
        })),
      ),
  ];

  const steps = new Map<string, { migration: ReleaseMigration; sources: ReleaseSource[] }>();
  for (const { migration, source } of found) {
    const key = `${migration.setName}\u0000${migration.version}`;
    const existing = steps.get(key);
    if (existing) existing.sources.push(source);
    else steps.set(key, { migration, sources: [source] });
  }

  const bySet = new Map<string, ReleaseStep[]>();
  for (const { migration, sources } of steps.values()) {
    sources.sort((a, b) => sourceTime(a).localeCompare(sourceTime(b)));
    const step: ReleaseStep = {
      version: migration.version,
      name: migration.name,
      path: migration.path,
      modified: migration.modified,
      hasRevert: migration.hasRevert,
      sources,
      states: ledgers.map((item: LedgerRead) => ({ environment: item.environment, state: stateOf(migration, item.ledger) })),
    };
    bySet.set(migration.setName, [...(bySet.get(migration.setName) ?? []), step]);
  }

  const sets: ReleaseSetPlan[] = [...bySet.entries()]
    .map(([name, setSteps]) => {
      setSteps.sort((a, b) => compareVersions(a.version, b.version));
      const note = read.notes[name] ?? null;
      return {
        name,
        steps: setSteps,
        note,
        rollout: note ? parseRolloutNote(note) : null,
        remaining: ledgers.map((item) => {
          const states = setSteps.map((step) => step.states.find((state) => state.environment === item.environment)?.state);
          return {
            environment: item.environment,
            pending: states.filter((state) => state === "pending").length,
            drifted: states.filter((state) => state === "drifted").length,
            unknown: states.filter((state) => state === "unknown").length,
          };
        }),
      };
    })
    .sort((a, b) => {
      const first = (set: ReleaseSetPlan) =>
        set.steps.map((step) => sourceTime(step.sources[0])).sort()[0] ?? "";
      return first(a).localeCompare(first(b)) || a.name.localeCompare(b.name);
    });

  return {
    project: project.name,
    repo: read.repo ? `${read.repo.owner}/${read.repo.name}` : null,
    base: read.base,
    head: read.head,
    commits: read.commits,
    pullRequests: read.pullRequests.length,
    sets,
    unplanned: read.open
      .filter((item) => !item.planned && item.migrations.length > 0)
      .map((item) => ({
        number: item.number,
        title: item.title,
        url: item.url,
        sets: [...new Set(item.migrations.map((migration) => migration.setName))],
      })),
    ledgerErrors: ledgers.flatMap((item) => (item.error ? [{ environment: item.environment, error: item.error }] : [])),
    warnings: read.warnings,
  };
}

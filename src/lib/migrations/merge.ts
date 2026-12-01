import { compareVersions } from "./parse";
import type { MigrationConflict, MigrationOrigin, MigrationSet, MigrationStep } from "./types";

/** A set as one other worktree has it. */
export type WorktreeCopy = { origin: MigrationOrigin; set: MigrationSet };

function sameSql(left: MigrationStep, right: MigrationStep): boolean {
  return left.checksum === right.checksum && (left.revertSql ?? "") === (right.revertSql ?? "");
}

/**
 * The same migration renumbered: one branch took the next free version, then
 * another landed first and it moved up. The name and SQL survive the move.
 */
function renumbered(left: MigrationStep, right: MigrationStep): boolean {
  return left.version !== right.version && left.name === right.name && sameSql(left, right);
}

function addOrigin(list: MigrationOrigin[], origin: MigrationOrigin): void {
  if (!list.some((item) => item.path === origin.path)) list.push(origin);
}

/**
 * Folds other worktrees' copies of the migrations into the saved folder's, so
 * every branch's work shows in one list. The saved folder's SQL wins wherever it
 * has a version; a version only worktrees have takes the newest copy. Wherever
 * the SQL disagrees, the set says so rather than picking silently.
 */
export function mergeWorktreeSets(
  base: MigrationSet[],
  baseOrigin: MigrationOrigin,
  copies: WorktreeCopy[],
): MigrationSet[] {
  const byName = new Map<string, WorktreeCopy[]>();
  for (const copy of copies) {
    const list = byName.get(copy.set.name) ?? [];
    list.push(copy);
    byName.set(copy.set.name, list);
  }

  const merged = base.map((set) => {
    const extra = byName.get(set.name);
    byName.delete(set.name);
    return extra ? fold(set, baseOrigin, extra) : set;
  });
  for (const extra of byName.values()) {
    const [newest, ...rest] = [...extra].sort((a, b) => b.set.importedAt - a.set.importedAt);
    const seeded: MigrationSet = {
      ...newest.set,
      steps: newest.set.steps.map((step) => ({ ...step, origins: [newest.origin] })),
      origins: [newest.origin],
    };
    merged.push(rest.length > 0 ? fold(seeded, newest.origin, rest) : seeded);
  }
  return merged;
}

function fold(into: MigrationSet, intoOrigin: MigrationOrigin, copies: WorktreeCopy[]): MigrationSet {
  const steps = new Map(into.steps.map((step) => [step.version, step]));
  const conflicts = new Map<string, MigrationConflict>(
    (into.conflicts ?? []).map((conflict) => [conflict.version, conflict]),
  );

  let aliased = false;

  for (const { origin, set } of [...copies].sort((a, b) => b.set.importedAt - a.set.importedAt)) {
    for (const step of set.steps) {
      const existing = steps.get(step.version);
      const moved = existing ? undefined : [...steps.values()].find((item) => renumbered(item, step));
      if (moved) {
        // Listed once, under the version seen first; the ledger decides which number it ran as.
        const aliases = moved.aliases?.includes(step.version)
          ? moved.aliases
          : [...(moved.aliases ?? []), step.version];
        const origins = moved.origins ? [...moved.origins] : undefined;
        if (origins) addOrigin(origins, origin);
        steps.set(moved.version, { ...moved, aliases, origins });
        aliased = true;
      } else if (!existing) {
        steps.set(step.version, { ...step, origins: [origin] });
      } else if (sameSql(existing, step)) {
        if (existing.origins) {
          const origins = [...existing.origins];
          addOrigin(origins, origin);
          steps.set(step.version, { ...existing, origins });
        }
      } else {
        const conflict = conflicts.get(step.version) ?? {
          version: step.version,
          used: existing.origins?.[0] ?? intoOrigin,
          others: [],
        };
        addOrigin(conflict.others, origin);
        conflicts.set(step.version, conflict);
      }
    }
  }

  const ordered = [...steps.values()].sort((a, b) => compareVersions(a.version, b.version));
  const origins: MigrationOrigin[] = [];
  for (const step of ordered) for (const origin of step.origins ?? []) addOrigin(origins, origin);
  // A worktree whose copy matches adds nothing, and must not float the set to the top.
  if (origins.length === 0 && conflicts.size === 0) return aliased ? { ...into, steps: ordered } : into;

  return {
    ...into,
    importedAt: Math.max(into.importedAt, ...copies.map((copy) => copy.set.importedAt)),
    steps: ordered,
    origins: origins.length > 0 ? origins : undefined,
    conflicts:
      conflicts.size > 0
        ? [...conflicts.values()].sort((a, b) => compareVersions(a.version, b.version))
        : undefined,
  };
}

import type { MigrationOrigin } from "@/lib/migrations/types";

/** The worktrees a migration's unmerged SQL comes from, so it can be found again. */
export function BranchTags({ origins, limit = 2 }: { origins?: MigrationOrigin[]; limit?: number }) {
  if (!origins || origins.length === 0) return null;
  const shown = origins.slice(0, limit);
  return (
    <span className="flex min-w-0 shrink items-center gap-1" title={origins.map((item) => item.branch).join("\n")}>
      {shown.map((item) => (
        <span
          key={item.path}
          className="min-w-0 truncate rounded border px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
        >
          {item.branch}
        </span>
      ))}
      {origins.length > shown.length && (
        <span className="shrink-0 text-[10px] font-normal text-muted-foreground">+{origins.length - shown.length}</span>
      )}
    </span>
  );
}

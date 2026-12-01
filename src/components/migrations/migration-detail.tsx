"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCheckIcon, FolderOpenIcon, FolderUploadIcon, StackIcon, MoreIcon, NoteIcon, PencilIcon, PlayIcon, RefreshIcon, TableIcon, WarningIcon, UndoIcon } from "@/components/icons";
import { useExplorerContext } from "@/components/explorer/explorer-provider";
import { useGoToConnection } from "@/components/explorer/use-switch-connection";
import { ViewHeader } from "@/components/explorer/view-header";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useAsync } from "@/hooks/use-async";
import { api } from "@/lib/api";
import { planTransaction } from "@/lib/migrations/sql";
import {
  alignToLedgers,
  applyPlan,
  foreignEntries,
  ledgerEntry,
  newestApplied,
  outOfOrderSteps,
  revertPlan,
  scopeLedger,
  selectedApplyPlan,
  selectedRevertPlan,
  stepStatus,
  summarize,
  type RunPlan,
} from "@/lib/migrations/status";
import {
  LEDGER_TABLE,
  isRepoSetId,
  type LedgerResult,
  type MigrationDirection,
  type MigrationStep,
} from "@/lib/migrations/types";
import { useSharedLayoutPartners, useExplorer } from "@/lib/store/explorer";
import type { MergeReport } from "@/lib/migrations/parse";
import { buildHistory } from "@/lib/migrations/history";
import { describeChanges } from "@/lib/migrations/changes";
import { useMigrationSet, useMigrations, useRepoRoot } from "@/lib/store/migrations";
import { useQueries } from "@/lib/store/queries";
import { cn } from "@/lib/utils";
import { EnvironmentHeader, TargetPicker, type Environment } from "./environment-header";
import { BranchTags } from "./branch-tags";
import { LedgerSchemaDialog } from "./ledger-schema-dialog";
import { MigrationHistory } from "./migration-history";
import { MigrationsFooter, paneOfView, viewOfPane, type MigrationsPane } from "./migrations-footer";
import { parseRoute, routeHref } from "@/lib/routes";
import { MigrationDropZone, useMigrationImport, type FolderDrop } from "./migration-import";
import { MigrationNameDialog } from "./migration-name-dialog";
import { MigrationNoteDialog } from "./note-dialog";
import { Markdown } from "@/components/markdown";
import { MigrationRow, StatusMark, type DriftSource } from "./migration-row";
import { MigrationRunDialog, type RunProgress } from "./run-dialog";
import { SchemaChangesView, changeCounts } from "./schema-changes";
import { useRepo } from "./use-repo";

// The layout engine is large and only the diagram needs it.
const SchemaDiagram = dynamic(() => import("./schema-diagram").then((module) => module.SchemaDiagram), {
  ssr: false,
});

type LedgerRead = { ledger: LedgerResult | null; error: string | null };

type PendingRun = RunPlan & {
  direction: MigrationDirection;
  /** Writes the ledger without running anything, for adopting an existing schema. */
  recordOnly?: boolean;
};

export function MigrationDetail({ setId }: { setId: string }) {
  const router = useRouter();
  const { connection, tables } = useExplorerContext();
  const addFiles = useMigrations((state) => state.addFiles);
  const renameSet = useMigrations((state) => state.renameSet);
  const setNote = useMigrations((state) => state.setNote);
  const removeSet = useMigrations((state) => state.removeSet);
  const removeStep = useMigrations((state) => state.removeStep);
  const recordRun = useMigrations((state) => state.record);
  const ledgerSchema = useMigrations((state) => state.ledgerSchema);
  const setLedgerSchema = useMigrations((state) => state.setLedgerSchema);
  const importedSet = useMigrationSet(setId);
  // A set from the folder is re-read from disk here, the same as on the index,
  // so this page never shows a version of the files that is no longer there.
  const { scope, root, checkout } = useRepoRoot(connection.id);
  const setRepoCheckout = useMigrations((state) => state.setRepoCheckout);
  const repo = useRepo(isRepoSetId(setId) ? root : null, checkout);
  const readSet = isRepoSetId(setId)
    ? (repo.data?.sets.find((candidate) => candidate.id === setId) ?? null)
    : importedSet;
  /** True when the files live on disk and are only ever read here, never edited. */
  const fromDisk = Boolean(readSet?.source);
  const partners = useSharedLayoutPartners(connection.id);
  const setDraft = useQueries((state) => state.setDraft);
  const goToConnection = useGoToConnection();

  // Files, schema and timeline are each a page of their own, so back and forward
  // step between them; this view is rendered by the layout and stays mounted.
  const route = parseRoute(usePathname());
  const pane = paneOfView(route.kind === "migration" ? route.view : undefined);
  const setPane = useCallback(
    (next: MigrationsPane) => {
      if (next === pane) return;
      router.push(routeHref({ kind: "migration", connectionId: connection.id, setId, view: viewOfPane(next) }), {
        scroll: false,
      });
    },
    [pane, router, connection.id, setId],
  );
  /** A file to bring into view once the list is showing again. */
  const scrollToRef = useRef<string | null>(null);
  useEffect(() => {
    const version = scrollToRef.current;
    if (pane !== "migrations" || !version) return;
    scrollToRef.current = null;
    window.requestAnimationFrame(() =>
      document.getElementById(`migration-${version}`)?.scrollIntoView({ block: "start", behavior: "smooth" }),
    );
  }, [pane]);
  const [expanded, setExpanded] = useState<string[]>([]);
  // A link from elsewhere, like the release page, can point at one file with #migration-<version>.
  const hashShownRef = useRef<string | null>(null);
  /** Versions picked with the rows' checkboxes; while any are, the header's actions cover only them. */
  const [selected, setSelected] = useState<string[]>([]);
  const lastPickedRef = useRef<string | null>(null);
  const [pendingRun, setPendingRun] = useState<PendingRun | null>(null);
  const [progress, setProgress] = useState<RunProgress[] | null>(null);
  const [running, setRunning] = useState(false);
  const [rehearsal, setRehearsal] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lastImport, setLastImport] = useState<MergeReport | null>(null);
  const [revertFor, setRevertFor] = useState<string | null>(null);
  const [editingLedger, setEditingLedger] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const revertInputRef = useRef<HTMLInputElement>(null);
  const stopRef = useRef(false);

  const environmentConnections = useMemo(
    () => [connection, ...partners],
    [connection, partners],
  );
  const ledgerKey = environmentConnections.map((item) => item.url).join("|");

  const ledgers = useAsync<Record<string, LedgerRead>>(
    `ledgers:${ledgerSchema}:${ledgerKey}`,
    async (signal) => {
    const reads = await Promise.all(
      environmentConnections.map(async (item): Promise<[string, LedgerRead]> => {
        try {
          return [
            item.id,
            { ledger: await api.ledger(item.url, ledgerSchema, signal), error: null },
          ];
        } catch (caught) {
          if (signal.aborted) throw caught;
          return [
            item.id,
            { ledger: null, error: caught instanceof Error ? caught.message : String(caught) },
          ];
        }
      }),
    );
      return Object.fromEntries(reads);
    },
  );

  // A step another branch renumbered is listed under the version that actually ran.
  const activeSet = useMemo(
    () =>
      readSet &&
      alignToLedgers([readSet], environmentConnections.map((item) => ledgers.data?.[item.id]?.ledger))[0],
    [readSet, environmentConnections, ledgers.data],
  );
  const loadedVersions = activeSet?.steps.map((step) => step.version).join(",") ?? "";
  useEffect(() => {
    const match = /^#migration-(.+)$/.exec(window.location.hash);
    const target = match ? `${setId}:${match[1]}` : null;
    if (!match || pane !== "migrations" || hashShownRef.current === target) return;
    const element = document.getElementById(`migration-${decodeURIComponent(match[1])}`);
    if (!element) return;
    hashShownRef.current = target;
    const version = decodeURIComponent(match[1]);
    window.requestAnimationFrame(() => {
      setExpanded((current) => (current.includes(version) ? current : [...current, version]));
      element.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }, [setId, pane, loadedVersions]);

  const current = ledgers.data?.[connection.id] ?? null;
  // Every folder numbers its files from 0001, so a ledger only means something
  // once it is narrowed to this set's rows.
  const setName = activeSet?.name ?? "";
  const currentLedger = useMemo(
    () => scopeLedger(current?.ledger, setName),
    [current?.ledger, setName],
  );

  const environments = useMemo(
    (): Environment[] =>
      environmentConnections.map((item) => {
        const read = ledgers.data?.[item.id] ?? null;
        const ledger = scopeLedger(read?.ledger, setName);
        return {
          connection: item,
          ledger,
          error: read?.error ?? null,
          summary: summarize(activeSet, ledger),
        };
      }),
    [environmentConnections, ledgers.data, activeSet, setName],
  );

  // The SQL a database ran is the whole of every file, far more than the list
  // needs, so it is only read for databases a row open on a drifted migration asks about.
  const driftConnections = useMemo(() => {
    const ids = new Set<string>();
    for (const step of activeSet?.steps ?? []) {
      if (!expanded.includes(step.version)) continue;
      for (const environment of environments) {
        if (stepStatus(step, environment.ledger) === "drifted") ids.add(environment.connection.id);
      }
    }
    return environmentConnections.filter((item) => ids.has(item.id));
  }, [activeSet, expanded, environments, environmentConnections]);

  const stored = useAsync<Record<string, LedgerRead>>(
    `stored:${ledgerSchema}:${driftConnections.map((item) => item.url).join("|")}`,
    async (signal) => {
      const reads = await Promise.all(
        driftConnections.map(async (item): Promise<[string, LedgerRead]> => {
          try {
            return [
              item.id,
              { ledger: await api.ledger(item.url, ledgerSchema, signal, true), error: null },
            ];
          } catch (caught) {
            if (signal.aborted) throw caught;
            return [
              item.id,
              { ledger: null, error: caught instanceof Error ? caught.message : String(caught) },
            ];
          }
        }),
      );
      return Object.fromEntries(reads);
    },
  );

  const indexHref = `/${encodeURIComponent(connection.id)}/migrations`;
  const runRecords = useMigrations((state) => state.history);
  // Scoped to this migration: the index carries the history of everything.
  const historyEvents = useMemo(() => {
    const all = buildHistory(
      environments.map((item) => ({ connection: item.connection, ledger: item.ledger })),
      runRecords,
    );
    return all.filter((event) => event.setName === setName);
  }, [environments, runRecords, setName]);

  // What every file together does to the schema, folded into its net effect.
  const schemaChanges = useMemo(
    () =>
      pane === "schema" && activeSet
        ? describeChanges(activeSet.steps.map((step) => ({ version: step.version, sql: step.applySql })))
        : null,
    [pane, activeSet],
  );

  /** The file the diagram stands at; null shows every file together. */
  const [diagramAt, setDiagramAt] = useState<string | null>(null);
  const showDiagram = useCallback(
    (version: string) => {
      setDiagramAt(version);
      setPane("diagram");
    },
    [setPane],
  );

  /** Opens one file from the schema pane, scrolled to and expanded. */
  const showVersion = useCallback(
    (version: string) => {
      scrollToRef.current = version;
      setExpanded((current) => (current.includes(version) ? current : [...current, version]));
      setPane("migrations");
    },
    [setPane],
  );

  const summary = summarize(activeSet, currentLedger);
  const foreign = useMemo(() => foreignEntries(activeSet, currentLedger), [activeSet, currentLedger]);
  const newest = newestApplied(activeSet, currentLedger);

  /** Applies one migration on its own, once an unconfirmed run of it is settled. */
  const retryStep = useCallback((step: MigrationStep) => {
    setPane("migrations");
    setProgress(null);
    setRehearsal(false);
    setPendingRun({ steps: [step], blockedBy: null, direction: "apply" });
  }, [setPane]);

  const findStep = useCallback(
    (name: string, version: string) =>
      activeSet && activeSet.name === name
        ? (activeSet.steps.find((step) => step.version === version) ?? null)
        : null,
    [activeSet],
  );

  /** Files join this migration, so a folder can arrive in pieces. */
  const onFiles = useCallback(
    (drop: FolderDrop) => {
      setLastImport(addFiles(setId, drop.files));
      setPane("migrations");
    },
    [addFiles, setId, setPane],
  );

  const pageImport = useMigrationImport(onFiles);

  function start(direction: MigrationDirection, plan: RunPlan, recordOnly = false) {
    // A plan with nothing in it but a blocker still opens, so the dialog can say why.
    if (plan.steps.length === 0 && !plan.blockedBy) return;
    setProgress(null);
    setRehearsal(false);
    setPendingRun({ ...plan, direction, recordOnly });
  }

  /** The SQL a step contributes to a plan in one direction; missing for a step with no revert file. */
  function sqlFor(step: MigrationStep, direction: MigrationDirection): string | undefined {
    return direction === "apply" ? step.applySql : step.revertSql;
  }

  /** A dry run needs every step to leave transaction control to YTDB, or the rollback would not take it all back. */
  function canRehearse(plan: PendingRun): boolean {
    if (plan.recordOnly || plan.steps.length === 0) return false;
    return plan.steps.every((step) => {
      const sql = sqlFor(step, plan.direction);
      return Boolean(sql) && planTransaction(sql!).atomic;
    });
  }

  /** Runs the whole plan in one transaction and rolls it back, reporting what would have happened. */
  async function rehearse() {
    const plan = pendingRun;
    if (!plan || !activeSet) return;
    setRehearsal(true);
    setRunning(true);
    let steps: RunProgress[] = plan.steps.map((step) => ({
      version: step.version,
      name: step.name,
      status: "running",
    }));
    setProgress(steps);
    try {
      const result = await api.rehearse(connection.url, {
        steps: plan.steps.map((step) => ({
          version: step.version,
          name: step.name,
          sql: sqlFor(step, plan.direction) ?? "",
        })),
      });
      const done = new Map(result.steps.map((item) => [item.version, item]));
      steps = steps.map((item) => {
        const ran = done.get(item.version);
        if (ran) return { ...item, status: "ok", durationMs: ran.durationMs };
        if (result.failed?.version === item.version) return { ...item, status: "failed", error: result.failed.error };
        return { ...item, status: "skipped" };
      });
    } catch (caught) {
      const error = caught instanceof Error ? caught.message : String(caught);
      steps = steps.map((item, index) =>
        index === 0 ? { ...item, status: "failed", error } : { ...item, status: "skipped" },
      );
    }
    setProgress(steps);
    setRunning(false);
  }

  /** Marking never runs SQL, so a missing revert file is no obstacle. */
  function markPlan(steps: MigrationStep[]): RunPlan {
    return { steps, blockedBy: null };
  }

  function closeRun() {
    if (running) return;
    setPendingRun(null);
    setProgress(null);
    setRehearsal(false);
  }

  async function execute() {
    const plan = pendingRun;
    if (!plan || !activeSet) return;
    stopRef.current = false;
    setRehearsal(false);
    setRunning(true);

    let steps: RunProgress[] = plan.steps.map((step) => ({
      version: step.version,
      name: step.name,
      status: "waiting",
    }));
    setProgress(steps);

    const patch = (index: number, change: Partial<RunProgress>) => {
      steps = steps.map((item, position) => (position === index ? { ...item, ...change } : item));
      setProgress(steps);
    };
    const skipFrom = (index: number) => {
      steps = steps.map((item, position) =>
        position >= index && item.status === "waiting" ? { ...item, status: "skipped" } : item,
      );
      setProgress(steps);
    };

    for (const [index, step] of plan.steps.entries()) {
      if (stopRef.current) {
        skipFrom(index);
        break;
      }
      const sql = plan.direction === "apply" ? step.applySql : step.revertSql;
      if (!sql && !plan.recordOnly) {
        patch(index, { status: "failed", error: "No revert file for this migration." });
        skipFrom(index + 1);
        break;
      }
      patch(index, { status: "running" });
      const runId = crypto.randomUUID();
      try {
        const result = await api.migrate(connection.url, {
          runId,
          direction: plan.direction,
          version: step.version,
          name: step.name,
          checksum: step.checksum,
          setName: activeSet.name,
          sql: sql ?? "",
          // Stored with the apply so the migration can be undone from elsewhere.
          revertSql: plan.direction === "apply" ? step.revertSql : undefined,
          ledgerSchema,
          recordOnly: plan.recordOnly,
        });
        patch(index, { status: "ok", durationMs: result.durationMs });
        recordRun({
          runId: result.runId ?? runId,
          setId: activeSet.id,
          setName: activeSet.name,
          connectionId: connection.id,
          connectionName: connection.name,
          direction: plan.direction,
          version: step.version,
          name: step.name,
          status: "ok",
          recorded: plan.recordOnly,
          durationMs: result.durationMs,
        });
      } catch (caught) {
        const error = caught instanceof Error ? caught.message : String(caught);
        patch(index, { status: "failed", error });
        skipFrom(index + 1);
        recordRun({
          runId,
          setId: activeSet.id,
          setName: activeSet.name,
          connectionId: connection.id,
          connectionName: connection.name,
          direction: plan.direction,
          version: step.version,
          name: step.name,
          status: "failed",
          durationMs: 0,
          error,
        });
        break;
      }
    }

    setRunning(false);
    ledgers.reload();
    stored.reload();
    tables.reload();
    // A selection that ran cleanly is done with; one that stopped is kept to retry.
    if (steps.every((item) => item.status === "ok")) setSelected([]);
  }

  function reload() {
    ledgers.reload();
    stored.reload();
    if (fromDisk) repo.reload();
  }

  function openInEditor(sql: string) {
    setDraft(connection.id, sql);
    router.push(`/${encodeURIComponent(connection.id)}/query`);
  }

  function runAgainst(connectionId: string) {
    void goToConnection(connectionId);
  }

  function compareWith(targetId: string) {
    useExplorer.getState().setCompareTarget(connection.id, targetId);
    router.push(`/${encodeURIComponent(connection.id)}/diff`);
  }

  function renameActiveSet(name: string) {
    if (activeSet) renameSet(activeSet.id, name);
  }

  /** A folder's note is written beside its SQL, so it is committed with it; an import keeps its own. */
  async function saveNote(note: string) {
    if (!activeSet) return;
    if (activeSet.source) {
      await api.note(activeSet.source.root, activeSet.source.path, note);
      repo.reload();
    } else {
      setNote(activeSet.id, note);
    }
  }

  function forgetActiveSet() {
    if (!activeSet) return;
    removeSet(activeSet.id);
    router.push(indexHref);
  }

  /** Files chosen for one migration's revert are labelled so the merge pairs them up. */
  async function takeRevertFile(list: FileList | null) {
    const file = list?.[0];
    const version = revertFor;
    setRevertFor(null);
    if (!file || !version || !activeSet) return;
    const report = addFiles(activeSet.id, [
      { path: `revert/${version}_${file.name}`, text: await file.text() },
    ]);
    setLastImport(report);
  }

  /** Picks or drops one row; a shift-click does the same to everything since the last one picked. */
  function toggleSelect(version: string, range: boolean) {
    if (!activeSet) return;
    const versions = activeSet.steps.map((step) => step.version);
    const anchor = lastPickedRef.current;
    lastPickedRef.current = version;
    setSelected((current) => {
      const on = !current.includes(version);
      let targets = [version];
      if (range && anchor && anchor !== version && versions.includes(anchor)) {
        const [from, to] = [versions.indexOf(anchor), versions.indexOf(version)].sort((a, b) => a - b);
        targets = versions.slice(from, to + 1);
      }
      const next = new Set(current);
      for (const target of targets) {
        if (on) next.add(target);
        else next.delete(target);
      }
      return versions.filter((item) => next.has(item));
    });
  }

  function toggleSelectAll() {
    if (!activeSet) return;
    const versions = activeSet.steps.map((step) => step.version);
    setSelected((current) => (current.some((item) => versions.includes(item)) ? [] : versions));
  }

  /** What a drifted row is compared against: the target's run if it drifted there, else the first that did. */
  function driftFor(step: MigrationStep): DriftSource | null {
    const drifted = environments.filter(
      (environment) => stepStatus(step, environment.ledger) === "drifted",
    );
    const source =
      drifted.find((environment) => environment.connection.id === connection.id) ?? drifted[0];
    if (!source) return null;
    const read = stored.data?.[source.connection.id];
    const entry = read?.ledger?.entries.find(
      (item) => item.setName === setName && item.version === step.version,
    );
    return {
      connectionName: source.connection.name,
      appliedSql: read?.ledger ? (entry?.applySql ?? null) : undefined,
      error: read?.error ?? null,
    };
  }

  function toggleRow(version: string) {
    setExpanded((current) =>
      current.includes(version)
        ? current.filter((item) => item !== version)
        : [...current, version],
    );
  }

  if (!activeSet) {
    const reading = isRepoSetId(setId) && repo.loading;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Header name={reading ? "Reading…" : "Not found"} />
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
          {reading ? (
            <p className="text-sm">Reading the folder…</p>
          ) : (
            <>
              <p className="text-sm">
                {repo.error
                  ? repo.error
                  : isRepoSetId(setId)
                    ? checkout
                      ? "That migration is not in the folder in the worktree you picked."
                      : "That migration is not in the folder in any worktree."
                    : "That migration is no longer here."}
              </p>
              <Link href={indexHref} className="text-foreground underline underline-offset-4">
                All migrations
              </Link>
            </>
          )}
        </div>
      </div>
    );
  }

  const selectedVersions = new Set(selected);
  const selectedCount = activeSet.steps.filter((step) => selectedVersions.has(step.version)).length;
  const selecting = selectedCount > 0;
  const applyAll = selecting
    ? selectedApplyPlan(activeSet, currentLedger, selectedVersions)
    : applyPlan(activeSet, currentLedger);
  const revertAll = selecting
    ? selectedRevertPlan(activeSet, currentLedger, selectedVersions)
    : revertPlan(activeSet, currentLedger);
  const busy = running || ledgers.loading || repo.loading;

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (fromDisk || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
    >
      <Header name={activeSet?.name ?? ""} indexHref={indexHref}>
        {activeSet.source && (
          <span
            className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground"
            title={`Read from ${activeSet.source.path}`}
          >
            <FolderOpenIcon className="size-3.5 shrink-0" />
            <span className="max-w-48 truncate font-mono">{activeSet.source.path}</span>
            {/* The branch the SQL comes from, since a worktree's may not be merged yet. */}
            {activeSet.origins ? (
              <BranchTags origins={activeSet.origins} limit={3} />
            ) : repo.data?.git && (
              <span className="shrink-0 rounded border px-1.5 font-mono text-[10px]">
                {repo.data.git.branch}
                {repo.data.git.dirty && "*"}
              </span>
            )}
          </span>
        )}
        <TargetPicker
          environments={environments}
          targetId={connection.id}
          onSelect={runAgainst}
        />
        <div className="ml-auto flex items-center gap-2">
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={ledgers.loading || repo.loading}
            aria-label="Refresh"
            title={fromDisk ? "Re-read the files and every environment's ledger" : "Re-read every environment's ledger"}
            onClick={reload}
          >
            <RefreshIcon className={cn((ledgers.loading || repo.loading) && "animate-spin")} />
          </Button>
          {!fromDisk && (
            <Button size="sm" variant="ghost" onClick={() => setDragging(true)}>
              <FolderUploadIcon data-icon="inline-start" />
              Import
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="icon-sm" variant="ghost" aria-label="More migration actions" />}
              className="cursor-pointer"
            >
              <MoreIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-64">
              <DropdownMenuItem
                disabled={busy || applyAll.steps.length === 0}
                onClick={() => start("apply", markPlan(applyAll.steps), true)}
              >
                <ClipboardCheckIcon />
                Mark {applyAll.steps.length} as already applied
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={busy || revertAll.steps.length === 0}
                onClick={() => start("revert", revertAll)}
              >
                <UndoIcon />
                {selecting
                  ? `Revert ${revertAll.steps.length} selected on ${connection.name}`
                  : `Revert everything on ${connection.name}`}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setEditingNote(true)}>
                <NoteIcon />
                {activeSet.note ? "Edit note" : "Add note"}
              </DropdownMenuItem>
              {!fromDisk && (
                <DropdownMenuItem onClick={() => setRenaming(true)}>
                  <PencilIcon />
                  Rename
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setEditingLedger(true)}>
                <TableIcon />
                Ledger table
                <span className="ml-auto pl-3 font-mono text-[11px] text-muted-foreground">
                  {ledgerSchema}.{LEDGER_TABLE}
                </span>
              </DropdownMenuItem>
              {!fromDisk && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={forgetActiveSet}>
                    Forget this migration
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            disabled={busy || applyAll.steps.length === 0}
            onClick={() => start("apply", applyAll)}
          >
            <PlayIcon data-icon="inline-start" />
            {applyAll.steps.length === 0
              ? selecting
                ? "Nothing selected to apply"
                : "Up to date"
              : `Apply ${applyAll.steps.length}${selecting ? " selected" : ""} to ${connection.name}`}
          </Button>
        </div>
      </Header>

      {lastImport && (
        <ImportNote report={lastImport} onDismiss={() => setLastImport(null)} />
      )}

      {pageImport.error && (
        <p className="border-b bg-destructive/5 px-4 py-1.5 text-xs text-destructive">
          {pageImport.error}
        </p>
      )}

      {pane === "migrations" && activeSet.note && (
        <NoteBlock
          note={activeSet.note}
          notePath={activeSet.source?.notePath ?? null}
          onEdit={() => setEditingNote(true)}
        />
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        {pane === "history" ? (
          <ScrollArea className="min-h-0 flex-1">
            <MigrationHistory
              events={historyEvents}
              connections={environmentConnections}
              loading={ledgers.loading}
              ledgerSchema={ledgerSchema}
              setName={setName}
              findStep={findStep}
              onLedgerChange={ledgers.reload}
              onRetry={retryStep}
            />
          </ScrollArea>
        ) : pane === "schema" && schemaChanges ? (
          <ScrollArea className="min-h-0 flex-1">
            <SchemaChangesView changes={schemaChanges} onVersion={showVersion} className="py-2" />
          </ScrollArea>
        ) : pane === "diagram" ? (
          <SchemaDiagram
            steps={activeSet.steps}
            live={tables.data ?? null}
            at={diagramAt}
            onAt={setDiagramAt}
            onVersion={showVersion}
          />
        ) : current?.error ? (
          <p className="flex-1 px-4 py-6 font-mono text-xs text-destructive">{current.error}</p>
        ) : (
          <>
          <EnvironmentHeader
            environments={environments}
            targetId={connection.id}
            caption={selecting ? `${selectedCount} selected` : listCaption(summary, ledgers.loading)}
            loading={ledgers.loading}
            selection={{
              checked:
                selectedCount === 0
                  ? false
                  : selectedCount === activeSet.steps.length
                    ? true
                    : "mixed",
              onToggle: toggleSelectAll,
            }}
            onSelect={runAgainst}
            onCompare={compareWith}
          />
          <ScrollArea className={cn("min-h-0 flex-1", ledgers.loading && "opacity-70")}>
            {(activeSet?.steps.length ?? 0) === 0 && !fromDisk && (
              <div className="p-6">
                <MigrationDropZone onFiles={onFiles} compact />
              </div>
            )}
            {activeSet.conflicts && (
              <div className="border-b bg-muted/20 px-4 py-2 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <WarningIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  Worktrees disagree on {activeSet.conflicts.length === 1 ? "one file" : `${activeSet.conflicts.length} files`}.
                  Runs use the copy named first; read another worktree alone to run its copy.
                </span>
                <ul className="mt-1 space-y-1 pl-5">
                  {activeSet.conflicts.map((conflict) => (
                    <li key={conflict.version} className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px]">{conflict.version}</span>
                      <span className="rounded border px-1.5 font-mono text-[10px] text-foreground">
                        {conflict.used.branch}
                      </span>
                      {conflict.others.map((other) => (
                        <Button
                          key={other.path}
                          size="xs"
                          variant="ghost"
                          title={`Read only ${other.path}`}
                          onClick={() => setRepoCheckout(scope, other.path)}
                        >
                          <span className="font-mono text-[10px]">{other.branch}</span>
                        </Button>
                      ))}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {activeSet.skipped.length > 0 && fromDisk && (
              <div className="border-b bg-muted/20 px-4 py-2 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <WarningIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  Skipped {activeSet.skipped.length} file{activeSet.skipped.length === 1 ? "" : "s"}
                </span>
                <ul className="mt-1 space-y-0.5 pl-5 font-mono text-[11px]">
                  {activeSet.skipped.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </div>
            )}
            {(activeSet?.steps ?? []).map((step) => (
              <MigrationRow
                key={step.version}
                step={step}
                targetId={connection.id}
                status={stepStatus(step, currentLedger)}
                environments={environments.map((environment) => ({
                  connection: environment.connection,
                  status: stepStatus(step, environment.ledger),
                  entry: ledgerEntry(step, environment.ledger),
                  error: environment.error,
                }))}
                isNewestApplied={newest?.version === step.version}
                expanded={expanded.includes(step.version)}
                busy={busy}
                editable={!fromDisk}
                drift={driftFor(step)}
                selected={selectedVersions.has(step.version)}
                onSelect={(range) => toggleSelect(step.version, range)}
                onToggle={() => toggleRow(step.version)}
                actions={{
                  // Applying a row applies everything still pending up to it, so
                  // the target can never end up with a gap in the middle.
                  onApplyThrough: () =>
                    start("apply", applyPlan(activeSet, currentLedger, step.version)),
                  onApplyOne: () => start("apply", { steps: [step], blockedBy: null }),
                  onRevertThrough: () =>
                    start("revert", revertPlan(activeSet, currentLedger, step.version)),
                  onMarkApplied: () => start("apply", markPlan([step]), true),
                  onMarkPending: () => start("revert", markPlan([step]), true),
                  onAttachRevert: () => {
                    setRevertFor(step.version);
                    window.requestAnimationFrame(() => revertInputRef.current?.click());
                  },
                  onRemove: () => activeSet && removeStep(activeSet.id, step.version),
                  onOpenInEditor: openInEditor,
                  onShowDiagram: () => showDiagram(step.version),
                }}
              />
            ))}
            {foreign.length > 0 && <ForeignList entries={foreign} connectionName={connection.name} />}
          </ScrollArea>
          </>
        )}

        {dragging && !fromDisk && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center bg-background/85 p-6"
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              void pageImport.importFrom(event.dataTransfer);
            }}
          >
            <MigrationDropZone onFiles={onFiles} className="w-full max-w-xl bg-background" />
          </div>
        )}
      </div>

      <MigrationsFooter
        pane={pane}
        onPaneChange={setPane}
        historyCount={historyEvents.length}
        migrationsLabel="Files"
        showSchema
        caption={schemaChanges ? changeCounts(schemaChanges) : statusLine({
            connectionName: connection.name,
            summary,
            initialized: currentLedger?.initialized ?? null,
            loading: ledgers.loading,
          foundIn: currentLedger?.initialized ? currentLedger.schema : null,
          configuredSchema: ledgerSchema,
        })}
      />

      <input
        ref={revertInputRef}
        type="file"
        accept=".sql"
        className="sr-only"
        onChange={(event) => {
          void takeRevertFile(event.target.files);
          event.target.value = "";
        }}
      />

      <MigrationNameDialog
        open={renaming}
        title="Rename migration"
        initial={activeSet.name}
        submitLabel="Rename"
        onOpenChange={setRenaming}
        onSubmit={renameActiveSet}
      />

      {editingNote && (
        <MigrationNoteDialog
          initial={activeSet.note ?? ""}
          file={activeSet.source ? (activeSet.source.notePath?.split(/[\\/]/).at(-1) ?? "README.md") : null}
          onOpenChange={setEditingNote}
          onSave={saveNote}
        />
      )}

      {editingLedger && (
      <LedgerSchemaDialog
        schema={ledgerSchema}
        found={environments
          .filter((item) => item.ledger?.initialized)
          .map((item) => ({ name: item.connection.name, schema: item.ledger?.schema ?? ledgerSchema }))}
        onOpenChange={setEditingLedger}
        onSave={(next) => {
          setLedgerSchema(next);
          ledgers.reload();
        }}
      />
      )}

      {pendingRun && (
        <MigrationRunDialog
          open
          direction={pendingRun.direction}
          connection={connection}
          steps={pendingRun.steps}
          blockedBy={pendingRun.blockedBy}
          progress={progress}
          running={running}
          recordOnly={pendingRun.recordOnly ?? false}
          note={activeSet.note}
          outOfOrder={
            pendingRun.direction === "apply" && !pendingRun.recordOnly
              ? outOfOrderSteps(currentLedger, pendingRun.steps)
              : null
          }
          rehearsal={rehearsal}
          onRun={() => void execute()}
          onRehearse={canRehearse(pendingRun) ? () => void rehearse() : null}
          onStop={() => {
            stopRef.current = true;
          }}
          onClose={closeRun}
        />
      )}
    </div>
  );
}

function Header({
  name,
  indexHref,
  children,
}: {
  name: string;
  /** Where the icon leads: the list this migration came from. */
  indexHref?: string;
  children?: React.ReactNode;
}) {
  const icon = <StackIcon className="size-4 shrink-0 text-muted-foreground" />;
  return (
    <ViewHeader>
      {indexHref ? (
        <Link
          href={indexHref}
          title="All migrations"
          aria-label="All migrations"
          className="flex size-6 shrink-0 items-center justify-center rounded-md outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {icon}
        </Link>
      ) : (
        icon
      )}
      <span className="min-w-0 truncate font-medium">{name}</span>
      {children}
    </ViewHeader>
  );
}

/** The author's note on how to run this, above the files it is about. */
function NoteBlock({
  note,
  notePath,
  onEdit,
}: {
  note: string;
  /** The file it was read from, for a migration in a folder. */
  notePath: string | null;
  onEdit: () => void;
}) {
  return (
    <div
      title={notePath ? `${notePath} · click to edit` : "Click to edit"}
      onClick={(event) => {
        // A link in the note opens; anywhere else opens the editor.
        if ((event.target as HTMLElement).closest("a")) return;
        onEdit();
      }}
      className="group flex w-full cursor-pointer items-start gap-2 border-b px-4 py-2.5 text-left text-xs hover:bg-muted/30"
    >
      <NoteIcon className="mt-px size-3.5 shrink-0 text-muted-foreground" />
      <Markdown text={note} className="max-h-40 min-w-0 flex-1 overflow-y-auto" />
      <button
        type="button"
        aria-label="Edit note"
        onClick={(event) => {
          event.stopPropagation();
          onEdit();
        }}
        className="mt-px shrink-0 rounded-sm text-muted-foreground opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <PencilIcon className="size-3.5" />
      </button>
    </div>
  );
}

function ImportNote({
  report,
  onDismiss,
}: {
  report: MergeReport;
  onDismiss: () => void;
}) {
  const parts: string[] = [];
  if (report.added > 0) parts.push(`added ${report.added}`);
  if (report.updated > 0) parts.push(`updated ${report.updated}`);
  if (report.reverts > 0) parts.push(`${report.reverts} revert file${report.reverts === 1 ? "" : "s"}`);
  return (
    <div className="flex items-start gap-2 border-b bg-muted/30 px-4 py-1.5 text-xs">
      <span className="min-w-0 flex-1">
        {parts.length > 0 ? `Imported: ${parts.join(", ")}` : "Nothing new in those files"}
        {report.skipped.length > 0 && (
          <span className="text-muted-foreground">
            {" "}
            · skipped {report.skipped.slice(0, 2).join(", ")}
            {report.skipped.length > 2 && ` and ${report.skipped.length - 2} more`}
          </span>
        )}
      </span>
      <Button size="xs" variant="ghost" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}

function ForeignList({
  entries,
  connectionName,
}: {
  entries: { version: string; name: string; appliedAt: string; setName: string | null }[];
  connectionName: string;
}) {
  return (
    <div className="border-t bg-muted/20">
      <p className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
        <WarningIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        Applied on {connectionName}, not in this folder
      </p>
      {entries.map((entry) => (
        <div key={entry.version} className="flex items-center gap-2 px-4 py-1.5 text-xs opacity-70">
          <StatusMark status="applied" />
          <span className="shrink-0 font-mono text-muted-foreground">{entry.version}</span>
          <span className="min-w-0 flex-1 truncate">{entry.name || "—"}</span>
          <span className="shrink-0 text-muted-foreground/70">
            {new Date(entry.appliedAt).toLocaleString()}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The left-hand caption of the column header: what the folder holds. */
function listCaption(summary: ReturnType<typeof summarize>, loading: boolean): string {
  if (loading && summary.total === 0) return "Reading…";
  const migrations = `${summary.total} migration${summary.total === 1 ? "" : "s"}`;
  return summary.foreign > 0 ? `${migrations} · ${summary.foreign} not in this folder` : migrations;
}

function statusLine({
  connectionName,
  summary,
  initialized,
  loading,
  foundIn,
  configuredSchema,
}: {
  connectionName: string;
  summary: ReturnType<typeof summarize>;
  initialized: boolean | null;
  loading: boolean;
  /** The schema this database's ledger was actually found in. */
  foundIn: string | null;
  configuredSchema: string;
}): string {
  if (loading && initialized === null) return "Reading ledgers…";
  const parts: string[] = [];
  if (initialized === false || summary.pending > 0) {
    parts.push(`${summary.pending} of ${summary.total} pending on ${connectionName}`);
  } else {
    parts.push(`${connectionName} is up to date`);
  }
  if (summary.drifted > 0) {
    parts.push(`${summary.drifted} changed since applied`);
  }
  if (foundIn && foundIn !== configuredSchema) {
    parts.push(`ledger in ${foundIn}`);
  }
  return parts.join(" · ");
}

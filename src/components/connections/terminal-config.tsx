"use client";

import { useState } from "react";
import type { ExportedProject } from "@/cli/config";
import { CheckIcon, CopyIcon, LockIcon, TerminalIcon, UnlockIcon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { copySql } from "@/components/sql/sql-source";
import { useAsync } from "@/hooks/use-async";
import { api } from "@/lib/api";
import { useConnections } from "@/lib/store/connections";
import { DEFAULT_RELEASE_SETTINGS, type ReleaseSettings } from "@/lib/releases/types";
import { useMigrations, useMigrationsHydrated } from "@/lib/store/migrations";
import type { Connection } from "@/lib/types";

const MCP_COMMAND = "claude mcp add ytdb -- npx -y @theobourgeois/ytdb mcp";

type Group = { root: string; connections: Connection[] };

/** One project per migrations folder, with every connection whose environments read it. */
function projectGroups(connections: Connection[], repoRoots: Record<string, string>): Group[] {
  const groups = new Map<string, Group>();
  for (const connection of connections) {
    const root = repoRoots[connection.layoutGroup ?? connection.id]?.replace(/\/+$/, "");
    if (!root) continue;
    const group = groups.get(root) ?? { root, connections: [] };
    group.connections.push(connection);
    groups.set(root, group);
  }
  return [...groups.values()];
}

/** The branches the Release tab compares for this folder, when someone changed them from the defaults. */
function releaseOf(group: Group, settings: Record<string, ReleaseSettings>): ReleaseSettings | undefined {
  const defaults = JSON.stringify(DEFAULT_RELEASE_SETTINGS);
  return group.connections
    .map((connection) => settings[connection.layoutGroup ?? connection.id])
    .find((picked) => picked && JSON.stringify({ ...DEFAULT_RELEASE_SETTINGS, ...picked }) !== defaults);
}

/** Environment names are what `--env` and `confirm` take, so two connections never share one. */
function environmentNames(connections: Connection[]): string[] {
  const taken = new Set<string>();
  return connections.map((connection) => {
    const wanted = connection.name.trim() || "environment";
    let name = wanted;
    for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${wanted} ${count}`;
    taken.add(name.toLowerCase());
    return name;
  });
}

const STATE_LABEL = { new: "Not saved", changed: "Out of date", same: "Saved" } as const;

/**
 * Saves this browser's migrations folders and their connections to the file the
 * `ytdb` commands and MCP server read, so they work without the browser open.
 */
export function TerminalConfigButton() {
  const connections = useConnections((state) => state.connections);
  const repoRoots = useMigrations((state) => state.repoRoots);
  const ledgerSchema = useMigrations((state) => state.ledgerSchema);
  const releaseSettings = useMigrations((state) => state.releaseSettings);
  const hydrated = useMigrationsHydrated();
  const [open, setOpen] = useState(false);
  // Connection id → protected, for the ones changed here; the rest keep the file's choice.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const groups = projectGroups(connections, repoRoots);
  const exported: ExportedProject[] = groups.map((group) => {
    const names = environmentNames(group.connections);
    return {
      migrations: group.root,
      ledgerSchema,
      release: releaseOf(group, releaseSettings),
      environments: group.connections.map((connection, index) => ({
        name: names[index],
        url: connection.url,
        protected: overrides[connection.id],
      })),
    };
  });

  const sync = useAsync(`cli-config:${hydrated}:${JSON.stringify(exported)}`, (signal) =>
    hydrated && exported.length > 0 ? api.cliConfig(exported, false, signal) : Promise.resolve(null),
  );
  const report = sync.data;
  const drifted = Boolean(report?.exists && report.projects.some((project) => project.state !== "same"));
  const upToDate = Boolean(report?.exists && !drifted);

  async function save() {
    setSaving(true);
    setSaveError(null);
    try {
      await api.cliConfig(exported, true);
      setOverrides({});
      sync.reload();
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  function toggle(groupIndex: number, environment: string, current: boolean) {
    const group = groups[groupIndex];
    const names = environmentNames(group.connections);
    const index = names.findIndex((name) => name.toLowerCase() === environment.toLowerCase());
    if (index === -1) return;
    setOverrides((previous) => ({ ...previous, [group.connections[index].id]: !current }));
  }

  async function copyCommand() {
    await copySql(MCP_COMMAND);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <TerminalIcon data-icon="inline-start" />
        Terminal
        {drifted && <span aria-label="Out of date" className="size-1.5 rounded-full bg-primary" />}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Terminal & agents</DialogTitle>
            <DialogDescription>
              <code>ytdb status</code>, <code>ytdb release</code> and the agent tools from{" "}
              <code>ytdb mcp</code> read projects from {report?.path ?? "~/.ytdb/config.json"}. Saving
              writes each migrations folder here and its connections there, in a file only you can read.
            </DialogDescription>
          </DialogHeader>

          {exported.length === 0 ? (
            <p className="text-muted-foreground">
              Nothing to save yet. Pick a migrations folder on a connection’s Migrations page; every
              connection that shares it becomes one of the project’s environments.
            </p>
          ) : sync.error && !report ? (
            <p className="text-destructive">{sync.error}</p>
          ) : (
            <div className="flex flex-col gap-3">
              <ul className="divide-y rounded-lg border">
                {(report?.projects ?? []).map((project, groupIndex) => (
                  <li key={project.migrations} className="flex flex-col gap-2 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{project.name}</span>
                      <Badge variant={project.state === "same" ? "secondary" : "outline"}>
                        {STATE_LABEL[project.state]}
                      </Badge>
                    </div>
                    <span className="truncate text-xs text-muted-foreground" title={project.migrations}>
                      {project.migrations}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {project.environments.map((environment) => (
                        <Button
                          key={environment.name}
                          size="xs"
                          variant={environment.protected ? "destructive" : "outline"}
                          disabled={environment.fromVariable}
                          title={
                            environment.fromVariable
                              ? "Written by hand with urlEnv; edit the file to change it."
                              : environment.protected
                                ? "Protected: agents need this name as confirm to run here. Click to unprotect."
                                : "Click to protect: agents would need this name as confirm to run here."
                          }
                          onClick={() => toggle(groupIndex, environment.name, environment.protected)}
                        >
                          {environment.protected ? (
                            <LockIcon data-icon="inline-start" />
                          ) : (
                            <UnlockIcon data-icon="inline-start" />
                          )}
                          {environment.name}
                        </Button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
              {report && report.kept.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Also in the file and left as they are: {report.kept.join(", ")}.
                </p>
              )}
              {saveError && <p className="text-destructive">{saveError}</p>}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">Give Claude Code the tools:</span>
            <div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1.5">
              <code className="min-w-0 flex-1 truncate text-xs">{MCP_COMMAND}</code>
              <Button size="icon-xs" variant="ghost" onClick={copyCommand} aria-label="Copy command">
                {copied ? <CheckIcon /> : <CopyIcon />}
              </Button>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Close
            </Button>
            <Button onClick={save} disabled={saving || exported.length === 0 || !report || upToDate}>
              {upToDate ? "Saved" : saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

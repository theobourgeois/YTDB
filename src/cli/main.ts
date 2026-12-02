import { closePools } from "@/lib/db/pool";
import { TIMELINE_KINDS, type TimelineKind } from "@/lib/migrations/timeline";
import { configPath, pickProject, readProjects } from "./config";
import { formatDetail, formatHeader, formatStatus, formatTimeline } from "./format";
import { detail, readSnapshot, status, timeline, type StatusScope } from "./plane";
import { serve } from "./mcp";

export const COMMAND_USAGE = `Commands:
  status [branch|pending|all]   Where each environment stands on this branch's migrations
  show <migration> [--sql]      One migration's note, steps and per-environment state
  timeline [--env <name>] [--migration <name>] [--limit <n>]
                                Recent runs across environments
  mcp                           Serve these, plus rehearse/apply/revert, to an agent over stdio

  --project <name>              Pick a project instead of the one this checkout belongs to
  --json                        Print JSON instead of text (status, show, timeline)

Projects and connection strings are read from ${configPath()} (override with YTDB_CONFIG).`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index !== -1) return args[index + 1];
  return args.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith("--")) {
      if (!args[index].includes("=") && !["--json", "--sql"].includes(args[index])) index += 1;
      continue;
    }
    out.push(args[index]);
  }
  return out;
}

export async function main(argv: string[], version: string): Promise<number> {
  const [command, ...args] = argv;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(COMMAND_USAGE);
    return 0;
  }
  if (command === "mcp") {
    await serve(version);
    return 0;
  }

  const json = args.includes("--json");
  const print = (value: unknown, render: () => string) =>
    console.log(json ? JSON.stringify(value, null, 2) : render());

  try {
    const { projects, warning } = await readProjects();
    if (warning) console.error(`! ${warning}`);
    const { project, checkout } = await pickProject(projects, process.cwd(), option(args, "--project"));

    if (command === "timeline") {
      const kind = option(args, "--kind");
      if (kind && !TIMELINE_KINDS.includes(kind as TimelineKind)) throw new Error(`--kind must be one of ${TIMELINE_KINDS.join(", ")}`);
      const result = await timeline(project, {
        environment: option(args, "--env"),
        set: option(args, "--migration"),
        kind: kind as TimelineKind | undefined,
        limit: Number(option(args, "--limit") ?? 20),
      });
      print(result, () => formatTimeline(result.events, result.errors));
      return 0;
    }

    const snapshot = await readSnapshot(project, checkout);
    if (command === "status") {
      const scope = positional(args)[0] as StatusScope | undefined;
      if (scope && !["branch", "pending", "all"].includes(scope)) throw new Error("status takes branch, pending or all");
      const result = status(snapshot, scope);
      print({ branch: snapshot.branch, ...result }, () => formatStatus(snapshot, result));
      return 0;
    }
    if (command === "show") {
      const name = positional(args)[0];
      if (!name) throw new Error("show needs a migration name");
      const result = detail(snapshot, name, args.includes("--sql"));
      print(result, () => `${formatHeader(snapshot)}\n\n${formatDetail(result)}`);
      return 0;
    }
    throw new Error(`Unknown command "${command}"`);
  } catch (error) {
    console.error(`YTDB: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await closePools();
  }
}

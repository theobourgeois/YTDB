import { createInterface } from "node:readline/promises";
import { closePools } from "@/lib/db/pool";
import { TIMELINE_KINDS, type TimelineKind } from "@/lib/migrations/timeline";
import { configPath, pickProject, readProjects } from "./config";
import { formatDetail, formatHeader, formatPlan, formatRehearsal, formatRelease, formatRun, formatStatus, formatTimeline, planVerb } from "./format";
import { detail, execute, prepare, readSnapshot, rehearse, status, timeline, type PreparedRun, type RunRequest, type StatusScope } from "./plane";
import { serve } from "./mcp";
import { release } from "./release";

export const COMMAND_USAGE = `Commands:
  status [branch|pending|all]   Where each environment stands on this branch's migrations
  show <migration> [--sql]      One migration's note, steps and per-environment state
  release [--base origin/main] [--head origin/dev]
                                What has to run before the head branch ships, in order,
                                with each README's Before/After deploying steps
  timeline [--env <name>] [--migration <name>] [--limit <n>]
                                Recent runs across environments
  rehearse <migration> --env <name> [--to <version>]
                                Run pending steps in a transaction that is rolled back
  apply <migration> --env <name> [--to <version>] [--versions 0001,0003]
        [--record-only] [--allow-out-of-order]
                                Run pending steps, oldest first, after showing them
  revert <migration> --env <name> [--to <version>] [--versions …] [--record-only]
                                Undo applied steps, newest first, down to and including --to
  mcp                           Serve these to an agent over stdio

  --project <name>              Pick a project instead of the one this checkout belongs to
  --json                        Print JSON instead of text
  --yes                         Run without asking (apply, revert) on an environment that is not protected
  --confirm <name>              Run on a protected environment without a prompt; must be its name

Projects and connection strings are read from ${configPath()} (override with YTDB_CONFIG).`;

/**
 * Asks on the terminal before a run. A protected environment needs its name
 * typed (or passed as --confirm); the rest take y, or --yes.
 */
async function approve(prepared: PreparedRun, args: string[]): Promise<string | undefined> {
  const name = prepared.environment.name;
  const given = option(args, "--confirm");
  if (given !== undefined && given !== name) throw new Error(`--confirm must be "${name}"`);
  if (given === name) return name;
  if (!prepared.environment.protected && args.includes("--yes")) return undefined;
  if (!process.stdin.isTTY) {
    throw new Error(
      prepared.environment.protected
        ? `${name} is protected; pass --confirm ${name} to run there without a prompt.`
        : "Not asking without a terminal; pass --yes to run anyway.",
    );
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const verb = planVerb(prepared).toLowerCase();
    if (prepared.environment.protected) {
      const typed = await prompt.question(`${name} is protected. Type ${name} to ${verb} these: `);
      if (typed.trim() !== name) throw new Error("Not confirmed; nothing ran.");
      return name;
    }
    const answer = await prompt.question(`${planVerb(prepared)} on ${name}? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error("Cancelled; nothing ran.");
    return undefined;
  } finally {
    prompt.close();
  }
}

function runRequest(args: string[]): RunRequest {
  const set = positional(args)[0];
  const environment = option(args, "--env");
  if (!set) throw new Error("Name the migration to run, like: ytdb apply custom-domains --env dev");
  if (!environment) throw new Error("Pick an environment with --env");
  const versions = option(args, "--versions");
  return {
    set,
    environment,
    to: option(args, "--to"),
    versions: versions ? versions.split(",").map((version) => version.trim()).filter(Boolean) : undefined,
    recordOnly: args.includes("--record-only"),
    allowOutOfOrder: args.includes("--allow-out-of-order"),
  };
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index !== -1) return args[index + 1];
  return args.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

const FLAGS = ["--json", "--sql", "--yes", "--record-only", "--allow-out-of-order"];

function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith("--")) {
      if (!args[index].includes("=") && !FLAGS.includes(args[index])) index += 1;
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

    if (command === "release") {
      const result = await release(project, { base: option(args, "--base"), head: option(args, "--head") });
      print(result, () => formatRelease(result));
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
    if (command === "rehearse") {
      const request = runRequest(args);
      const prepared = prepare(snapshot, "apply", request);
      const confirm = prepared.environment.protected ? option(args, "--confirm") : undefined;
      if (prepared.environment.protected && confirm !== prepared.environment.name) {
        throw new Error(`${prepared.environment.name} is protected; pass --confirm ${prepared.environment.name} to rehearse there.`);
      }
      const result = await rehearse(snapshot, { ...request, confirm });
      print(result, () => formatRehearsal(result.environment, result.set, result.result));
      return result.result.failed ? 1 : 0;
    }
    if (command === "apply" || command === "revert") {
      const prepared = prepare(snapshot, command, runRequest(args));
      console.error(formatPlan(prepared));
      if (prepared.steps.length === 0) return 0;
      const confirm = await approve(prepared, args);
      const outcome = await execute(snapshot, prepared, confirm);
      print(outcome, () => formatRun(outcome));
      return outcome.steps.some((step) => step.status === "failed") ? 1 : 0;
    }
    throw new Error(`Unknown command "${command}"`);
  } catch (error) {
    console.error(`YTDB: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await closePools();
  }
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod";
import { TIMELINE_KINDS } from "@/lib/migrations/timeline";
import { pickProject, readProjects } from "./config";
import { formatDetail, formatHeader, formatRehearsal, formatRun, formatStatus, formatTimeline } from "./format";
import { detail, readSnapshot, rehearse, runSteps, status, timeline } from "./plane";

const INSTRUCTIONS = `YTDB tracks which SQL migrations each environment (dev, staging, prod…) has run, in a ledger table inside each database.
A migration is a folder of numbered steps (apply/0001_x.sql with a matching revert/0001_x.sql), usually with a README note on how to roll it out.

- Start with \`status\`: from inside a checkout it lists the migrations this branch adds or changes and where each environment stands.
- Before running anything, read the migration's note with \`migration\`; it often says what must deploy first.
- \`rehearse\` runs pending steps in a transaction that is rolled back, to prove the SQL works against that database.
- \`apply\` and \`revert\` change the database. Protected environments (prod by default) refuse unless \`confirm\` is the environment's name — only pass it after the user has said to run on that environment in this conversation.`;

const common = {
  project: z.string().optional().describe("Project name from the YTDB config. Defaults to the one this checkout belongs to."),
  cwd: z
    .string()
    .optional()
    .describe("A folder inside the checkout to read, when it is not the server's working directory."),
};

const runShape = {
  ...common,
  set: z.string().describe("The migration's name — its folder, like custom-domains."),
  environment: z.string().describe("The environment to run against, like dev."),
  versions: z.array(z.string()).optional().describe("Exactly these step versions, instead of a range."),
  confirm: z.string().optional().describe("The environment's name. Required for protected environments; only after the user said so."),
};

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function failure(error: unknown) {
  return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
}

async function load(args: { project?: string; cwd?: string }) {
  const { projects, warning } = await readProjects();
  const { project, checkout } = await pickProject(projects, args.cwd ?? process.cwd(), args.project);
  const snapshot = await readSnapshot(project, checkout);
  return { snapshot, warning };
}

function withWarning(body: string, warning: string | null): string {
  return warning ? `${body}\n\n! ${warning}` : body;
}

export async function serve(version: string): Promise<void> {
  const server = new McpServer({ name: "ytdb", version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "status",
    {
      title: "Migration status",
      description:
        "Where dev, staging, prod… stand on the migrations this branch adds or changes. Falls back to everything still pending somewhere when the branch changes none.",
      inputSchema: {
        ...common,
        scope: z
          .enum(["branch", "pending", "all"])
          .optional()
          .describe("branch: changed on this branch. pending: not yet run somewhere. all: every migration."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { snapshot, warning } = await load(args);
        return text(withWarning(formatStatus(snapshot, status(snapshot, args.scope)), warning));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "migration",
    {
      title: "Migration detail",
      description: "One migration's note, steps and files, and which environments have run each step.",
      inputSchema: {
        ...common,
        set: z.string().describe("The migration's name — its folder, like custom-domains."),
        sql: z.boolean().optional().describe("Include each step's apply and revert SQL."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { snapshot, warning } = await load(args);
        return text(withWarning(`${formatHeader(snapshot)}\n\n${formatDetail(detail(snapshot, args.set, args.sql === true))}`, warning));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "timeline",
    {
      title: "Migration runs",
      description: "Recent migration runs across environments, newest first, including failed and unconfirmed ones.",
      inputSchema: {
        ...common,
        environment: z.string().optional(),
        set: z.string().optional().describe("Only this migration's runs."),
        kind: z.enum(TIMELINE_KINDS).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { projects } = await readProjects();
        const { project } = await pickProject(projects, args.cwd ?? process.cwd(), args.project);
        const { events, errors } = await timeline(project, args);
        return text(formatTimeline(events, errors));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "rehearse",
    {
      title: "Dry-run migrations",
      description:
        "Runs a migration's pending steps against an environment inside one transaction and rolls it all back, to prove the SQL works there. Nothing is kept, but it does take the same locks while it runs.",
      inputSchema: { ...runShape, to: z.string().optional().describe("The last version to include.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { snapshot } = await load(args);
        const { environment, set, result } = await rehearse(snapshot, args);
        return text(formatRehearsal(environment, set, result));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "apply",
    {
      title: "Apply migrations",
      description:
        "Applies a migration's pending steps to an environment, oldest first, each in its own transaction with its ledger row. Stops at the first failure. Reads the SQL from this checkout.",
      inputSchema: {
        ...runShape,
        to: z.string().optional().describe("The last version to apply."),
        recordOnly: z.boolean().optional().describe("Mark the steps as run without running their SQL, for a change made by hand."),
        allowOutOfOrder: z.boolean().optional().describe("Run steps older than one this environment already has."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const { snapshot } = await load(args);
        const outcome = await runSteps(snapshot, "apply", args);
        return { ...text(formatRun(outcome)), isError: outcome.steps.some((step) => step.status === "failed") };
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "revert",
    {
      title: "Revert migrations",
      description:
        "Reverts a migration's applied steps on an environment, newest first, using the revert files. Stops at a step with no revert file.",
      inputSchema: {
        ...runShape,
        to: z.string().optional().describe("The oldest version to revert; it is reverted too, after everything newer."),
        recordOnly: z.boolean().optional().describe("Remove the ledger rows without running any SQL."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const { snapshot } = await load(args);
        const outcome = await runSteps(snapshot, "revert", args);
        return { ...text(formatRun(outcome)), isError: outcome.steps.some((step) => step.status === "failed") };
      } catch (error) {
        return failure(error);
      }
    },
  );

  await server.connect(new StdioServerTransport());
}

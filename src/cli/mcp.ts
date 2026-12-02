import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod";
import { TIMELINE_KINDS } from "@/lib/migrations/timeline";
import { findEnvironment, pickProject, readProjects } from "./config";
import {
  formatDetail,
  formatHeader,
  formatPlan,
  formatRehearsal,
  formatRelease,
  formatRun,
  formatStatus,
  formatTimeline,
  planVerb,
} from "./format";
import { detail, execute, prepare, readSnapshot, rehearse, status, timeline, type PreparedRun } from "./plane";
import { release } from "./release";

const INSTRUCTIONS = `YTDB tracks which SQL migrations each environment (dev, staging, prod…) has run, in a ledger table inside each database.
A migration is a folder of numbered steps (apply/0001_x.sql with a matching revert/0001_x.sql), usually with a README note on how to roll it out.

- Start with \`status\`: from inside a checkout it lists the migrations this branch adds or changes and where each environment stands.
- Before running anything, read the migration's note with \`migration\`; it often says what must deploy first.
- \`release\` answers what has to run before dev ships to main, and in what order: every migration the release brings, where each environment stands, and the README's "Before deploying" and "After deploying" steps. Rollout steps belong in that README, not in your own notes.
- \`rehearse\` runs pending steps in a transaction that is rolled back, to prove the SQL works against that database.
- \`apply\` and \`revert\` change the database, and only run on environments that are not protected.
- Protected environments (prod by default) go through \`apply_protected\` and \`revert_protected\`, which need \`confirm\` set to the environment's name. Only call them after the user has said, in this conversation, to run that migration on that environment. When the client supports it, the user is also asked to approve the exact steps directly.`;

const common = {
  project: z.string().optional().describe("Project name from the YTDB config. Defaults to the one this checkout belongs to."),
  cwd: z
    .string()
    .optional()
    .describe("A folder inside the checkout to read, when it is not the server's working directory."),
};

const target = {
  ...common,
  set: z.string().describe("The migration's name — its folder, like custom-domains."),
  environment: z.string().describe("The environment to run against, like dev."),
  versions: z.array(z.string()).optional().describe("Exactly these step versions, instead of a range."),
};

const confirmField = z.string().describe("The environment's name, like prod. Only after the user said to run there.");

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

function finish(outcome: Awaited<ReturnType<typeof execute>>) {
  return { ...text(formatRun(outcome)), isError: outcome.steps.some((step) => step.status === "failed") };
}

/**
 * Asks the person directly, past the agent, to approve a run on a protected
 * environment. A client that cannot ask leaves the tool's own permission
 * prompt and \`confirm\` as the gate.
 */
async function approve(server: McpServer, prepared: PreparedRun): Promise<void> {
  const elicitation = server.server.getClientCapabilities()?.elicitation;
  if (!elicitation || (elicitation.url && !elicitation.form)) return;
  const name = prepared.environment.name;
  const answer = await server.server.elicitInput({
    mode: "form",
    message: `${formatPlan(prepared)}\n\nType ${name} to ${planVerb(prepared).toLowerCase()} ${prepared.steps.length === 1 ? "it" : "them"}.`,
    requestedSchema: {
      type: "object",
      properties: { confirm: { type: "string", title: `Type ${name} to approve` } },
      required: ["confirm"],
    },
  });
  if (answer.action !== "accept") throw new Error(`The user did not approve this on ${name}. Nothing ran.`);
  if (String(answer.content?.confirm ?? "").trim() !== name) {
    throw new Error(`The name typed did not match ${name}. Nothing ran.`);
  }
}

function withWarning(body: string, warning: string | null): string {
  return warning ? `${body}\n\n! ${warning}` : body;
}

export async function serve(version: string): Promise<void> {
  await createServer(version).connect(new StdioServerTransport());
}

export function createServer(version: string): McpServer {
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
    "release",
    {
      title: "Release plan",
      description:
        "What has to run before the head branch (origin/dev) ships to the base (origin/main), in order: each migration the release brings, which pull request brought it, where every environment stands, and the Before/After deploying steps from its README. Reads git, GitHub and each ledger; changes nothing.",
      inputSchema: {
        ...common,
        base: z.string().optional().describe("The branch production runs. Defaults to the project's setting, else origin/main."),
        head: z.string().optional().describe("The branch about to ship. Defaults to the project's setting, else origin/dev."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { projects, warning } = await readProjects();
        const { project } = await pickProject(projects, args.cwd ?? process.cwd(), args.project);
        return text(withWarning(formatRelease(await release(project, { base: args.base, head: args.head })), warning));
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
      inputSchema: {
        ...target,
        to: z.string().optional().describe("The last version to include."),
        confirm: confirmField.optional().describe("The environment's name. Required for protected environments; only after the user said so."),
      },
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

  const applyFields = {
    to: z.string().optional().describe("The last version to apply."),
    recordOnly: z.boolean().optional().describe("Mark the steps as run without running their SQL, for a change made by hand."),
    allowOutOfOrder: z.boolean().optional().describe("Run steps older than one this environment already has."),
  };
  const revertFields = {
    to: z.string().optional().describe("The oldest version to revert; it is reverted too, after everything newer."),
    recordOnly: z.boolean().optional().describe("Remove the ledger rows without running any SQL."),
  };
  const descriptions = {
    apply:
      "Applies a migration's pending steps to an environment, oldest first, each in its own transaction with its ledger row. Stops at the first failure. Reads the SQL from this checkout.",
    revert:
      "Reverts a migration's applied steps on an environment, newest first, using the revert files. Stops at a step with no revert file.",
  };

  for (const direction of ["apply", "revert"] as const) {
    const fields = direction === "apply" ? applyFields : revertFields;
    const verb = direction === "apply" ? "Apply" : "Revert";

    server.registerTool(
      direction,
      {
        title: `${verb} migrations`,
        description: `${descriptions[direction]} Refuses protected environments; those go through ${direction}_protected.`,
        inputSchema: { ...target, ...fields },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async (args) => {
        try {
          const { snapshot } = await load(args);
          const environment = findEnvironment(snapshot.project, args.environment);
          if (environment.protected) {
            throw new Error(
              `${environment.name} is protected, so this tool will not run there. If the user said to, use ${direction}_protected with confirm: "${environment.name}".`,
            );
          }
          return finish(await execute(snapshot, prepare(snapshot, direction, args), undefined));
        } catch (error) {
          return failure(error);
        }
      },
    );

    server.registerTool(
      `${direction}_protected`,
      {
        title: `${verb} migrations on a protected environment`,
        description:
          `${descriptions[direction]} Only for protected environments, like prod. ` +
          "Kept apart from the other tool so approving one never approves the other.",
        inputSchema: { ...target, ...fields, confirm: confirmField },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async (args) => {
        try {
          const { snapshot } = await load(args);
          const environment = findEnvironment(snapshot.project, args.environment);
          if (!environment.protected) {
            throw new Error(`${environment.name} is not protected; use ${direction} instead.`);
          }
          if (args.confirm !== environment.name) {
            throw new Error(`${environment.name} is protected. Ask the user, then pass confirm: "${environment.name}".`);
          }
          const prepared = prepare(snapshot, direction, args);
          if (prepared.steps.length > 0) await approve(server, prepared);
          return finish(await execute(snapshot, prepared, args.confirm));
        } catch (error) {
          return failure(error);
        }
      },
    );
  }

  return server;
}

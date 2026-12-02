import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveRoot } from "@/lib/migrations/repo";
import { DEFAULT_LEDGER_SCHEMA, isLedgerSchema } from "@/lib/migrations/types";

const run = promisify(execFile);

/**
 * One database a project migrates. The browser keeps its connections to
 * itself, so a command run outside it reads them from this file instead.
 */
export type EnvironmentConfig = {
  name: string;
  /** The connection string, or the variable holding it. */
  url?: string;
  urlEnv?: string;
  /**
   * Runs here need `confirm` set to the environment's name. Defaults to true for
   * anything named like production.
   */
  protected?: boolean;
};

export type ProjectConfig = {
  name: string;
  /** The migrations folder, in any checkout of the repository. */
  migrations: string;
  ledgerSchema?: string;
  /** The ref a branch's migrations are compared against. Defaults to the folder's own checkout. */
  base?: string;
  environments: EnvironmentConfig[];
};

export type Environment = { name: string; url: string; protected: boolean };

export type Project = {
  name: string;
  migrations: string;
  ledgerSchema: string;
  base: string | null;
  environments: Environment[];
};

export function configPath(env = process.env): string {
  return env.YTDB_CONFIG ? resolve(env.YTDB_CONFIG) : join(homedir(), ".ytdb", "config.json");
}

export const CONFIG_EXAMPLE = `{
  "projects": [
    {
      "name": "app",
      "migrations": "~/code/app/src/migrations",
      "environments": [
        { "name": "dev", "url": "postgresql://…" },
        { "name": "prod", "urlEnv": "PROD_DATABASE_URL" }
      ]
    }
  ]
}`;

const PRODUCTION_NAMES = /^(prod|production|live|main)$/i;

function fail(message: string): never {
  throw new Error(`${message}\n\nYTDB reads its projects from ${configPath()}, shaped like:\n${CONFIG_EXAMPLE}`);
}

function parseEnvironment(value: unknown, project: string): Environment {
  const item = value as EnvironmentConfig;
  if (!item || typeof item.name !== "string" || !item.name.trim()) {
    fail(`An environment of "${project}" has no name.`);
  }
  const name = item.name.trim();
  const url = typeof item.url === "string" && item.url ? item.url : item.urlEnv ? process.env[item.urlEnv] : undefined;
  return {
    name,
    // A missing variable is reported when that environment is used, not here, so the others still work.
    url: url ?? "",
    protected: typeof item.protected === "boolean" ? item.protected : PRODUCTION_NAMES.test(name),
  };
}

function parseProject(value: unknown): Project {
  const item = value as ProjectConfig;
  if (!item || typeof item.name !== "string" || typeof item.migrations !== "string") {
    fail("Every project needs a name and a migrations folder.");
  }
  if (!Array.isArray(item.environments) || item.environments.length === 0) {
    fail(`"${item.name}" lists no environments.`);
  }
  return {
    name: item.name,
    migrations: resolveRoot(item.migrations),
    ledgerSchema: isLedgerSchema(item.ledgerSchema) ? item.ledgerSchema : DEFAULT_LEDGER_SCHEMA,
    base: typeof item.base === "string" && item.base ? item.base : null,
    environments: item.environments.map((environment) => parseEnvironment(environment, item.name)),
  };
}

export async function readProjects(): Promise<{ projects: Project[]; warning: string | null }> {
  const path = configPath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    fail(`No config at ${path}.`);
  }
  let parsed: { projects?: unknown };
  try {
    parsed = JSON.parse(text) as { projects?: unknown };
  } catch (error) {
    fail(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) fail(`${path} lists no projects.`);
  const mode = (await stat(path)).mode;
  const warning =
    process.platform !== "win32" && mode & 0o077
      ? `${path} holds connection strings but other users can read it. Run: chmod 600 ${path}`
      : null;
  return { projects: parsed.projects.map(parseProject), warning };
}

async function gitPath(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 5_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Where `cwd` sits: the checkout's top folder and the repository it belongs to. */
export async function locate(cwd: string): Promise<{ top: string; repo: string } | null> {
  const [top, repo] = await Promise.all([
    gitPath(cwd, ["rev-parse", "--show-toplevel"]),
    gitPath(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  return top && repo ? { top, repo } : null;
}

/**
 * The project to work on: the one named, else the one whose repository `cwd` is
 * in — any worktree of it — else the only one there is.
 */
export async function pickProject(
  projects: Project[],
  cwd: string,
  name?: string,
): Promise<{ project: Project; checkout: string | null }> {
  const here = await locate(cwd);
  if (name) {
    const project = projects.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (!project) throw new Error(`No project "${name}". Known: ${projects.map((item) => item.name).join(", ")}`);
    const repo = (await locate(project.migrations))?.repo;
    return { project, checkout: here && repo === here.repo ? here.top : null };
  }
  if (here) {
    for (const project of projects) {
      if ((await locate(project.migrations))?.repo === here.repo) return { project, checkout: here.top };
    }
  }
  if (projects.length === 1) return { project: projects[0], checkout: null };
  throw new Error(
    `${cwd} is not inside any project's repository. Pass a project: ${projects.map((item) => item.name).join(", ")}`,
  );
}

export function findEnvironment(project: Project, name: string): Environment {
  const environment = project.environments.find((item) => item.name.toLowerCase() === name.toLowerCase());
  if (!environment) {
    throw new Error(
      `"${project.name}" has no environment "${name}". Known: ${project.environments.map((item) => item.name).join(", ")}`,
    );
  }
  if (!environment.url) throw new Error(`${environment.name} has no connection string (its url or urlEnv is empty).`);
  return environment;
}

import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveRoot } from "@/lib/migrations/repo";
import { DEFAULT_LEDGER_SCHEMA, isLedgerSchema } from "@/lib/migrations/types";
import type { ReleaseSettings } from "@/lib/releases/types";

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
  /** What `ytdb release` compares. Each part defaults to origin/main, origin/dev and next-release. */
  release?: Partial<ReleaseSettings>;
  environments: EnvironmentConfig[];
};

export type Environment = { name: string; url: string; protected: boolean };

export type Project = {
  name: string;
  migrations: string;
  ledgerSchema: string;
  base: string | null;
  release: Partial<ReleaseSettings>;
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

/** Names like prod, Production, jestr-prod or "Live DB" — whole words only, so "producer" is not one. */
export function looksProtected(name: string): boolean {
  return /^main$/i.test(name.trim()) || /(^|[^a-z])(prod|production|live)([^a-z]|$)/i.test(name);
}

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
    protected: typeof item.protected === "boolean" ? item.protected : looksProtected(name),
  };
}

function parseRelease(value: unknown): Partial<ReleaseSettings> {
  if (!value || typeof value !== "object") return {};
  const item = value as Record<string, unknown>;
  return Object.fromEntries(
    (["base", "head", "label"] as const)
      .filter((key) => typeof item[key] === "string" && (item[key] as string).trim())
      .map((key) => [key, (item[key] as string).trim()]),
  );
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
    release: parseRelease(item.release),
    environments: item.environments.map((environment) => parseEnvironment(environment, item.name)),
  };
}

export async function readProjects(): Promise<{ projects: Project[]; warning: string | null }> {
  const path = configPath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    fail(`No config at ${path}. Save one from the Connections page with Terminal, or write it by hand.`);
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

/** What the browser knows about one project: a migrations folder and the connections that share it. */
export type ExportedProject = {
  migrations: string;
  ledgerSchema: string;
  /** The release branches picked on the Release tab, when they are not the defaults. */
  release?: ReleaseSettings;
  environments: { name: string; url: string; protected?: boolean }[];
};

export type SyncedProject = {
  name: string;
  migrations: string;
  /** How the file compares with the browser, before any write. */
  state: "new" | "changed" | "same";
  environments: { name: string; protected: boolean; fromVariable: boolean }[];
};

export type ConfigSync = {
  path: string;
  exists: boolean;
  written: boolean;
  projects: SyncedProject[];
  /** Projects in the file with no folder in the browser, left exactly as they are. */
  kept: string[];
};

function sameFolder(raw: unknown, folder: string): boolean {
  try {
    return typeof raw === "string" && resolveRoot(raw) === folder;
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so key order written by hand never reads as a change. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

function uniqueName(wanted: string, taken: Set<string>): string {
  let name = wanted;
  for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${wanted}-${count}`;
  taken.add(name.toLowerCase());
  return name;
}

/**
 * Folds the browser's projects into the config file, matched by migrations
 * folder. Hand-written parts survive: a project's name and base, other projects,
 * and any environment that reads its connection string from a variable rather
 * than holding it. Writes only when `write` is set; otherwise reports the drift.
 */
export async function syncProjects(exported: ExportedProject[], write: boolean): Promise<ConfigSync> {
  const path = configPath();
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch {
    // No file yet; the first save creates it.
  }
  let file: { projects?: unknown; [key: string]: unknown } = {};
  if (text !== null) {
    try {
      file = JSON.parse(text) as typeof file;
    } catch (error) {
      throw new Error(`${path} is not valid JSON, so it was left alone: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const existing = (Array.isArray(file.projects) ? file.projects : []) as (ProjectConfig & Record<string, unknown>)[];

  const folders = exported.map((project) => resolveRoot(project.migrations));
  const others = existing.filter((item) => !folders.some((folder) => sameFolder(item.migrations, folder)));
  const taken = new Set(others.map((item) => String(item.name).toLowerCase()));

  const projects: ProjectConfig[] = [];
  const report: SyncedProject[] = [];
  for (const [index, project] of exported.entries()) {
    const folder = folders[index];
    const before = existing.find((item) => sameFolder(item.migrations, folder));
    const top = (await locate(folder))?.top;
    const name = uniqueName(before?.name ?? basename(top ?? folder), taken);
    const previous = Array.isArray(before?.environments) ? before.environments : [];

    const environments: EnvironmentConfig[] = project.environments.map((environment) => {
      const old = previous.find((item) => item.name?.toLowerCase() === environment.name.toLowerCase());
      const isProtected =
        environment.protected ?? (typeof old?.protected === "boolean" ? old.protected : looksProtected(environment.name));
      return old?.urlEnv && !old.url
        ? { name: environment.name, urlEnv: old.urlEnv, protected: isProtected }
        : { name: environment.name, url: environment.url, protected: isProtected };
    });
    // An environment written by hand, reading a variable, has no connection in the browser to replace it.
    for (const old of previous) {
      if (old.urlEnv && !old.url && !environments.some((item) => item.name.toLowerCase() === old.name?.toLowerCase())) {
        environments.push(old);
      }
    }

    const next: ProjectConfig = {
      ...before,
      name,
      migrations: before && typeof before.migrations === "string" ? before.migrations : folder,
      ledgerSchema: project.ledgerSchema,
      ...(project.release ? { release: project.release } : {}),
      environments,
    };
    projects.push(next);
    report.push({
      name,
      migrations: folder,
      state: !before ? "new" : canonical(before) === canonical(next) ? "same" : "changed",
      environments: environments.map((item) => ({
        name: item.name,
        protected: item.protected === true,
        fromVariable: Boolean(item.urlEnv && !item.url),
      })),
    });
  }

  const output = `${JSON.stringify({ ...file, projects: [...others, ...projects] }, null, 2)}\n`;
  if (write && output !== text) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, output, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  }

  return {
    path,
    exists: text !== null || write,
    written: write,
    projects: report,
    kept: others.map((item) => String(item.name)),
  };
}

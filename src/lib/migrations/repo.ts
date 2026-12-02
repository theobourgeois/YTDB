import "server-only";
import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { mergeWorktreeSets, type WorktreeCopy } from "./merge";
import { mergeFiles, parseMigrationFiles, type ImportedFile } from "./parse";
import {
  MAX_NOTE_LENGTH,
  repoSetId,
  type MigrationOrigin,
  type MigrationSet,
  type NoteResult,
  type RepoCheckout,
  type RepoRead,
} from "./types";

const run = promisify(execFile);

/** Same ceilings as a dropped folder: a stray path cannot make the bridge walk a disk. */
const MAX_FILES_PER_SET = 2_000;
const MAX_DEPTH = 6;
const MAX_SETS = 500;

/** Folders that are never migrations, however many .sql files they hold. */
const IGNORED_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build"]);

/** `~/code/app` → `/Users/me/code/app`; anything relative is refused, since the bridge's cwd is not the user's. */
export function resolveRoot(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Missing folder");
  const expanded =
    trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  if (!isAbsolute(expanded)) throw new Error(`"${trimmed}" is not an absolute path`);
  return resolve(expanded);
}

/** Files at the top of a migration's folder read as its note, in order of preference. */
export const NOTE_FILES = ["readme.md", "notes.md", "note.md", "readme.txt", "notes.txt", "note.txt"];

/** Where a new note is written, when the folder has none: the first name not already taken. */
const NEW_NOTE_FILES = ["README.md", "NOTES.md"];

/**
 * The note beside a migration's SQL. A file too long to be a note — a whole
 * project's README, say — is passed over rather than shown or overwritten.
 */
async function readNote(dir: string): Promise<{ note: string; notePath: string } | null> {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  for (const wanted of NOTE_FILES) {
    const name = names.find((candidate) => candidate.toLowerCase() === wanted);
    if (!name) continue;
    const notePath = join(dir, name);
    if ((await stat(notePath)).size > MAX_NOTE_LENGTH) continue;
    return { note: (await readFile(notePath, "utf8")).trim(), notePath };
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Every .sql file under `dir`, as paths relative to it, in a stable order. */
async function collectSql(dir: string, depth: number, into: string[]): Promise<void> {
  if (depth > MAX_DEPTH || into.length >= MAX_FILES_PER_SET) return;
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSql(path, depth + 1, into);
    } else if (entry.isFile() && /\.sql$/i.test(entry.name)) {
      into.push(path);
      if (into.length >= MAX_FILES_PER_SET) return;
    }
  }
}

async function readSet(
  root: string,
  dir: string,
  name: string,
): Promise<MigrationSet | null> {
  const paths: string[] = [];
  await collectSql(dir, 0, paths);
  if (paths.length === 0) return null;

  let newest = 0;
  const files: ImportedFile[] = [];
  for (const path of paths) {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    files.push({ path: relative(dir, path).split(/[\\/]/).join("/"), text });
    newest = Math.max(newest, info.mtimeMs);
  }

  const parsed = parseMigrationFiles(files);
  if (parsed.errors.length > 0 && parsed.applies.size === 0) return null;
  const report = mergeFiles([], parsed);
  const found = await readNote(dir);
  return {
    id: repoSetId(name),
    name,
    // The newest file's time, so a list sorted by it shows recent work first.
    importedAt: Math.round(newest),
    steps: report.steps,
    skipped: report.skipped,
    note: found?.note || undefined,
    source: { root, path: dir, notePath: found?.notePath },
  };
}

async function git(root: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", root, ...args], {
      timeout: 5_000,
      // Reading never refreshes another checkout's index, so it cannot fight a commit there for the lock.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** Which checkout the folder is in, so the page can say which branch it is looking at. */
async function describeCheckout(root: string): Promise<RepoRead["git"]> {
  const branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === null) return null;
  const [commit, status] = await Promise.all([
    git(root, ["rev-parse", "--short", "HEAD"]),
    git(root, ["status", "--porcelain", "--", "."]),
  ]);
  return { branch, commit: commit ?? "", dirty: Boolean(status) };
}

type Checkout = RepoCheckout & {
  /** The commit it has checked out. */
  head: string;
};

type Checkouts = {
  list: Checkout[];
  /** Where the folder sits inside any one checkout, like `src/lib/supabase/migrations`. */
  subpath: string;
  /** Top folder of the checkout the saved folder itself is in. */
  current: string;
};

/**
 * Every checkout of the repository `folder` is in — the main one and each git
 * worktree — that has the same folder at the same place. Git already knows them
 * all, so a new worktree shows up here without being pointed at.
 */
async function findCheckouts(folder: string): Promise<Checkouts | null> {
  const [top, listing] = await Promise.all([
    git(folder, ["rev-parse", "--show-toplevel"]),
    git(folder, ["worktree", "list", "--porcelain"]),
  ]);
  if (!top || listing === null) return null;
  // Git answers with the real path, so the saved one is resolved the same way before comparing.
  const subpath = relative(top, await realpath(folder));

  const found: { path: string; head: string; branch: string; usable: boolean }[] = [];
  for (const block of listing.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!path) continue;
    const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length) ?? "";
    found.push({
      path,
      head,
      branch: ref ? ref.replace(/^refs\/heads\//, "") : head.slice(0, 7),
      usable: !lines.some((line) => line === "bare" || line.startsWith("prunable")),
    });
  }

  const list: Checkout[] = [];
  for (const [index, item] of found.entries()) {
    if (!item.usable || !(await isDirectory(join(item.path, subpath)))) continue;
    list.push({ path: item.path, branch: item.branch, main: index === 0, head: item.head });
  }
  return { list, subpath, current: top };
}

/**
 * Reads a migrations folder. With no checkout named, every worktree of the
 * repository is folded into the saved folder's list, so work on any branch shows
 * without hunting for it. Naming a checkout reads that one worktree alone; one
 * that has since been removed falls back to the folder as saved.
 */
export async function readRepo(input: string, checkoutInput: string | null = null): Promise<RepoRead> {
  const saved = resolveRoot(input);
  const checkouts = (await isDirectory(saved)) ? await findCheckouts(saved) : null;
  const list = checkouts?.list.map(({ path, branch, main }) => ({ path, branch, main })) ?? [];
  const picked = checkoutInput
    ? checkouts?.list.find((candidate) => candidate.path === resolve(checkoutInput))
    : undefined;

  if (picked && checkouts) {
    const root = join(picked.path, checkouts.subpath);
    return {
      ...(await readFolder(root)),
      git: await describeCheckout(root),
      checkouts: list,
      checkout: picked.path,
    };
  }

  const [read, git] = await Promise.all([readFolder(saved), describeCheckout(saved)]);
  const others = checkouts?.list.filter((item) => item.path !== checkouts.current) ?? [];
  const sets =
    checkouts && git && others.length > 0
      ? mergeWorktreeSets(
          read.sets,
          { branch: git.branch, path: checkouts.current },
          await readWorktreeChanges(checkouts.current, checkouts.subpath, others),
        )
      : read.sets;
  return { ...read, sets, git, checkouts: list, checkout: null };
}

/** How many git commands run at once while scanning worktrees. */
const WORKTREE_CONCURRENCY = 16;

/** Commits never change, so a merge base found once holds for as long as the bridge runs. */
const mergeBases = new Map<string, string | null>();

async function mergeBase(repo: string, left: string, right: string): Promise<string | null> {
  const key = `${left}:${right}`;
  if (!mergeBases.has(key)) mergeBases.set(key, await git(repo, ["merge-base", left, right]));
  return mergeBases.get(key) ?? null;
}

async function mapPool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index]);
      }
    }),
  );
  return out;
}

/** Loose files at the root form a set named after the root, so they are read as one. */
const LOOSE = Symbol("loose");

type Touched = Set<string | typeof LOOSE>;

/**
 * What one worktree's folder had changed at its last scan. Asking git again
 * costs a few processes per worktree — seconds, across a hundred of them — so
 * a scan is kept until a file under the folder changes, the worktree moves to
 * another commit, or the saved folder's does.
 */
type Scan = {
  repo: string;
  head: string;
  since: string;
  touched: Touched;
  /** Set by the watcher; a stale scan is redone on the next read. */
  stale: boolean;
  watcher: FSWatcher;
};

/**
 * Only where watching a folder tree is one subscription to the OS. Elsewhere it
 * means a watch per folder, a hundred worktrees deep, so every read scans afresh.
 */
const CAN_WATCH = process.platform === "darwin" || process.platform === "win32";

/** Kept on `globalThis` so a reloaded module in development does not strand its watchers. */
const scans: Map<string, Scan> = ((globalThis as { __ytdbWorktreeScans?: Map<string, Scan> })
  .__ytdbWorktreeScans ??= new Map());

function dropScan(dir: string): void {
  scans.get(dir)?.watcher.close();
  scans.delete(dir);
}

/** A scan with a watcher already on the folder, so a write during the scan itself marks it stale. */
function watchedScan(dir: string, repo: string): Scan | null {
  const existing = scans.get(dir);
  if (existing) return existing;
  if (!CAN_WATCH) return null;
  try {
    const scan: Scan = {
      repo,
      head: "",
      since: "",
      touched: new Set(),
      stale: true,
      watcher: watch(dir, { recursive: true, persistent: false }, () => {
        scan.stale = true;
      }),
    };
    scan.watcher.on("error", () => dropScan(dir));
    scans.set(dir, scan);
    return scan;
  } catch {
    return null;
  }
}

/** The sets a checkout has changed since `since` — committed, staged, edited or brand new. */
async function touchedSince(
  checkoutPath: string,
  pathspec: string,
  prefix: string,
  since: string,
): Promise<{ names: Touched; failed: boolean }> {
  const [changed, untracked] = await Promise.all([
    git(checkoutPath, ["diff", "--name-only", "-z", "--no-renames", since, "--", pathspec]),
    git(checkoutPath, ["ls-files", "-z", "--others", "--exclude-standard", "--", pathspec]),
  ]);
  const names: Touched = new Set();
  for (const file of [...(changed ?? "").split("\0"), ...(untracked ?? "").split("\0")]) {
    if (!file.startsWith(prefix) || !/\.sql$/i.test(file)) continue;
    const parts = file.slice(prefix.length).split("/");
    if (parts.some((part) => part.startsWith(".") || IGNORED_DIRS.has(part))) continue;
    names.add(parts.length === 1 ? LOOSE : parts[0]);
  }
  return { names, failed: changed === null || untracked === null };
}

/**
 * The migrations one checkout has added or changed since it branched off `base` —
 * a ref, or the saved folder's checkout when none is given. Null outside git, or
 * when the base cannot be found.
 */
export async function branchChanges(
  savedInput: string,
  checkoutPath: string,
  base: string | null,
): Promise<{ branch: string; base: string; names: string[] } | null> {
  const saved = resolveRoot(savedInput);
  const checkouts = await findCheckouts(saved);
  if (!checkouts) return null;
  const [baseHead, head, branch] = await Promise.all([
    git(base ? checkoutPath : checkouts.current, ["rev-parse", base ?? "HEAD"]),
    git(checkoutPath, ["rev-parse", "HEAD"]),
    git(checkoutPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
  ]);
  if (!baseHead || !head) return null;
  const since = (await git(checkoutPath, ["merge-base", baseHead, head])) ?? baseHead;
  const prefix = checkouts.subpath ? `${checkouts.subpath.split(/[\\/]/).join("/")}/` : "";
  const { names } = await touchedSince(checkoutPath, checkouts.subpath || ".", prefix, since);
  const root = join(checkoutPath, checkouts.subpath);
  return {
    branch: branch ?? head.slice(0, 7),
    base: base ?? (await git(checkouts.current, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? baseHead.slice(0, 7),
    names: [...names].map((name) => (name === LOOSE ? basename(root) : name)).sort(),
  };
}

/**
 * The sets each other worktree has changed since it branched off the saved
 * folder's checkout — committed, staged, edited or brand new. Only those are
 * read off its disk: a repository can have hundreds of worktrees, nearly all
 * holding the same files as the saved folder.
 */
async function readWorktreeChanges(
  current: string,
  subpath: string,
  others: Checkout[],
): Promise<WorktreeCopy[]> {
  const baseHead = await git(current, ["rev-parse", "HEAD"]);
  if (!baseHead) return [];
  const pathspec = subpath || ".";
  const prefix = subpath ? `${subpath.split(/[\\/]/).join("/")}/` : "";

  // Worktrees that are gone stop being watched.
  const live = new Set(others.map((checkout) => join(checkout.path, subpath)));
  for (const [dir, scan] of scans) if (scan.repo === current && !live.has(dir)) dropScan(dir);

  const touched = await mapPool(others, WORKTREE_CONCURRENCY, async (checkout) => {
    const since = (checkout.head && (await mergeBase(current, baseHead, checkout.head))) || baseHead;
    const scan = watchedScan(join(checkout.path, subpath), current);
    if (scan && !scan.stale && scan.head === checkout.head && scan.since === since) {
      return { checkout, names: scan.touched };
    }
    if (scan) scan.stale = false;

    const { names, failed } = await touchedSince(checkout.path, pathspec, prefix, since);
    if (scan) {
      // A git command that failed says nothing about the folder, so it is asked again next time.
      Object.assign(scan, { head: checkout.head, since, touched: names });
      if (failed) scan.stale = true;
    }
    return { checkout, names };
  });

  const copies: WorktreeCopy[] = [];
  for (const { checkout, names } of touched) {
    const root = join(checkout.path, subpath);
    const origin: MigrationOrigin = { branch: checkout.branch, path: checkout.path };
    for (const name of names) {
      try {
        const set =
          name === LOOSE
            ? (await readLoose(root)).set
            : (await isDirectory(join(root, name)))
              ? await readSet(root, join(root, name), name)
              : null;
        if (set) copies.push({ origin, set });
      } catch {
        // A worktree being deleted or rewritten mid-read just drops out of this read.
      }
    }
  }
  return copies;
}

/**
 * Reads a migrations folder straight off the disk.
 *
 * Each folder directly under the root that holds .sql files is one set, named
 * after the folder — `key-claims/apply/0001_….sql` is version 0001 of key-claims.
 * Any .sql files sitting in the root itself form a set named after the root, which
 * is what a flat folder of migrations means. Nothing is remembered between calls:
 * whatever branch is checked out is what comes back.
 */
async function readFolder(root: string): Promise<Pick<RepoRead, "root" | "sets" | "skipped">> {
  if (!(await isDirectory(root))) throw new Error(`${root} is not a folder`);

  const entries = (await readdir(root, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const sets: MigrationSet[] = [];
  const loose: string[] = [];
  const skipped: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      if (sets.length >= MAX_SETS) {
        skipped.push(`${entry.name} — over ${MAX_SETS} folders`);
        continue;
      }
      const set = await readSet(root, join(root, entry.name), entry.name);
      if (set) sets.push(set);
    } else if (entry.isFile() && /\.sql$/i.test(entry.name)) {
      loose.push(entry.name);
    }
  }

  if (loose.length > 0) {
    const read = await readLoose(root, loose);
    skipped.push(...read.skipped);
    if (read.set) sets.push(read.set);
  }

  return { root, sets, skipped };
}

/** The .sql files sitting in the root itself, read as one set named after the root. */
async function readLoose(
  root: string,
  names?: string[],
): Promise<{ set: MigrationSet | null; skipped: string[] }> {
  const loose =
    names ??
    (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /\.sql$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  const files: ImportedFile[] = [];
  let newest = 0;
  for (const name of loose) {
    const path = join(root, name);
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    files.push({ path: name, text });
    newest = Math.max(newest, info.mtimeMs);
  }
  const report = mergeFiles([], parseMigrationFiles(files));
  if (report.steps.length === 0) return { set: null, skipped: report.skipped };
  const name = basename(root);
  const found = await readNote(root);
  return {
    set: {
      id: repoSetId(name),
      name,
      importedAt: Math.round(newest),
      steps: report.steps,
      skipped: [],
      note: found?.note || undefined,
      source: { root, path: root, notePath: found?.notePath },
    },
    skipped: report.skipped,
  };
}

/**
 * Writes a migration's note into its folder, so it is committed with the SQL and
 * whoever runs it next reads it. Only a folder the root actually reads as a
 * migration can be written to, and only its note file; an empty note removes it.
 */
export async function writeNote(rootInput: string, pathInput: string, text: string): Promise<NoteResult> {
  // The root a set reports is the folder it was read from, worktree and all.
  const { root, sets } = await readFolder(resolveRoot(rootInput));
  const dir = resolve(pathInput);
  const set = sets.find((candidate) => candidate.source?.path === dir);
  if (!set?.source) throw new Error(`${dir} is not a migration in ${root}`);

  const note = text.replace(/\r\n/g, "\n").trim();
  if (note.length > MAX_NOTE_LENGTH) {
    throw new Error(`That note is over ${MAX_NOTE_LENGTH.toLocaleString()} characters`);
  }

  const existing = set.source.notePath;
  if (!note) {
    if (existing) await unlink(existing);
    return { note: null, notePath: null };
  }

  let target = existing;
  if (!target) {
    for (const name of NEW_NOTE_FILES) {
      if (!(await exists(join(dir, name)))) {
        target = join(dir, name);
        break;
      }
    }
  }
  if (!target) throw new Error(`${dir} already has a README.md and NOTES.md too long to be a note`);

  // A new file is created exclusively, so a file that appeared since the read is never clobbered.
  await writeFile(target, `${note}\n`, { encoding: "utf8", flag: existing ? "w" : "wx" });
  return { note, notePath: target };
}

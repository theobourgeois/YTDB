# YTDB

YTDB is a fast, local-first PostgreSQL browser and migration tool. Run `npx @theobourgeois/ytdb` and it opens in your browser, with every query going through a small process on your own machine, so connection strings and data never leave it. Point it at your repo's migrations folder and it shows where dev, staging and prod each stand on every migration, lets you apply or revert them one step at a time with notes for whoever runs them next, and keeps a timeline of every run in the database itself. Each environment gets its own color, so you always know whether you're about to touch prod. It also browses and edits tables, follows foreign keys, runs read-only SQL, and diffs two databases' schemas into migration SQL.

![The migrations list showing which migrations dev, staging and prod have applied](docs/images/migrations.png)

![A migration's page on staging with its note and a per-environment checklist](docs/images/migration-detail.png)

![The timeline of migration runs across all three environments](docs/images/timeline.png)

![Browsing the products table on prod](docs/images/table.png)

## From the terminal and your agent

The same migration state is available without opening the browser:

```sh
npx @theobourgeois/ytdb status            # where each environment stands on this branch's migrations
npx @theobourgeois/ytdb show custom-domains --sql
npx @theobourgeois/ytdb release           # what has to run before dev ships to main, in order
npx @theobourgeois/ytdb timeline --env prod
npx @theobourgeois/ytdb rehearse custom-domains --env dev
npx @theobourgeois/ytdb apply custom-domains --env dev --to 0003
```

`apply` and `revert` print the exact steps first and ask before running. On a protected environment you have to type its name; `--yes` skips the question everywhere else, and `--confirm prod` stands in for typing it in scripts.

Run from inside a worktree, `status` lists only the migrations that branch adds or changes. On a branch that touches none, it lists the ones some environment hasn't run yet. Add `--json` to get machine-readable output.

### Releases

`release` answers what has to run before dev → main, and in what order. It reads every commit on `origin/dev` that `origin/main` doesn't have, and lists each migration they add or change. The list is oldest first, with the pull request that brought it, where every environment stands, and the steps from the migration's README. Open pull requests labelled `next-release` are included as planned. Open pull requests with migrations that aren't planned are listed at the end. `--base` and `--head` compare other branches.

Write a migration's rollout in its README, under headings that say when each step happens. `release` lifts these sections out:

```md
## Before deploying the code
1. Run apply/0001 and apply/0002 on each environment.

## After deploying the code
1. Run apply/0003, the cutover, once the new code is live.

## Revert
revert/0003, then redeploy the old code, then revert/0002 and revert/0001.
```

Headings with "before" or "after" in them go under Before deploying and After deploying. Ones like "Rollout", "Apply order" or "Deploy" are shown as the rollout. Anything under "Revert", "Rollback" or "Undo" is noted but not printed. A README with none of these headings is printed whole.

`npx @theobourgeois/ytdb mcp` serves the same state to an agent over stdio, along with `rehearse`, `apply` and `revert`:

```sh
claude mcp add ytdb -- npx -y @theobourgeois/ytdb mcp
```

Protected environments get their own tools, `apply_protected` and `revert_protected`, so a permission you give for one never covers the other. A setup that lets the agent read freely and run on dev, while asking every time for prod, looks like this in `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["mcp__ytdb__status", "mcp__ytdb__release", "mcp__ytdb__migration", "mcp__ytdb__timeline", "mcp__ytdb__rehearse", "mcp__ytdb__apply"],
    "ask": ["mcp__ytdb__apply_protected", "mcp__ytdb__revert_protected"]
  }
}
```

The protected tools also need `confirm` set to the environment's name. When the client supports MCP elicitation, the server goes on to show you the exact steps and asks you to type the name yourself, so the agent alone can never approve a prod run.

The commands read projects from `~/.ytdb/config.json` (or `YTDB_CONFIG`). The easiest way to fill it is **Terminal** on the Connections page. It saves one project per migrations folder, with each connection that uses that folder as an environment. It also lets you choose which environments are protected. Saving again updates those projects and leaves the rest of the file alone, including projects and `urlEnv` environments you wrote by hand. The button shows a dot when the file no longer matches the browser.

To write it by hand instead, keep the file private with `chmod 600`:

```json
{
  "projects": [
    {
      "name": "main-website",
      "migrations": "~/code/main-website/src/lib/supabase/migrations",
      "base": "dev",
      "environments": [
        { "name": "dev", "urlEnv": "DEV_DB_URL" },
        { "name": "prod", "url": "postgresql://…" }
      ]
    }
  ]
}
```

- `url` holds a connection string directly; `urlEnv` names an environment variable to read it from.
- Both the CLI and the agent use the same ledger as the browser, so a run from any of the three shows up in the others.
- `release` sets the branches `ytdb release` compares, like `{ "base": "origin/main", "head": "origin/dev", "label": "next-release" }`. Each part falls back to that default. Saving from the browser fills it from the Release tab's settings when they differ from the defaults.
- `base` is the branch that `status` compares against. It defaults to whatever the migrations folder's own checkout has checked out.
- Environments named `main`, or with `prod`, `production` or `live` as a word in their name, are protected: running against them needs `confirm` set to the environment's name. Set `"protected": true` or `false` to override that.
- `apply` and `revert` take `to` (inclusive) or an exact list of `versions`. `recordOnly` marks steps as run, or not run, without executing any SQL.

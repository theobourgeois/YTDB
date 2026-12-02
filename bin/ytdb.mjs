#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeOrigin, resolveHostedOrigin } from "../ytdb.config.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const defaultPort = 4371;
const defaultOrigin = resolveHostedOrigin();

function usage() {
  console.log(`YTDB ${packageJson.version}

Usage: npx @theobourgeois/ytdb [options]
       npx @theobourgeois/ytdb <command> [args]

Options:
  --port <number>    Local bridge port (default: ${defaultPort})
  --origin <url>     Hosted UI to open (default: ${defaultOrigin})
  --local            Open the UI directly on 127.0.0.1
  --no-open          Start without opening a browser
  --help, -h         Show this help
  --version, -v      Print the version

The origin can also be set with the YTDB_HOSTED_ORIGIN environment variable.

Commands:
  status [branch|pending|all]   Where each environment stands on this branch's migrations
  show <migration> [--sql]      One migration's note, steps and per-environment state
  release [--base] [--head]     What has to run before dev ships to main, in order
  timeline [--env <name>]       Recent runs across environments
  rehearse <migration> --env    Prove pending steps in a transaction that is rolled back
  apply <migration> --env       Run pending steps after showing them and asking
  revert <migration> --env      Undo applied steps after showing them and asking
  mcp                           Serve migrations to an agent over stdio (Claude Code, T3 Code…)

Commands read projects and connection strings from ~/.ytdb/config.json
(or YTDB_CONFIG). Run \`ytdb status --help\` for their options.`);
}

function optionValue(name) {
  const exact = process.argv.indexOf(name);
  if (exact !== -1) return process.argv[exact + 1];
  const prefix = `${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const CLI_COMMANDS = ["status", "show", "release", "timeline", "rehearse", "apply", "revert", "mcp"];

if (CLI_COMMANDS.includes(process.argv[2])) {
  const cli = join(packageRoot, "dist", "cli.mjs");
  if (!existsSync(cli)) {
    console.error("YTDB: the command-line build is missing. Run `npm run build:cli` first.");
    process.exit(1);
  }
  const { main } = await import(pathToFileURL(cli).href);
  const code = await main(process.argv.slice(2), packageJson.version);
  // The MCP server keeps serving on stdin; every other command is done.
  if (process.argv[2] !== "mcp") process.exit(code);
} else {
  await startBridge();
}

async function startBridge() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    usage();
    process.exit(0);
  }
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    console.log(packageJson.version);
    process.exit(0);
  }

  const port = Number(optionValue("--port") ?? defaultPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    console.error("YTDB: --port must be an integer between 1024 and 65535.");
    process.exit(1);
  }

  const originOption = optionValue("--origin");
  const hostedOrigin = originOption === undefined ? defaultOrigin : normalizeOrigin(originOption);
  if (!hostedOrigin) {
    console.error("YTDB: --origin must be an http(s) URL, for example https://db.listen.yt.");
    process.exit(1);
  }

  const require = createRequire(import.meta.url);
  const nextBin = require.resolve("next/dist/bin/next");
  const buildId = join(packageRoot, ".next", "BUILD_ID");
  if (!existsSync(nextBin) || !existsSync(buildId)) {
    console.error("YTDB: the production application is missing. Run `npm run build` first.");
    process.exit(1);
  }

  const localOrigin = `http://127.0.0.1:${port}`;
  // The hosted UI remembers this port, so later visits to the bare origin find the bridge.
  const browserUrl = process.argv.includes("--local")
    ? `${localOrigin}/`
    : `${hostedOrigin}/#port=${port}`;

  const child = spawn(
    process.execPath,
    [nextBin, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: packageRoot,
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
        // The bridge trusts whichever origin this process actually opened.
        YTDB_HOSTED_ORIGIN: hostedOrigin,
        YTDB_LOG_DIR: join(homedir(), ".ytdb", "activity"),
      },
      stdio: "inherit",
    },
  );

  let stopped = false;
  child.once("exit", (code, signal) => {
    stopped = true;
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => child.kill(signal));
  }

  async function waitUntilReady() {
    for (let attempt = 0; attempt < 100 && !stopped; attempt += 1) {
      try {
        const response = await fetch(`${localOrigin}/api/health`);
        if (response.ok) return;
      } catch {
        // The server is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the local server did not become ready");
  }

  function openBrowser(url) {
    const command =
      platform() === "darwin"
        ? ["open", [url]]
        : platform() === "win32"
          ? ["cmd", ["/c", "start", "", url]]
          : ["xdg-open", [url]];
    const opener = spawn(command[0], command[1], { detached: true, stdio: "ignore" });
    opener.unref();
  }

  try {
    await waitUntilReady();
    console.log(`\nYTDB is ready: ${browserUrl}\n`);
    if (!process.argv.includes("--no-open")) openBrowser(browserUrl);
  } catch (error) {
    if (!stopped) {
      console.error(`YTDB: ${error instanceof Error ? error.message : String(error)}.`);
      child.kill("SIGTERM");
      process.exitCode = 1;
    }
  }
}

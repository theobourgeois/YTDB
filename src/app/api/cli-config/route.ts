import { syncProjects, type ExportedProject } from "@/cli/config";
import { isLedgerSchema } from "@/lib/migrations/types";
import { jsonHandler } from "../_lib";

type Body = { projects?: unknown; write?: unknown };

function parseProjects(value: unknown): ExportedProject[] {
  if (!Array.isArray(value)) throw new Error("Missing projects");
  return value.map((item: ExportedProject) => {
    if (!item || typeof item.migrations !== "string" || !Array.isArray(item.environments)) {
      throw new Error("Every project needs a migrations folder and environments");
    }
    if (!isLedgerSchema(item.ledgerSchema)) throw new Error(`"${item.ledgerSchema}" is not a ledger schema`);
    return {
      migrations: item.migrations,
      ledgerSchema: item.ledgerSchema,
      environments: item.environments.map((environment) => {
        if (typeof environment?.name !== "string" || !environment.name.trim() || typeof environment.url !== "string") {
          throw new Error("Every environment needs a name and a connection string");
        }
        return {
          name: environment.name.trim(),
          url: environment.url,
          protected: typeof environment.protected === "boolean" ? environment.protected : undefined,
        };
      }),
    };
  });
}

/**
 * Compares the browser's projects with ~/.ytdb/config.json, which `ytdb status`
 * and `ytdb mcp` read, and writes them into it when asked. No database is touched.
 */
export const POST = jsonHandler<Body>("cli-config", async (body) =>
  syncProjects(parseProjects(body.projects), body.write === true),
);

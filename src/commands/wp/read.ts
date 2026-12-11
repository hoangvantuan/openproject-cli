/**
 * Single-record reads: wp get and wp schema, and the option spellings
 * every single-record wp command shares.
 */

import { type Command } from "commander";
import { OpCliError } from "../../core/errors.js";
import { emitRows } from "../../core/define.js";
import { flattenHalRecord } from "../../core/hal.js";
import { apiGet } from "../../core/http.js";
import { parseProjectOverride } from "../../context/profile.js";
import { requireWpId, renderRecord, openProfile, linkIdOf, type WpRuntime } from "../runtime.js";

export const SCHEMA_COLUMNS = [
  { title: "FIELD", field: "field" },
  { title: "NAME", field: "name" },
  { title: "TYPE", field: "type" },
  { title: "REQUIRED", field: "required" },
  { title: "WRITABLE", field: "writable" },
] as const;

/** One row per available field of the project-and-type schema. */
export function schemaRows(schema: unknown): Array<Record<string, unknown>> {
  return Object.entries(schema as Record<string, unknown>)
    .filter(([key, value]) =>
      !key.startsWith("_")
      && typeof value === "object"
      && value !== null
      && !Array.isArray(value))
    .map(([field, definition]) => {
      const spec = definition as Record<string, unknown>;
      return {
        field,
        name: spec.name ?? "",
        type: spec.type ?? "",
        required: spec.required ?? false,
        writable: spec.writable ?? false,
      };
    });
}

/** The option spellings every single-record wp command shares. */
export const recordOptions = {
  json: "--json",
  fields: "--fields <list>",
  profile: "--profile <name>",
  project: "--project <name-or-id>",
};

/** wp get */
export function registerWpGetCommand(wp: Command, runtime: WpRuntime): void {
  wp.command("get")
    .description("Show one work package")
    .argument("<id>")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(
      async (
        reference: string,
        options: {
          json?: boolean;
          fields?: string;
          profile?: string;
          project?: string;
        },
      ) => {
        runtime.setJsonMode(options.json === true);
        requireWpId(reference);
        const profile = await runtime.resolve({
          profile: options.profile,
          project: parseProjectOverride(options.project),
        });
        const record = flattenHalRecord(
          await apiGet(
            profile.instanceUrl,
            profile.apiKey,
            `/api/v3/work_packages/${reference}`,
          ),
        );
        renderRecord(runtime, options, record);
      },
    );
}

/** wp schema */
export function registerWpSchemaCommand(wp: Command, runtime: WpRuntime): void {
  wp.command("schema")
    .description("Show the available fields of a work package's project and type")
    .argument("<id>")
    .option(recordOptions.json, "emit a flat JSON array")
    .option(recordOptions.fields, "comma-separated columns to show")
    .option(recordOptions.profile, "use this profile for this command only")
    .option(recordOptions.project, "override the profile default project")
    .action(async (reference: string, options: {
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      requireWpId(reference);
      const profile = await openProfile(runtime, options);
      const workPackage = flattenHalRecord(await apiGet(
        profile.instanceUrl,
        profile.apiKey,
        `/api/v3/work_packages/${reference}`,
      ));
      const projectId = linkIdOf(workPackage.project);
      const typeId = linkIdOf(workPackage.type);
      if (projectId === null || typeId === null) {
        throw new OpCliError(
          "API_ERROR",
          "the work package carried no project or type to resolve its schema.",
          "check the work package with wp get.",
        );
      }
      const schema = await apiGet(
        profile.instanceUrl,
        profile.apiKey,
        `/api/v3/work_packages/schemas/${String(projectId)}-${String(typeId)}`,
      );
      emitRows(
        { write: runtime.write, writeErr: runtime.writeErr },
        SCHEMA_COLUMNS,
        schemaRows(schema),
        options,
      );
    });
}

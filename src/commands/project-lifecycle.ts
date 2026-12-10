import { flattenHalRecord } from "../core/hal.js";
import { apiPostRaw } from "../core/http.js";
import { parseProjectOverride } from "../context/profile.js";
import { PROJECTS_COLLECTION, resolveProjectRef } from "../context/projectref.js";
// project.ts imports this module, so only types are read from it.
import type { ProjectRegistrar } from "./project.js";

type Options = {
  readonly identifier?: string;
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

/**
 * #103 Project lifecycle: `project copy` (moved here unchanged from
 * project.ts by the W4 preparation slice), and `project archive` /
 * `project unarchive` once #103 adds them.
 */
export const registerProjectLifecycle: ProjectRegistrar = (project, runtime, helpers) => {
  // ---------------------------------------------------------------------------
  // project copy

  project
    .command("copy")
    .description(
      "Create a new project carrying the source's description, visibility, and parent",
    )
    .argument("<reference>", "source project, by id, identifier, or name")
    .argument("<name>", "display name of the copy")
    .option("--identifier <value>", "machine-readable identifier of the copy")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, name: string, options: Options) => {
      const identifier = helpers.requireIdentifier(options, "copy");
      const { getPage } = await helpers.connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const source = (await getPage(
        `${PROJECTS_COLLECTION}/${String(hit.id)}`,
      )) as Record<string, unknown>;
      const payload: Record<string, unknown> = { name, identifier };
      for (const attribute of ["description", "public", "active"] as const) {
        if (source[attribute] !== undefined) {
          payload[attribute] = source[attribute];
        }
      }
      const sourceLinks = source._links as
        | Record<string, { href?: string }>
        | undefined;
      const parentHref = sourceLinks?.parent?.href;
      if (parentHref !== undefined) {
        payload._links = { parent: { href: parentHref } };
      }
      const body = await helpers.projectWrite(
        () => apiPostRaw(profile.instanceUrl, profile.apiKey, PROJECTS_COLLECTION, payload),
        "copy",
      );
      helpers.renderRecord(runtime, options, flattenHalRecord(body));
    });
};

/** wp delete. */

import { type Command } from "commander";
import {
  confirmationOptions,
  requireConfirmation,
  type ConfirmationFlags,
} from "../../core/confirm.js";
import { plural } from "../../core/plural.js";
import { apiDelete, apiGet } from "../../core/http.js";
import { parseProjectOverride, type ActiveProfile } from "../../context/profile.js";
import { requireWpId, type WpRuntime } from "../runtime.js";
import type { WorkPackagePage } from "./sources.js";
import { workPackagesPath } from "./list.js";

/** wp delete */
export function registerWpDeleteCommand(wp: Command, runtime: WpRuntime): void {
  // ---------------------------------------------------------------------------
  // wp delete

  /**
   * How many work packages the server would cascade-delete beside this
   * one: every descendant, children and deeper, matched by the ancestor
   * filter. Undefined when the instance will not say; a read that fails
   * must not block a confirmed deletion, and the DELETE below stays the
   * authority on what actually happened.
   */
  const countDescendants = async (
    profile: ActiveProfile,
    id: string,
  ): Promise<number | undefined> => {
    try {
      const page = (await apiGet(
        profile.instanceUrl,
        profile.apiKey,
        `${workPackagesPath([{ name: "ancestor", operator: "=", values: [id] }])}&pageSize=1`,
      )) as WorkPackagePage;
      return typeof page.total === "number" ? page.total : undefined;
    } catch {
      return undefined;
    }
  };

  confirmationOptions(wp.command("delete")
    .description("Delete one work package after explicit confirmation")
    .argument("<id>"), "yes")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ConfirmationFlags & {
      profile?: string;
      project?: string;
    }) => {
      requireWpId(reference);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      // Without --yes the only traffic is the descendant read: the
      // refusal previews what the cascade would destroy, but no write
      // ever leaves without the flag, terminal or not.
      const descendants = await countDescendants(profile, reference);
      requireConfirmation(options, {
        command: "wp delete",
        tier: "yes",
        target: `work package ${reference}`,
        ...(descendants !== undefined && descendants > 0
          ? {
            preview: `Work package ${reference} has `
              + `${plural(descendants, "descendant", "descendants")};`
              + " they are deleted with it.",
          }
          : {}),
      });
      await apiDelete(
        profile.instanceUrl,
        profile.apiKey,
        `/api/v3/work_packages/${reference}`,
      );
      runtime.write(
        `Deleted work package ${reference}`
          + (descendants !== undefined && descendants > 0
            ? ` and its ${plural(descendants, "descendant", "descendants")}`
            : "")
          + ".\n",
      );
    });
}

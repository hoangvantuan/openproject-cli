import { Command } from "commander";

import type { GroupRegistrar } from "./wp.js";

/**
 * #105 `op-cli view list|get|create`. The group is built here and added
 * to the program only once it has a command, so the empty seam adds
 * nothing to `--help`. The registrar receives `(program, runtime,
 * helpers)`; take `runtime` and `helpers` once a command needs them.
 */
export const registerViewGroup: GroupRegistrar = (program) => {
  const view = new Command("view")
    .description("Inspect and publish views: saved queries shown as a table, team planner, or calendar");
  // #105 adds its commands to `view` here.
  if (view.commands.length > 0) {
    program.addCommand(view.copyInheritedSettings(program));
  }
};

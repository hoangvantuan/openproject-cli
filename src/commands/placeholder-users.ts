import { Command } from "commander";

import type { GroupRegistrar } from "./wp.js";

/**
 * #111 `op-cli placeholder-user list|get|create|update|delete` (Enterprise
 * only). The group is built here and added to the program only once it
 * has a command, so the empty seam adds nothing to `--help`. The
 * registrar receives `(program, runtime, helpers)`; take `runtime` and
 * `helpers` once a command needs them.
 */
export const registerPlaceholderUserGroup: GroupRegistrar = (program) => {
  const placeholderUser = new Command("placeholder-user")
    .description("Manage placeholder users: named stand-ins for people not yet known (Enterprise only)");
  // #111 adds its commands to `placeholder-user` here.
  if (placeholderUser.commands.length > 0) {
    program.addCommand(placeholderUser.copyInheritedSettings(program));
  }
};

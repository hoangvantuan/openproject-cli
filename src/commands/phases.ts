import { Command } from "commander";

import type { GroupRegistrar } from "./wp.js";

/**
 * #103 `op-cli phase get` and `op-cli phase-definition list|get`. Each
 * group is built here and added to the program only once it has a
 * command, so the empty seam adds nothing to `--help`. The registrar
 * receives `(program, runtime, helpers)`; take `runtime` and `helpers`
 * once a command needs them.
 */
export const registerPhaseGroups: GroupRegistrar = (program) => {
  const phase = new Command("phase")
    .description("Inspect one project phase by id");
  // #103 adds `phase get` here.
  const definition = new Command("phase-definition")
    .description("Inspect the phase definitions project phases are made from");
  // #103 adds `phase-definition list|get` here.
  for (const group of [phase, definition]) {
    if (group.commands.length > 0) {
      program.addCommand(group.copyInheritedSettings(program));
    }
  }
};

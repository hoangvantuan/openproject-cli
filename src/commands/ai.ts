import { Command } from "commander";

import type { GroupRegistrar } from "./wp.js";

/**
 * #113 `op-cli ai actions|run|run-get|run-cancel`, the AI text assistant
 * (Enterprise only). The group is built here and added to the program
 * only once it has a command, so the empty seam adds nothing to
 * `--help`. The registrar receives `(program, runtime, helpers)`; take
 * `runtime` (`readStdin` for --stdin, `sleep` for polling) and `helpers`
 * once a command needs them.
 */
export const registerAiGroup: GroupRegistrar = (program) => {
  const ai = new Command("ai")
    .description("Run the instance's AI text actions on a text (Enterprise only)");
  // #113 adds its commands to `ai` here.
  if (ai.commands.length > 0) {
    program.addCommand(ai.copyInheritedSettings(program));
  }
};

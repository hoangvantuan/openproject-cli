import { Command } from "commander";

import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./runtime.js";
import { registerUserAccountCommands } from "./user-accounts.js";
import { registerUserRateCommands } from "./user-rates.js";
import { registerUserWorkingTimeCommands } from "./user-working-times.js";

/**
 * A module that adds verbs under `op-cli user`. Three W3 modules share the
 * group, so each adds its commands here without editing this file or
 * run.ts.
 */
export type UserRegistrar = (user: Command, runtime: GroupRuntime, helpers: WpHelpers) => void;

const USER_REGISTRARS: ReadonlyArray<UserRegistrar> = [
  registerUserAccountCommands, // #98 user list|get|create|update|lock|unlock|delete|preferences
  registerUserRateCommands, // #102 user rates|rate-*
  registerUserWorkingTimeCommands, // #102 user working-hours*|non-working*
];

/**
 * `op-cli user`: built here, filled by the registrars above, and added to
 * the program only once one of them declared a command, so an empty seam
 * adds nothing to `--help`.
 */
export const registerUserGroup: GroupRegistrar = (program, runtime, helpers) => {
  const user = new Command("user")
    .description("Inspect and manage users, their hourly rates and working times");
  for (const register of USER_REGISTRARS) {
    register(user, runtime, helpers);
  }
  if (user.commands.length > 0) {
    program.addCommand(user.copyInheritedSettings(program));
  }
};

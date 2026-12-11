/**
 * The `op-cli wp` group. registerWpCommands is the table of contents: each
 * verb's module registers in --help order, then the W1 modules add theirs
 * through the WpRegistrar seam (src/commands/runtime.ts).
 */

import { type Command } from "commander";
import { registerActivityCommands } from "../activities.js";
import { registerFileLinkCommands } from "../file-links.js";
import { registerWpReminderCommands } from "../reminders.js";
import { registerWpAvailableCommands } from "../wp-available.js";
import { registerWpPdfCommand } from "../wp-pdf.js";
import { registerWpRepositoryCommands } from "../wp-repository.js";
import { registerWpCustomActionCommands } from "../wp-custom-actions.js";
import { wpHelpers, type WpRuntime } from "../runtime.js";
import { registerWpListCommands } from "./list.js";
import { registerWpGetCommand, registerWpSchemaCommand } from "./read.js";
import { registerWpDiscussionCommands } from "./comments.js";
import { registerWpWatchCommands } from "./watch.js";
import { registerWpCreateCommand } from "./create.js";
import { registerWpUpdateCommand, registerWpMoveCommand } from "./update.js";
import { registerWpDeleteCommand } from "./delete.js";

export function registerWpCommands(wp: Command, runtime: WpRuntime): void {
  wp.description("Inspect and manage work packages");
  const helpers = wpHelpers(runtime);

  // Core verbs, in --help order.
  registerWpListCommands(wp, runtime);
  registerWpGetCommand(wp, runtime);
  registerWpCreateCommand(wp, runtime);
  registerWpUpdateCommand(wp, runtime);
  registerWpMoveCommand(wp, runtime);
  registerWpDeleteCommand(wp, runtime);
  registerWpDiscussionCommands(wp, runtime, helpers);
  registerWpWatchCommands(wp, runtime);
  registerWpSchemaCommand(wp, runtime);

  // W1 seams: one registrar per module, each owned by one issue. They
  // start empty; an issue fills its own module instead of editing here.
  for (const register of [
    registerWpAvailableCommands, // #82 wp available-assignees|available-watchers|available-projects|relation-candidates
    registerWpPdfCommand, // #82 wp pdf
    registerWpRepositoryCommands, // #82 wp revisions, wp repository-*
    registerActivityCommands, // #84 wp comment-attach|comment-attachments|comment-react|comment-reactions, wp reactions
    registerFileLinkCommands, // #86 wp file-links, wp file-link-*
    registerWpReminderCommands, // #87 wp reminders, wp remind
    registerWpCustomActionCommands, // #110 wp custom-actions, wp custom-action-run
  ]) {
    register(wp, runtime, helpers);
  }
}

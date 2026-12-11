/** wp watch and wp unwatch. */

import { type Command } from "commander";
import { OpCliError, unknownIfUnfinished, writeFailure } from "../../core/errors.js";
import { requireConfirmation } from "../../core/confirm.js";
import { apiGet, apiPostRaw, authenticate } from "../../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../../core/paginate.js";
import { requireWpId, openProfile, type WpRuntime } from "../runtime.js";
import { resolveUserValues } from "./sources.js";
import { deleteWatcher, WATCH_WRITE } from "./writes.js";
import { recordOptions } from "./read.js";
import { watcherRow } from "./comments.js";

/** wp watch, wp unwatch */
export function registerWpWatchCommands(wp: Command, runtime: WpRuntime): void {
  // Both directions are idempotent on this surface. Watching posts straight
  // away: the server answers 201 when it added the watcher and 200 when
  // the user already watched, and adding oneself needs less permission
  // than reading the watcher list. Unwatching reads the list first so a
  // watcher that is not there is a reported state (exit 0) rather than
  // whatever the API answers to a repeated remove.
  interface WatchOptions {
    user?: string;
    yes?: boolean;
    json?: boolean;
    profile?: string;
    project?: string;
  }
  const watchTarget = async (reference: string, options: WatchOptions) => {
    requireWpId(reference);
    const profile = await openProfile(runtime, options);
    const [userId] = await resolveUserValues(
      runtime,
      profile,
      "user",
      [options.user ?? "me"],
    );
    return {
      profile,
      userId: userId as string,
      path: `/api/v3/work_packages/${reference}/watchers`,
      myself: (options.user ?? "me").toLowerCase() === "me",
    };
  };
  /** `changed` is null when the outcome of the write was not observed. */
  const reportWatch = (
    reference: string,
    options: WatchOptions,
    userId: string,
    name: string | null,
    watching: boolean,
    changed: boolean | null,
  ): void => {
    if (options.json === true) {
      runtime.write(`${JSON.stringify({
        id: Number(reference),
        user: Number(userId),
        name,
        watching,
        changed,
      })}\n`);
      return;
    }
    const who = name === null ? `user ${userId}` : `${name} (${userId})`;
    const verdict = watching
      ? (changed === false ? "is already watching" : "now watches")
      : (changed === false ? "was not watching" : "no longer watches");
    runtime.write(`${who} ${verdict} work package ${reference}.\n`);
  };
  const watchOptions = (command: Command): Command => command
    .argument("<id>")
    .option("--user <name-or-id>", "user name, id, or me", "me")
    .option(recordOptions.json, "emit a flat JSON record")
    .option(recordOptions.profile, "use this profile for this command only")
    .option(recordOptions.project, "override the profile default project");

  watchOptions(wp.command("watch")
    .description("Add a watcher to one work package (default: me); no-op when already watching"))
    .action(async (reference: string, options: WatchOptions) => {
      const { profile, userId, path } = await watchTarget(reference, options);
      const response = await unknownIfUnfinished(
        () => apiPostRaw(
          profile.instanceUrl,
          profile.apiKey,
          path,
          { user: { href: `/api/v3/users/${userId}` } },
        ),
        WATCH_WRITE(reference),
      );
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, WATCH_WRITE(reference));
      }
      const watcher = watcherRow(response.body);
      reportWatch(
        reference,
        options,
        userId,
        typeof watcher.name === "string" ? watcher.name : null,
        true,
        response.status === 201,
      );
    });

  // ADR-0007: removing your own watch only undoes your own state and stays
  // ungated (ledger `exempt`); removing someone else's changes another
  // person's state and needs --yes. The flag is declared here, not through
  // confirmationOptions, because the gate is conditional and the ledger
  // tier of the operation stays `none`.
  watchOptions(wp.command("unwatch")
    .description("Remove a watcher from one work package (default: me); no-op when not watching"))
    .option("--yes", "confirm removing another user's watch; removing your own needs no flag")
    .action(async (reference: string, options: WatchOptions) => {
      const target = await watchTarget(reference, options);
      const { profile, userId, path } = target;
      // `--user` naming the caller by id or name is still the caller.
      const myself = target.myself
        || String((await authenticate(profile.instanceUrl, profile.apiKey)).id) === userId;
      const getPage = (lookup: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, lookup);
      let name: string | null = null;
      let present: boolean | null = false;
      try {
        for await (const element of halElements(getPage, withPageSize(path, DEFAULT_PAGE_SIZE))) {
          const watcher = watcherRow(element);
          if (String(watcher.id) === userId) {
            present = true;
            name = typeof watcher.name === "string" ? watcher.name : null;
          }
        }
      } catch (error) {
        // Reading the list needs a permission that removing oneself does
        // not: for oneself the read is only a courtesy, so go on and
        // report the outcome as unobserved.
        if (!(myself && error instanceof OpCliError && error.code === "PERMISSION_DENIED")) {
          throw error;
        }
        present = null;
      }
      if (present === false) {
        reportWatch(reference, options, userId, name, false, false);
        return;
      }
      if (!myself) {
        const who = name === null ? `user ${userId}` : `${name} (${userId})`;
        requireConfirmation(options, {
          command: "wp unwatch",
          tier: "yes",
          target: `${who} as a watcher of work package ${reference}`,
          preview: `${who} is another user; removing your own watch needs no --yes.`,
        });
      }
      await deleteWatcher(profile, reference, userId);
      reportWatch(reference, options, userId, name, false, present === null ? null : true);
    });
}

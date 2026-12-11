/** wp update and wp move. */

import { type Command } from "commander";
import { OpCliError } from "../../core/errors.js";
import { flattenHalRecord, isFlatLink } from "../../core/hal.js";
import { validateMentionSyntax } from "../../core/mentions.js";
import { apiGet } from "../../core/http.js";
import { parseProjectOverride } from "../../context/profile.js";
import { resolveProjectRef } from "../../context/projectref.js";
import type { WpRuntime } from "../runtime.js";
import {
  selectedFields,
  requireWpId,
  renderRecord,
  openProfile,
  collectValue,
  collectOptional,
} from "../runtime.js";
import type { LinkValue} from "./sources.js";
import { typeIdOf } from "./sources.js";
import type {
  CreateValueFlags} from "./value-flags.js";
import {
  VALUE_OPTIONS,
  refuseTwoPlacements,
  refuseEmptyValues,
} from "./value-flags.js";
import { resolveNamedValues } from "./attributes.js";
import {
  writeRejection,
  patchWp,
  lockVersionOf,
  conflictingFields,
  conflictError,
  retryWithFreshIds,
} from "./writes.js";

// ---------------------------------------------------------------------------
// wp update

interface UpdateOptions extends CreateValueFlags {
  readonly subject?: string;
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
}

/** wp update */
export function registerWpUpdateCommand(wp: Command, runtime: WpRuntime): void {
  wp.command("update")
    .description("Update one work package with every value given by name")
    .argument("<id>")
    .option("--subject <text>", "new subject")
    .option("--type <name-or-id>", "work package type, by name or id")
    .option("--status <name-or-id>", "status, by name or id")
    .option("--priority <name-or-id>", "priority, by name or id")
    .option("--assignee <name-or-id>", 'assignee, by name, id, or me; "" clears')
    .option(
      "--accountable <name-or-id>",
      'Accountable (API field responsible), by name, id, or me; "" clears',
    )
    .option(
      "--version <name-or-id>",
      'version of the project, by name or id; repeat when the schema allows several; "" clears',
      collectOptional,
    )
    .option(
      "--observed-in <name-or-id>",
      'observed-in version, by name or id; repeat when the schema allows several; "" clears',
      collectOptional,
    )
    .option("--category <name-or-id>", 'category of the project, by name or id; "" clears')
    .option(
      "--sprint <name-or-id>",
      'sprint of the project, by name or id; "" clears; not with --bucket',
    )
    .option(
      "--bucket <name-or-id>",
      'backlog bucket of the project, by name or id; "" clears; not with --sprint',
    )
    .option("--parent <id-or-subject>", 're-parent under this work package, by id or exact subject; "" clears')
    .option(
      "--description <text>",
      "new markdown description of the work package; use @{<name|id|me>} for mentions (bare @word stays plain text)",
    )
    .option("--start <date>", 'start date, YYYY-MM-DD; "" clears')
    .option("--due <date>", 'due date, YYYY-MM-DD; "" clears')
    .option("--estimate <duration>", 'estimated time such as 4h, 1h30m, or PT4H; "" clears')
    .option("--remaining <duration>", 'remaining work such as 2h, 1h30m, or PT2H; "" clears')
    .option("--done <percent>", 'percent complete, 0-100; "" clears')
    .option("--story-points <n>", 'story points, a whole number; "" clears')
    .option(
      "--field <pair>",
      'set a custom field by human name as "Name=Value"; repeat the flag '
        + 'for several values; "Name=" clears the field',
      collectValue,
      [],
    )
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: UpdateOptions) => {
      runtime.setJsonMode(options.json === true);
      requireWpId(reference);
      // A flag counts when it carries a value; --field defaults to [].
      const touchesSomething = options.subject !== undefined
        || (Object.keys(VALUE_OPTIONS) as Array<keyof CreateValueFlags>).some((option) =>
          option === "field"
            ? (options.field?.length ?? 0) > 0
            : options[option] !== undefined);
      if (!touchesSomething) {
        throw new OpCliError(
          "USAGE_ERROR",
          "wp update needs at least one value to change.",
          "pass --subject, an attribute flag like --status or --due, or --field Name=Value.",
        );
      }
      refuseTwoPlacements(options);
      refuseEmptyValues(options, "update");
      if (options.description !== undefined) {
        validateMentionSyntax(options.description);
      }
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const path = `/api/v3/work_packages/${reference}`;
      // The optimistic-locking read: everything below compares against
      // this snapshot.
      const before = await apiGet(profile.instanceUrl, profile.apiKey, path);
      // The read already names every column, so a bad --fields name is
      // refused while the work package is still untouched.
      selectedFields(options.fields, flattenHalRecord(before));
      const beforeLinks = (before as { _links?: Record<string, LinkValue> })._links;
      const ownProject = typeIdOf(beforeLinks?.project);
      // Names are looked up in --project, else the profile's default; with
      // neither, the work package's own project is the one that can matter.
      const scope = profile.project === undefined && ownProject !== undefined
        ? { ...profile, project: ownProject }
        : profile;
      const { payload, refs } = await resolveNamedValues(
        runtime,
        scope,
        options,
        undefined,
        {
          typeId: typeIdOf(beforeLinks?.type),
          projectId: ownProject,
        },
      );
      if (options.subject !== undefined) {
        payload.subject = options.subject;
      }
      payload.lockVersion = lockVersionOf(before);

      let response = await patchWp(profile, reference, payload);
      if (response.status >= 400) {
        if (response.status === 409) {
          // The second retry rule: re-read and compare against the
          // original read. Fields nobody touched mean the conflict was
          // a race; one retry with the fresh lockVersion is safe.
          // A field somebody touched means a blind retry would discard
          // their work, so stop and name it.
          const after = await apiGet(profile.instanceUrl, profile.apiKey, path);
          const conflicts = conflictingFields(before, after, payload);
          if (conflicts.length > 0) {
            throw conflictError(conflicts);
          }
          payload.lockVersion = lockVersionOf(after);
          response = await patchWp(profile, reference, payload);
        } else {
          response = await retryWithFreshIds(
            runtime,
            scope,
            response,
            payload,
            refs,
            () => patchWp(profile, reference, payload),
          );
        }
      }
      if (response.status >= 400) {
        throw writeRejection(response.status, response.body, "update");
      }
      const updated = flattenHalRecord(response.body);
      renderRecord(runtime, options, updated);
    });
}

/** wp move */
export function registerWpMoveCommand(wp: Command, runtime: WpRuntime): void {
  // -------------------------------------------------------------------------
  // wp move

  wp.command("move")
    .description("Move one work package to another project")
    .argument("<id>")
    .argument("<project>", "target project, by id, identifier, or name")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (
      reference: string,
      projectRef: string,
      options: { json?: boolean; fields?: string; profile?: string; project?: string },
    ) => {
      runtime.setJsonMode(options.json === true);
      requireWpId(reference);
      const profile = await openProfile(runtime, options);
      const target = await resolveProjectRef(
        (query) => apiGet(profile.instanceUrl, profile.apiKey, query),
        projectRef,
      );
      const path = `/api/v3/work_packages/${reference}`;
      // The optimistic-locking read: the payload below carries its
      // lockVersion, and the refusal path names the project it came from.
      const before = await apiGet(profile.instanceUrl, profile.apiKey, path);
      const flatBefore = flattenHalRecord(before);
      // A bad --fields name is refused while the work package is still
      // untouched.
      selectedFields(options.fields, flatBefore);
      const currentProjectId = isFlatLink(flatBefore.project)
        ? flatBefore.project.id
        : null;
      if (currentProjectId === target.id) {
        throw new OpCliError(
          "USAGE_ERROR",
          `work package ${reference} is already in project ${target.name} (${String(target.id)}).`,
          "pass a different project to move it to.",
        );
      }
      const payload: Record<string, unknown> = {
        lockVersion: lockVersionOf(before),
        _links: { project: { href: `/api/v3/projects/${String(target.id)}` } },
      };
      let response = await patchWp(profile, reference, payload);
      if (response.status === 409) {
        // Same race rule as wp update, but project-centric: the generic
        // checker skips `project` on purpose, so the comparison here is
        // explicit. A concurrent edit elsewhere is absorbed by one retry
        // with the fresh lockVersion; a concurrent move is never
        // overwritten, and a move that already landed exactly where this
        // one aimed is reported as done.
        const after = await apiGet(profile.instanceUrl, profile.apiKey, path);
        const flatAfter = flattenHalRecord(after);
        const afterProjectId = isFlatLink(flatAfter.project)
          ? flatAfter.project.id
          : null;
        if (afterProjectId === target.id) {
          renderRecord(runtime, options, flatAfter);
          return;
        }
        if (afterProjectId !== currentProjectId) {
          throw new OpCliError(
            "CONFLICT",
            `the work package was moved while this move ran: it is now in project ${String(afterProjectId)}.`,
            "read the current project, decide again, and repeat the move.",
            { moved_to: afterProjectId },
          );
        }
        payload.lockVersion = lockVersionOf(after);
        response = await patchWp(profile, reference, payload);
      }
      if (response.status >= 400) {
        // A move the instance refuses is usually a type the target
        // project does not offer; writeRejection quotes the instance's
        // own explanation.
        throw writeRejection(response.status, response.body, "move");
      }
      const moved = flattenHalRecord(response.body);
      renderRecord(runtime, options, moved);
    });
}

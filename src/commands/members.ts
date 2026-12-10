import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand, requireKnownFields, type CollectionRuntime } from "../core/define.js";
import { flattenHalRecord, halRefId } from "../core/hal.js";
import { apiPatchRaw } from "../core/http.js";
import { isIdForm } from "../context/resolve.js";
import { resolvePrincipalId, resolveRoleIds, resolveRoleRef, ROLES_COLLECTION } from "../context/principals.js";
import { parseProjectOverride } from "../context/profile.js";
import { resolveProjectRef } from "../context/projectref.js";
import {
  LIST_COLUMNS,
  MEMBERSHIPS_COLLECTION,
  type MemberHelpers,
  type ProjectRuntime,
} from "./project.js";

/**
 * A module that adds verbs under `op-cli project member` (and its
 * `workspace member` alias) after `add` and `remove`.
 */
export type MemberRegistrar = (member: Command, runtime: ProjectRuntime, helpers: MemberHelpers) => void;

// project.ts imports this module, so nothing from it is read at load time.
const AVAILABLE_PROJECTS_PATH = "/api/v3/memberships/available_projects";

type Options = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

type UpdateOptions = Options & ConfirmationFlags & { readonly notify?: boolean };

/** The fields of a flat membership record (live get_membership), checked before `update` reads. */
const MEMBERSHIP_FIELDS: ReadonlyArray<string> = [
  "id", "createdAt", "updatedAt", "project", "principal", "roles",
];

/** The roles a membership record links to, in its order. */
function linkedRoles(membership: unknown): Array<{ id: number; name: string }> {
  const links = (membership as { _links?: { roles?: unknown } })._links?.roles;
  const roles: Array<{ id: number; name: string }> = [];
  for (const link of Array.isArray(links) ? links : []) {
    const body = link as { href?: unknown; title?: unknown };
    const id = halRefId(typeof body.href === "string" ? body.href : null);
    if (id !== null) {
      roles.push({ id, name: typeof body.title === "string" ? body.title : String(id) });
    }
  }
  return roles;
}

function sameIds(left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

/**
 * #100 Memberships: `project member get|update|available-projects`.
 */
export const registerMemberCommands: MemberRegistrar = (member, runtime, helpers) => {
  member
    .command("get")
    .description("Show one principal's membership in a project, with its roles")
    .argument("<reference>", "project, by id, identifier, or name")
    .argument("<principal>", "user or group, by name, id, or me")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, principal: string, options: Options) => {
      const { getPage } = await helpers.connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(getPage, principal);
      const membershipId = await helpers.findMembershipId(getPage, hit, principalId, principal);
      const body = await getPage(`${MEMBERSHIPS_COLLECTION}/${String(membershipId)}`);
      helpers.renderRecord(runtime, options, flattenHalRecord(body));
    });

  confirmationOptions(member
    .command("update")
    .description("Replace the roles of one principal's membership after explicit confirmation")
    .argument("<reference>", "project, by id, identifier, or name")
    .argument("<principal>", "user or group, by name, id, or me")
    .argument("<role...>", "the complete new role set, by name or id"), "yes")
    .option("--notify", "let OpenProject email the member about the change (default: no email)")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, principal: string, roles: Array<string>, options: UpdateOptions) => {
      runtime.setJsonMode(options.json === true);
      requireKnownFields(options.fields, MEMBERSHIP_FIELDS);
      const { getPage } = await helpers.connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(getPage, principal);
      const resolved = await resolveRoleIds(getPage, roles);
      const membershipId = await helpers.findMembershipId(getPage, hit, principalId, principal);
      const membershipPath = `${MEMBERSHIPS_COLLECTION}/${String(membershipId)}`;
      const current = await getPage(membershipPath);
      const before = linkedRoles(current);

      // The new set, deduplicated in the order given, each with a name
      // for the preview: a current role's title, a typed name, or the
      // role read by id (which also refuses an unknown id before the gate).
      const after: Array<{ id: number; name: string }> = [];
      for (const [index, id] of resolved.entries()) {
        if (after.some((role) => role.id === id)) {
          continue;
        }
        const raw = roles[index] ?? String(id);
        const known = before.find((role) => role.id === id);
        const name = known?.name
          ?? (isIdForm(raw) ? (await resolveRoleRef(getPage, raw)).name : raw);
        after.push({ id, name });
      }
      const names = (set: ReadonlyArray<{ name: string }>): string =>
        set.map((role) => role.name).join(", ");
      const target = `the roles of membership ${String(membershipId)} of ${JSON.stringify(principal)} `
        + `in project ${hit.name} (${String(hit.id)})`;

      if (sameIds(before.map((role) => role.id), after.map((role) => role.id))) {
        runtime.writeErr(
          `membership ${String(membershipId)} of ${JSON.stringify(principal)} in project `
            + `${hit.name} (${String(hit.id)}) already has the roles ${names(before)}; nothing changed.\n`,
        );
        helpers.renderRecord(runtime, options, flattenHalRecord(current));
        return;
      }

      // The reads above resolve the membership and both role sets;
      // nothing is written without --yes, terminal or not.
      requireConfirmation(options, {
        command: "project member update",
        tier: "yes",
        action: "change",
        target,
        preview: `Roles: ${names(before)} → ${names(after)}.`,
      });
      const payload = {
        _links: {
          roles: after.map((role) => ({ href: `${ROLES_COLLECTION}/${String(role.id)}` })),
        },
        // OpenProject reads `sendNotifications` (its membership meta
        // representer); the spec schema's `sendNotification` is a typo.
        _meta: { sendNotifications: options.notify === true },
      };
      const body = await helpers.projectWrite(
        () => apiPatchRaw(profile.instanceUrl, profile.apiKey, membershipPath, payload),
        "member update",
        `run op-cli project member get ${hit.identifier} ${String(principalId)} `
          + "to see the stored roles before repeating the command.",
      );
      helpers.renderRecord(
        runtime,
        options,
        flattenHalRecord(body),
        `membership ${String(membershipId)} was updated`,
      );
    });

  // The listing's nextByOffset points at /api/v3/projects (live
  // 2026-12-10), so --all keeps paging available_projects (reroot).
  const collectionRuntime: CollectionRuntime = {
    connect: async (options) => (await helpers.connect(runtime, {
      ...(typeof options.profile === "string" ? { profile: options.profile } : {}),
      ...(typeof options.project === "string" ? { project: options.project } : {}),
      json: options.json === true,
    })).getPage,
    write: runtime.write,
    writeErr: runtime.writeErr,
    setJsonMode: runtime.setJsonMode,
  };
  member.addCommand(defineCollectionCommand({
    name: "available-projects",
    description: "List the projects in which you may create memberships",
    argument: null,
    path: () => AVAILABLE_PROJECTS_PATH,
    reroot: true,
    row: (element) => flattenHalRecord(element),
    columns: LIST_COLUMNS,
  }, collectionRuntime));
};

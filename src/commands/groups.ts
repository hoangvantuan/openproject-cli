import {
  defineCollectionCommand,
  PROJECT_UNUSED_HELP,
  requireKnownFields,
  withRecordOptions,
  type CollectionColumn,
} from "../core/define.js";
import {
  OpCliError,
  rewordNotFound,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { filtersQuery } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiDeleteRaw, apiGet, apiPatchRaw, apiPostRaw, type RawWriteResponse } from "../core/http.js";
import { withPageSize } from "../core/paginate.js";
import { plural } from "../core/plural.js";
import {
  GROUPS_COLLECTION,
  USERS_COLLECTION,
  resolveGroupRef,
  resolveUserRefs,
  type GetPage,
  type PrincipalHit,
} from "../context/principals.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import { collectValue, type GroupRegistrar } from "./wp.js";

const GROUP_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "MEMBERS", field: "memberCount" },
];

const GROUP_ARGUMENT_HELP = "group id or exact name";

/** The fields of a flat group record (live get_group), checked before `group update` reads. */
const GROUP_FIELDS: ReadonlyArray<string> = [
  "id", "name", "createdAt", "updatedAt", "organizationalUnit", "memberships", "members",
];

/** The flat group record plus its member count, the MEMBERS column. */
function groupRow(element: unknown): Record<string, unknown> {
  const flat = flattenHalRecord(element);
  return {
    ...flat,
    memberCount: Array.isArray(flat.members) ? flat.members.length : null,
  };
}

/** One group as read from /api/v3/groups/{id}: the raw HAL body and its id and name. */
interface GroupRead {
  readonly id: number;
  readonly name: string;
  readonly body: Record<string, unknown>;
}

/**
 * One group by id or exact name. An id is read directly; a name costs the
 * principals walk first (resolveGroupRef), then the read.
 */
async function readGroup(getPage: GetPage, raw: string): Promise<GroupRead> {
  const id = isIdForm(raw) ? Number(raw) : (await resolveGroupRef(getPage, raw)).id;
  const body = await rewordNotFound(
    () => getPage(`${GROUPS_COLLECTION}/${String(id)}`),
    () => new OpCliError(
      "NOT_FOUND",
      `group ${raw} was not found.`,
      "check the id, or pass the group's exact name; op-cli group list shows them.",
    ),
  ) as Record<string, unknown>;
  if (typeof body.id !== "number" || typeof body.name !== "string") {
    throw new OpCliError("API_ERROR", `group ${raw} came back without an id or name.`);
  }
  return { id: body.id, name: body.name, body };
}

/** The members of a flat record as `{ id, name }` pairs. */
function membersOf(record: Record<string, unknown>): Array<{ id: number | null; name: string | null }> {
  return Array.isArray(record.members)
    ? (record.members as Array<{ id: number | null; name: string | null }>)
    : [];
}

/** The human view of a group: members as "Name (id), …" instead of JSON. */
function humanGroup(record: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(record.members)) {
    return record;
  }
  return {
    ...record,
    members: membersOf(record)
      .map((member) => `${member.name ?? "?"} (${String(member.id)})`)
      .join(", "),
  };
}

type Options = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

/**
 * #99 Groups: `op-cli group list|get|create|update|delete`. Groups are
 * instance-wide; every write needs admin.
 */
export const registerGroupsGroup: GroupRegistrar = (program, runtime, helpers) => {
  const group = program
    .command("group")
    .description("Inspect and manage the groups of users the instance grants roles to");

  const open = async (options: Options): Promise<{ profile: ActiveProfile; getPage: GetPage }> => {
    const profile = await helpers.openProfile(runtime, options);
    return { profile, getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path) };
  };

  const render = (options: Options, record: Record<string, unknown>, done?: string): void => {
    helpers.renderRecord(runtime, options, options.json === true ? record : humanGroup(record), done);
  };

  group.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the groups of the instance with their member counts (view or manage members permission)",
    argument: null,
    path: () => GROUPS_COLLECTION,
    row: groupRow,
    columns: GROUP_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    group
      .command("get")
      .description("Show one group and its members")
      .argument("<group>", GROUP_ARGUMENT_HELP),
    "emit a flat JSON record",
  ).action(async (reference: string, options: Options) => {
    const { getPage } = await open(options);
    const read = await readGroup(getPage, reference);
    render(options, flattenHalRecord(read.body));
  });

  withRecordOptions(
    group
      .command("create")
      .description("Create one group, optionally with its first members (admin; instance-wide)")
      .argument("<name>", "name of the new group")
      .option("--member <user>", `a member to add; repeatable. ${USER_REF_HELP}`, collectValue, []),
    "emit a flat JSON record",
  ).action(async (name: string, options: Options & { member: Array<string> }) => {
    const trimmed = readGroupName(name, "<name>");
    const { profile, getPage } = await open(options);
    const members = await resolveMembers(getPage, options.member);
    const body = await groupWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, GROUPS_COLLECTION, {
        name: trimmed,
        ...(members.length === 0 ? {} : { _links: { members: memberLinks(members) } }),
      }),
      {
        action: "create",
        unknown: UNKNOWN,
        check: "run op-cli group list before repeating the command, so the group is not created twice.",
      },
    );
    const created = flattenHalRecord(body);
    render(options, created, `group ${String(created.id)} was created`);
  });

  confirmationOptions(
    withRecordOptions(
      group
        .command("update")
        .description(
          "Rename one group or change its members, after confirmation (admin; instance-wide). "
            + "The API replaces the whole member list, so the command reads the current members "
            + "and sends them with your changes; groups carry no lock version, so a member change "
            + "someone else saves between that read and the write is lost.",
        )
        .argument("<group>", GROUP_ARGUMENT_HELP)
        .option("--name <name>", "new name")
        .option("--add-member <user>", `a user to add; repeatable. ${USER_REF_HELP}`, collectValue, [])
        .option("--remove-member <user>", "a user to remove; repeatable", collectValue, []),
      "emit a flat JSON record",
    ),
    "yes",
  ).action(async (reference: string, options: UpdateOptions) => {
    const name = options.name === undefined ? undefined : readGroupName(options.name, "--name");
    if (name === undefined && options.addMember.length === 0 && options.removeMember.length === 0) {
      throw new OpCliError(
        "USAGE_ERROR",
        "group update needs at least one change.",
        "pass --name, --add-member, or --remove-member.",
      );
    }
    refuseAddAndRemove(options.addMember, options.removeMember);
    requireKnownFields(options.fields, GROUP_FIELDS);
    const { profile, getPage } = await open(options);
    const read = await readGroup(getPage, reference);
    const current = membersOf(flattenHalRecord(read.body));
    const currentIds = new Set(current.map((member) => member.id));
    // One walk resolves both lists.
    const resolved = await resolveUserRefs(getPage, [...options.addMember, ...options.removeMember]);
    const adding = distinctHits(resolved.slice(0, options.addMember.length));
    const removing = distinctHits(resolved.slice(options.addMember.length));
    // Two spellings of one user ("bob", "24") are caught once resolved.
    refuseAddAndRemove(
      adding.map((hit) => String(hit.id)),
      removing.map((hit) => String(hit.id)),
    );
    const adds = adding.filter((hit) => !currentIds.has(hit.id));
    const removeIds = new Set(removing.map((hit) => hit.id));
    const removed = current.filter((member) => member.id !== null && removeIds.has(member.id));
    const rename = name !== undefined && name !== read.name ? name : undefined;
    const target = `group ${read.name} (${String(read.id)})`;
    if (rename === undefined && adds.length === 0 && removed.length === 0) {
      if (options.json === true) {
        render(options, flattenHalRecord(read.body));
      } else {
        runtime.write(`${target} already matches; nothing to change, nothing was written.\n`);
      }
      return;
    }
    const changes = [
      ...(rename === undefined ? [] : [`rename it to "${rename}"`]),
      ...adds.map((hit) => `add ${hit.name} (${String(hit.id)})`),
      ...removed.map((member) => `remove ${member.name ?? "?"} (${String(member.id)})`),
    ];
    let preview = `It would ${changes.join(", ")}.`;
    if (removed.length > 0) {
      const projects = await membershipCount(getPage, read.id);
      if (projects !== undefined) {
        preview += ` Removed members lose the roles the group grants them in ${plural(projects, "project", "projects")}.`;
      }
    }
    requireConfirmation(options, { command: "group update", tier: "yes", target, preview, action: "change" });
    const payload: Record<string, unknown> = rename === undefined ? {} : { name: rename };
    if (adds.length > 0 || removed.length > 0) {
      const kept = current.filter((member) => member.id !== null && !removeIds.has(member.id)) as Array<{ id: number }>;
      payload._links = { members: memberLinks([...kept, ...adds]) };
    }
    const body = await groupWrite(
      () => apiPatchRaw(profile.instanceUrl, profile.apiKey, `${GROUPS_COLLECTION}/${String(read.id)}`, payload),
      {
        action: "update",
        unknown: UNKNOWN,
        check: `run op-cli group get ${String(read.id)} to see the stored name and members before repeating the command.`,
      },
    );
    render(options, flattenHalRecord(body), `group ${String(read.id)} was updated`);
  });

  confirmationOptions(
    group
      .command("delete")
      .description(
        "Delete one group, after typing its id or name back (admin; instance-wide). "
          + "Its members lose the roles granted through it; OpenProject deletes in the background.",
      )
      .argument("<group>", GROUP_ARGUMENT_HELP),
    "confirm",
  )
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", PROJECT_UNUSED_HELP)
    .action(async (reference: string, options: Options & ConfirmationFlags) => {
      const { profile, getPage } = await open(options);
      // Without --confirm the only traffic is the group read and the count
      // of its project memberships; nothing is written.
      const read = await readGroup(getPage, reference);
      const members = membersOf(flattenHalRecord(read.body)).length;
      const projects = await membershipCount(getPage, read.id);
      const target = `group ${read.name} (${String(read.id)})`;
      requireConfirmation(options, {
        command: "group delete",
        tier: "confirm",
        target,
        accepts: [String(read.id), read.name],
        preview: `Group ${read.name} has ${plural(members, "member", "members")}`
          + (projects === undefined
            ? "."
            : ` and holds roles in ${plural(projects, "project", "projects")}; `
              + "its members lose the roles granted through it."),
      });
      await groupWrite(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${GROUPS_COLLECTION}/${String(read.id)}`),
        {
          action: "delete",
          unknown: UNKNOWN,
          check: `run op-cli group get ${String(read.id)} to see whether the group still exists.`,
        },
      );
      // 202: the API accepts the delete and removes the group later; no poll.
      runtime.write(`Deletion of ${target} was accepted; OpenProject removes it in the background.\n`);
    });
};

type UpdateOptions = Options & ConfirmationFlags & {
  readonly name?: string;
  readonly addMember: Array<string>;
  readonly removeMember: Array<string>;
};

/** One user cannot be both added and removed in the same command. */
function refuseAddAndRemove(adds: ReadonlyArray<string>, removes: ReadonlyArray<string>): void {
  const both = adds.find((raw) => removes.includes(raw));
  if (both !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `user ${both} is both added and removed.`,
      "name each user in either --add-member or --remove-member, not both.",
    );
  }
}

/**
 * How many project memberships the group holds (one per project);
 * undefined when the instance will not say.
 */
async function membershipCount(getPage: GetPage, id: number): Promise<number | undefined> {
  const filters = filtersQuery([{ name: "principal", operator: "=", values: [String(id)] }]);
  try {
    const page = await getPage(withPageSize(`/api/v3/memberships?filters=${filters}`, 1)) as { total?: unknown };
    return typeof page.total === "number" ? page.total : undefined;
  } catch (error) {
    if (error instanceof OpCliError) {
      return undefined;
    }
    throw error;
  }
}

const UNKNOWN = "whether it was applied is unknown";

const USER_REF_HELP = "A user is me, an id, an exact login, or an exact name.";

/** A group name: trimmed, and never empty. */
function readGroupName(raw: string, flag: string): string {
  if (raw.trim() === "") {
    throw new OpCliError("USAGE_ERROR", "the group name is empty.", `give the group a non-empty ${flag}.`);
  }
  return raw.trim();
}

/**
 * Users by reference, resolved before any write with one principals walk
 * for every name; a user named twice counts once.
 */
async function resolveMembers(getPage: GetPage, raws: ReadonlyArray<string>): Promise<Array<PrincipalHit>> {
  return distinctHits(await resolveUserRefs(getPage, raws));
}

/** The hits in order, each user once. */
function distinctHits(resolved: ReadonlyArray<PrincipalHit>): Array<PrincipalHit> {
  const hits: Array<PrincipalHit> = [];
  for (const hit of resolved) {
    if (!hits.some((known) => known.id === hit.id)) {
      hits.push(hit);
    }
  }
  return hits;
}

function memberLinks(ids: ReadonlyArray<{ readonly id: number }>): Array<{ href: string }> {
  return ids.map((member) => ({ href: `${USERS_COLLECTION}/${String(member.id)}` }));
}

/** A write that never retries: a 5xx or an unfinished request is an unknown outcome. */
async function groupWrite(
  attempt: () => Promise<RawWriteResponse>,
  wording: WriteWording,
): Promise<unknown> {
  const response = await unknownIfUnfinished(attempt, wording);
  if (response.status < 400) {
    return response.body;
  }
  throw writeFailure(response.status, response.body, wording);
}

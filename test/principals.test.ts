import { describe, expect, test } from "vitest";

import { OpCliError } from "../src/core/errors.js";
import {
  resolveGroupRef,
  resolvePlaceholderRef,
  resolveRoleRef,
  resolveUserRef,
  type GetPage,
} from "../src/context/principals.js";

// The resolvers are the W3 seam for user, group and role arguments; no
// command uses resolveUserRef/resolveGroupRef/resolveRoleRef yet, so they
// are tested directly over a fake page getter. Element shapes follow the
// live /api/v3/principals and /api/v3/roles lists (2026-12-10: users carry
// login, groups do not; roles carry `name`), with neutral names.

const PRINCIPALS_PAGE = "/api/v3/principals?pageSize=100";
const ROLES_PAGE = "/api/v3/roles?pageSize=100";

function user(id: number, name: string, login: string): Record<string, unknown> {
  return { _type: "User", id, name, login, status: "active", _links: {} };
}

function group(id: number, name: string): Record<string, unknown> {
  return { _type: "Group", id, name, _links: {} };
}

function collection(elements: ReadonlyArray<unknown>): Record<string, unknown> {
  return { _type: "Collection", total: elements.length, count: elements.length, _embedded: { elements } };
}

/** A getter answering only the listed paths; anything else is a 404. */
function pages(answers: Record<string, unknown>): { getPage: GetPage; seen: Array<string> } {
  const seen: Array<string> = [];
  return {
    seen,
    getPage: (path) => {
      seen.push(path);
      if (path in answers) {
        return Promise.resolve(answers[path]);
      }
      return Promise.reject(new OpCliError("NOT_FOUND"));
    },
  };
}

const PRINCIPALS = collection([
  user(7, "Alice Example", "alice"),
  user(9, "Bob Example", "bob"),
  user(11, "Sam Example", "sam1"),
  user(12, "Sam Example", "sam2"),
  group(4, "Developers"),
  // A group named like a user's login must not shadow the user.
  group(5, "bob"),
]);

describe("resolveUserRef", () => {
  test("me reads the caller's own user record", async () => {
    const { getPage, seen } = pages({ "/api/v3/users/me": user(5, "Admin Example", "admin") });
    expect(await resolveUserRef(getPage, "me")).toEqual({ id: 5, name: "Admin Example", login: "admin", kind: "user" });
    expect(seen).toEqual(["/api/v3/users/me"]);
  });

  test("an id reads the user, with no principals walk", async () => {
    const { getPage, seen } = pages({ "/api/v3/users/9": user(9, "Bob Example", "bob") });
    expect(await resolveUserRef(getPage, "9")).toMatchObject({ id: 9, name: "Bob Example" });
    expect(seen).toEqual(["/api/v3/users/9"]);
  });

  test("a missing id is NOT_FOUND worded with the noun", async () => {
    const { getPage } = pages({});
    await expect(resolveUserRef(getPage, "404")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "user 404 was not found.",
    });
  });

  test("an exact login or an exact name resolves; groups are ignored", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: PRINCIPALS });
    expect(await resolveUserRef(getPage, "alice")).toMatchObject({ id: 7, kind: "user" });
    expect(await resolveUserRef(getPage, "Alice Example")).toMatchObject({ id: 7, login: "alice" });
    expect(await resolveUserRef(getPage, "bob")).toMatchObject({ id: 9, kind: "user" });
  });

  test("two users with one name are ambiguous, listed as id (login)", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: PRINCIPALS });
    await expect(resolveUserRef(getPage, "Sam Example")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: 'user "Sam Example" is ambiguous. Candidates: 11 (sam1), 12 (sam2).',
    });
  });

  test("a group name is not a user", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: PRINCIPALS });
    await expect(resolveUserRef(getPage, "Developers")).rejects.toMatchObject({ code: "USAGE_ERROR" });
  });
});

describe("resolveGroupRef", () => {
  test("an exact name resolves among groups only", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: PRINCIPALS });
    expect(await resolveGroupRef(getPage, "bob")).toEqual({ id: 5, name: "bob", kind: "group" });
    await expect(resolveGroupRef(getPage, "Alice Example")).rejects.toMatchObject({ code: "USAGE_ERROR" });
  });

  test("an id reads the group", async () => {
    const { getPage, seen } = pages({ "/api/v3/groups/4": group(4, "Developers") });
    expect(await resolveGroupRef(getPage, "4")).toEqual({ id: 4, name: "Developers", kind: "group" });
    expect(seen).toEqual(["/api/v3/groups/4"]);
  });
});

// W6 #111 seam. The instance had no placeholder users on 2026-12-10, so
// the element shape follows the spec (PlaceholderUserModel: `_type`
// PlaceholderUser, id, name; no login).
// fixture: spec-schema (get_placeholder_user)
function placeholder(id: number, name: string): Record<string, unknown> {
  return { _type: "PlaceholderUser", id, name, _links: {} };
}

describe("resolvePlaceholderRef", () => {
  const WITH_PLACEHOLDERS = collection([
    user(7, "Alice Example", "alice"),
    group(4, "Developers"),
    placeholder(30, "Designer"),
    placeholder(31, "Tester"),
    placeholder(32, "Tester"),
  ]);

  test("an exact name resolves among placeholder users only", async () => {
    const { getPage, seen } = pages({ [PRINCIPALS_PAGE]: WITH_PLACEHOLDERS });
    expect(await resolvePlaceholderRef(getPage, "Designer"))
      .toEqual({ id: 30, name: "Designer", kind: "placeholder" });
    expect(seen).toEqual([PRINCIPALS_PAGE]);
    await expect(resolvePlaceholderRef(getPage, "Developers")).rejects.toMatchObject({ code: "USAGE_ERROR" });
  });

  test("a miss points to placeholder-user list", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: WITH_PLACEHOLDERS });
    await expect(resolvePlaceholderRef(getPage, "Desiger")).rejects.toMatchObject({
      message: expect.stringMatching(/^placeholder user "Desiger"/) as unknown as string,
      hint: expect.stringContaining("op-cli placeholder-user list") as unknown as string,
    });
  });

  test("two placeholder users with one name are ambiguous, listed by id", async () => {
    const { getPage } = pages({ [PRINCIPALS_PAGE]: WITH_PLACEHOLDERS });
    await expect(resolvePlaceholderRef(getPage, "Tester")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: expect.stringMatching(/31[\s\S]*32/) as unknown as string,
    });
  });

  test("an id reads the placeholder user, with no principals walk", async () => {
    const { getPage, seen } = pages({ "/api/v3/placeholder_users/30": placeholder(30, "Designer") });
    expect(await resolvePlaceholderRef(getPage, "30"))
      .toEqual({ id: 30, name: "Designer", kind: "placeholder" });
    expect(seen).toEqual(["/api/v3/placeholder_users/30"]);
  });

  test("a missing id is NOT_FOUND worded as a placeholder user", async () => {
    const { getPage } = pages({});
    await expect(resolvePlaceholderRef(getPage, "99")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "placeholder user 99 was not found.",
    });
  });
});

describe("resolveRoleRef", () => {
  const ROLES = collection([
    { _type: "Role", id: 3, name: "Manager", _links: {} },
    { _type: "Role", id: 4, name: "Member", _links: {} },
  ]);

  test("a name resolves over the roles list", async () => {
    const { getPage } = pages({ [ROLES_PAGE]: ROLES });
    expect(await resolveRoleRef(getPage, "Member")).toEqual({ id: 4, name: "Member" });
  });

  test("an id reads the role", async () => {
    const { getPage, seen } = pages({ "/api/v3/roles/3": { _type: "Role", id: 3, name: "Manager" } });
    expect(await resolveRoleRef(getPage, "3")).toEqual({ id: 3, name: "Manager" });
    expect(seen).toEqual(["/api/v3/roles/3"]);
  });

  test("a missing name lists the close role names", async () => {
    const { getPage } = pages({ [ROLES_PAGE]: ROLES });
    await expect(resolveRoleRef(getPage, "Managr")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: expect.stringContaining("Manager") as unknown as string,
    });
  });
});

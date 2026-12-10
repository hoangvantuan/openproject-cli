import { describe, expect, test } from "vitest";

import { defineCollectionCommand, type CollectionRuntime, type CollectionSpec } from "../src/core/define.js";
import { OpCliError } from "../src/core/errors.js";
import type { Feature } from "../src/core/feature.js";

// The W3 generalisation of defineCollectionCommand (top-level lists,
// unpaged lists, API filters, FEATURE_UNAVAILABLE). Work package lists are
// covered through run() by their own tests; these modes have no command
// yet, so the factory is driven directly over a fake page getter.

const THING: Feature = { name: "Things", edition: "community" };

interface Harness {
  readonly runtime: CollectionRuntime;
  readonly seen: Array<string>;
  readonly out: { stdout: string; stderr: string };
}

function harness(answers: Record<string, unknown>): Harness {
  const seen: Array<string> = [];
  const out = { stdout: "", stderr: "" };
  const runtime: CollectionRuntime = {
    connect: () => Promise.resolve((path: string) => {
      seen.push(path);
      return path in answers
        ? Promise.resolve(answers[path])
        : Promise.reject(new OpCliError("NOT_FOUND"));
    }),
    write: (text) => {
      out.stdout += text;
    },
    writeErr: (text) => {
      out.stderr += text;
    },
    setJsonMode: () => undefined,
  };
  return { runtime, seen, out };
}

function page(total: number, elements: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
  return { _type: "Collection", total, count: elements.length, _embedded: { elements } };
}

const BASE: Omit<CollectionSpec, "path"> = {
  name: "list",
  description: "List things",
  row: (element) => element as Record<string, unknown>,
  columns: [
    { title: "ID", field: "id" },
    { title: "NAME", field: "name" },
  ],
};

async function invoke(spec: CollectionSpec, h: Harness, args: ReadonlyArray<string>): Promise<void> {
  const command = defineCollectionCommand(spec, h.runtime).exitOverride();
  await command.parseAsync([...args], { from: "user" });
}

describe("defineCollectionCommand, top-level lists (argument: null)", () => {
  test("lists the root with no positional argument, sending the filters", async () => {
    const filters = encodeURIComponent(JSON.stringify([{ status: { operator: "=", values: ["1"] } }]));
    const h = harness({
      [`/api/v3/things?filters=${filters}&pageSize=100`]: page(3, [{ id: 1, name: "One" }, { id: 2, name: "Two" }]),
    });
    await invoke({
      ...BASE,
      argument: null,
      path: () => "/api/v3/things",
      options: (command) => {
        command.option("--active", "only active things");
      },
      filters: (options) => Promise.resolve(
        options.active === true ? [{ name: "status", operator: "=", values: ["1"] }] : [],
      ),
    }, h, ["--active", "--json"]);
    expect(JSON.parse(h.out.stdout)).toEqual([{ id: 1, name: "One" }, { id: 2, name: "Two" }]);
    expect(h.out.stderr).toBe("Showing 2 of 3 records. Pass --all to fetch every result.\n");
  });

  test("a root 404 under a feature is FEATURE_UNAVAILABLE", async () => {
    const h = harness({});
    await expect(invoke({
      ...BASE,
      argument: null,
      path: () => "/api/v3/things",
      feature: { feature: THING },
    }, h, [])).rejects.toMatchObject({ code: "FEATURE_UNAVAILABLE" });
  });

  test("validate refuses flag misuse before any traffic", async () => {
    const h = harness({});
    await expect(invoke({
      ...BASE,
      argument: null,
      path: () => "/api/v3/things",
      validate: () => {
        throw new OpCliError("USAGE_ERROR", "pick one");
      },
    }, h, [])).rejects.toMatchObject({ code: "USAGE_ERROR", message: "pick one" });
    expect(h.seen).toEqual([]);
  });
});

describe("defineCollectionCommand, unpaged lists (paged: false)", () => {
  test("one GET of the path as is, a plain list, no --limit", async () => {
    const h = harness({ "/api/v3/things": page(1, [{ id: 1, name: "One" }]) });
    const spec: CollectionSpec = { ...BASE, argument: null, paged: false, path: () => "/api/v3/things" };
    await invoke(spec, h, []);
    expect(h.seen).toEqual(["/api/v3/things"]);
    expect(h.out.stdout).toContain("One");
    const help = defineCollectionCommand(spec, h.runtime).helpInformation();
    expect(help).not.toContain("--limit");
    expect(help).not.toContain("--all");
  });
});

describe("defineCollectionCommand, below another resource", () => {
  const spec: CollectionSpec = {
    ...BASE,
    argument: {
      name: "<user>",
      description: "user, by name or id",
      toId: (getPage, raw) => (raw === "alice" ? Promise.resolve("7") : getPage(`/x/${raw}`).then(() => raw)),
    },
    paged: false,
    path: (id) => `/api/v3/users/${id}/things`,
    feature: { feature: THING, parent: (id) => `/api/v3/users/${id}` },
  };

  test("the argument is turned into the id the path takes", async () => {
    const h = harness({ "/api/v3/users/7/things": page(0, []) });
    await invoke(spec, h, ["alice", "--json"]);
    expect(h.seen).toEqual(["/api/v3/users/7/things"]);
    expect(h.out.stdout).toBe("[]\n");
  });

  test("a 404 with the parent present is FEATURE_UNAVAILABLE", async () => {
    const h = harness({ "/api/v3/users/7": { id: 7 } });
    await expect(invoke(spec, h, ["alice"])).rejects.toMatchObject({ code: "FEATURE_UNAVAILABLE" });
    expect(h.seen).toEqual(["/api/v3/users/7/things", "/api/v3/users/7"]);
  });

  test("a 404 with the parent missing stays NOT_FOUND", async () => {
    const h = harness({});
    await expect(invoke(spec, h, ["alice"])).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("the default argument is still a work package id", async () => {
    const h = harness({});
    await expect(invoke({ ...BASE, path: (id) => `/api/v3/work_packages/${id}/things` }, h, ["abc"]))
      .rejects.toMatchObject({ code: "USAGE_ERROR", message: 'work package "abc" is not an id.' });
    expect(h.seen).toEqual([]);
  });
});

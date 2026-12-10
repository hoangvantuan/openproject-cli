import { expect, test } from "vitest";

import { OpCliError } from "../src/core/errors.js";
import { requireFeature, requireFeatureBelow, type Feature } from "../src/core/feature.js";

// The seam later commands (W1-W6) declare their collection roots through
// (ADR-0008). `project sprints` / `project buckets` cover it end to end in
// test/project.test.ts; these cases pin the wording rules no command uses yet.
const MEETINGS: Feature = { name: "Meetings", edition: "community", module: true };
const PORTFOLIOS: Feature = { name: "Portfolios", edition: "enterprise" };

async function failureOf(feature: Feature, path: string, thrown: unknown): Promise<OpCliError> {
  try {
    await requireFeature(feature, path, async () => {
      throw thrown;
    });
  } catch (error) {
    if (error instanceof OpCliError) {
      return error;
    }
    throw error;
  }
  throw new Error("requireFeature did not fail");
}

test("a 404 on a collection root becomes FEATURE_UNAVAILABLE with exit 9", async () => {
  const error = await failureOf(MEETINGS, "/api/v3/meetings?pageSize=100", new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.exitCode).toBe(9);
  expect(error.message).toBe("The instance does not offer Meetings: /api/v3/meetings answered 404.");
  expect(error.hint).toBe("enable the Meetings module in the project settings, or upgrade OpenProject.");
  expect(error.details).toEqual({
    status: 404, feature: "Meetings", edition: "community", path: "/api/v3/meetings",
  });
});

test("a 404 on one resource stays NOT_FOUND", async () => {
  const error = await failureOf(MEETINGS, "/api/v3/meetings/5", new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("NOT_FOUND");
  expect(error.exitCode).toBe(4);
});

test("a 404 on one resource addressed by date stays NOT_FOUND", async () => {
  const error = await failureOf(MEETINGS, "/api/v3/days/non_working/2026-12-25", new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("NOT_FOUND");
});

test("a project-scoped collection root counts as a root", async () => {
  const error = await failureOf(MEETINGS, "/api/v3/projects/16/meetings", new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
});

test("an Enterprise feature's hint names the Enterprise requirement", async () => {
  const error = await failureOf(PORTFOLIOS, "/api/v3/portfolios", new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.hint).toBe("Portfolios is Enterprise only; it needs an active OpenProject Enterprise token.");
  expect(error.details).toMatchObject({ edition: "enterprise" });
});

test("a feature that is not a module asks for an upgrade", async () => {
  const error = await failureOf(
    { name: "Workspaces", edition: "community" },
    "/api/v3/workspaces",
    new OpCliError("NOT_FOUND"),
  );
  expect(error.hint).toBe("upgrade OpenProject to a release that offers Workspaces.");
});

test("other failures pass through untouched", async () => {
  const denied = new OpCliError("PERMISSION_DENIED");
  expect(await failureOf(MEETINGS, "/api/v3/meetings", denied)).toBe(denied);
});

// A sub-collection of one resource (`/work_packages/5/reminders`) ends in
// a non-numeric segment too, so a 404 there may mean the work package is
// missing rather than the feature. requireFeatureBelow reads the parent
// to tell the two apart.
const REMINDERS: Feature = { name: "Reminders", edition: "community" };
const BELOW = "/api/v3/work_packages/5/reminders";

async function belowFailure(
  readParent: () => Promise<unknown>,
  thrown: unknown,
): Promise<OpCliError> {
  try {
    await requireFeatureBelow(REMINDERS, BELOW, readParent, async () => {
      throw thrown;
    });
  } catch (error) {
    if (error instanceof OpCliError) {
      return error;
    }
    throw error;
  }
  throw new Error("requireFeatureBelow did not fail");
}

test("a 404 below an existing parent becomes FEATURE_UNAVAILABLE", async () => {
  const error = await belowFailure(async () => ({ id: 5 }), new OpCliError("NOT_FOUND"));
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.exitCode).toBe(9);
  expect(error.message).toBe(
    "The instance does not offer Reminders: /api/v3/work_packages/5/reminders answered 404.",
  );
});

test("a 404 below a missing parent stays NOT_FOUND, worded by the parent read", async () => {
  const missing = new OpCliError("NOT_FOUND", "work package 5 not found.");
  const error = await belowFailure(async () => {
    throw missing;
  }, new OpCliError("NOT_FOUND"));
  expect(error).toBe(missing);
  expect(error.exitCode).toBe(4);
});

test("a parent read that fails otherwise surfaces its own error", async () => {
  const denied = new OpCliError("PERMISSION_DENIED");
  const error = await belowFailure(async () => {
    throw denied;
  }, new OpCliError("NOT_FOUND"));
  expect(error).toBe(denied);
});

test("below a parent, only NOT_FOUND triggers the parent read", async () => {
  let parentReads = 0;
  const denied = new OpCliError("PERMISSION_DENIED");
  const error = await belowFailure(async () => {
    parentReads += 1;
  }, denied);
  expect(error).toBe(denied);
  expect(parentReads).toBe(0);
});

test("a successful read below a parent never reads the parent", async () => {
  let parentReads = 0;
  const value = await requireFeatureBelow(REMINDERS, BELOW, async () => {
    parentReads += 1;
  }, async () => [1, 2]);
  expect(value).toEqual([1, 2]);
  expect(parentReads).toBe(0);
});

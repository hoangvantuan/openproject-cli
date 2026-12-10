import { expect, test } from "vitest";

import { OpCliError, writeRefusal } from "../src/core/errors.js";
import {
  offeredFeatures,
  requireFeature,
  requireFeatureBelow,
  rewordIfNotOffered,
  type Feature,
  type KeyedFeature,
} from "../src/core/feature.js";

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

// W6 (ADR-0008, design §0.2c): some Enterprise features fail on a path
// that is not a collection root (one placeholder user, one custom
// action, an old baseline). The instance's /api/v3/configuration names
// what it offers; a refusal is reworded only when the key is absent.
// Live 2026-12-10 (18.0.2, Enterprise): availableFeatures is an array of
// strings; trimmed here to the keys W6 reads.
const CONFIGURATION = "/api/v3/configuration";
const PLACEHOLDER_USERS: KeyedFeature = {
  name: "Placeholder users", edition: "enterprise", key: "placeholder_users",
};
const ONE_PLACEHOLDER = "/api/v3/placeholder_users/5";

function configuration(keys: ReadonlyArray<string>): Record<string, unknown> {
  return { _type: "Configuration", maximumAPIV3PageSize: 1000, availableFeatures: keys };
}

/** A getter answering only the listed paths; anything else is a 404. */
function pagesOf(answers: Record<string, unknown>): {
  getPage: (path: string) => Promise<unknown>;
  seen: Array<string>;
} {
  const seen: Array<string> = [];
  return {
    seen,
    getPage: (path) => {
      seen.push(path);
      return path in answers
        ? Promise.resolve(answers[path])
        : Promise.reject(new OpCliError("NOT_FOUND"));
    },
  };
}

async function rewordFailure(
  getPage: (path: string) => Promise<unknown>,
  thrown: unknown,
): Promise<OpCliError> {
  try {
    await rewordIfNotOffered(PLACEHOLDER_USERS, getPage, ONE_PLACEHOLDER, async () => {
      throw thrown;
    });
  } catch (error) {
    if (error instanceof OpCliError) {
      return error;
    }
    throw error;
  }
  throw new Error("rewordIfNotOffered did not fail");
}

test("offeredFeatures reads the instance's available feature keys", async () => {
  const { getPage, seen } = pagesOf({
    [CONFIGURATION]: configuration(["custom_actions", "internal_comments"]),
  });
  const offered = await offeredFeatures(getPage);
  expect(offered).toEqual(new Set(["custom_actions", "internal_comments"]));
  expect(seen).toEqual([CONFIGURATION]);
});

test("offeredFeatures is undefined when the configuration cannot be read or has no list", async () => {
  expect(await offeredFeatures(pagesOf({}).getPage)).toBeUndefined();
  expect(await offeredFeatures(pagesOf({ [CONFIGURATION]: { _type: "Configuration" } }).getPage))
    .toBeUndefined();
});

test("a 404 on one resource becomes FEATURE_UNAVAILABLE when the key is absent", async () => {
  const { getPage, seen } = pagesOf({ [CONFIGURATION]: configuration(["custom_actions"]) });
  const error = await rewordFailure(getPage, new OpCliError("NOT_FOUND", "placeholder user 5 was not found."));
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.exitCode).toBe(9);
  expect(error.message).toBe(
    "The instance does not offer Placeholder users: /api/v3/placeholder_users/5 answered 404.",
  );
  expect(error.hint).toBe("Placeholder users is Enterprise only; it needs an active OpenProject Enterprise token.");
  expect(error.details).toEqual({
    status: 404, feature: "Placeholder users", edition: "enterprise", path: ONE_PLACEHOLDER,
  });
  expect(seen).toEqual([CONFIGURATION]);
});

test("a 403 becomes FEATURE_UNAVAILABLE with its status when the key is absent", async () => {
  const { getPage } = pagesOf({ [CONFIGURATION]: configuration([]) });
  const denied = new OpCliError("PERMISSION_DENIED", "OpenProject denied access.", undefined, {
    status: 403, path: ONE_PLACEHOLDER,
  });
  const error = await rewordFailure(getPage, denied);
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.details).toMatchObject({ status: 403 });
});

test("a client-error refusal without a status is reworded without inventing one", async () => {
  const { getPage } = pagesOf({ [CONFIGURATION]: configuration([]) });
  const refused = writeRefusal("request", 422, {
    _type: "Error", message: "Timestamps contain forbidden values.",
  });
  const error = await rewordFailure(getPage, refused);
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.message).toBe(
    "The instance does not offer Placeholder users: /api/v3/placeholder_users/5 refused the request.",
  );
  expect(error.details).toEqual({
    feature: "Placeholder users", edition: "enterprise", path: ONE_PLACEHOLDER,
  });
});

test("a client error carrying its status in the details keeps that status", async () => {
  const { getPage } = pagesOf({ [CONFIGURATION]: configuration([]) });
  const refused = new OpCliError("API_ERROR", "OpenProject rejected the request.", undefined, { status: 400 });
  const error = await rewordFailure(getPage, refused);
  expect(error.code).toBe("FEATURE_UNAVAILABLE");
  expect(error.details).toMatchObject({ status: 400 });
});

test("the refusal stands when the instance offers the feature", async () => {
  const { getPage } = pagesOf({ [CONFIGURATION]: configuration(["placeholder_users"]) });
  const missing = new OpCliError("NOT_FOUND", "placeholder user 5 was not found.");
  expect(await rewordFailure(getPage, missing)).toBe(missing);
});

test("the refusal stands when the configuration cannot be read", async () => {
  const { getPage } = pagesOf({});
  const missing = new OpCliError("NOT_FOUND", "placeholder user 5 was not found.");
  expect(await rewordFailure(getPage, missing)).toBe(missing);
});

test("an outage or an unfinished request is never reworded and reads nothing more", async () => {
  for (const thrown of [
    new OpCliError("API_ERROR"),
    writeRefusal("request", 429, { _type: "Error", message: "Too many requests." }),
    new OpCliError("NETWORK_ERROR"),
    new OpCliError("AUTH_FAILED"),
  ]) {
    const { getPage, seen } = pagesOf({ [CONFIGURATION]: configuration([]) });
    expect(await rewordFailure(getPage, thrown)).toBe(thrown);
    expect(seen).toEqual([]);
  }
});

test("a successful read never reads the configuration", async () => {
  const { getPage, seen } = pagesOf({});
  const value = await rewordIfNotOffered(
    PLACEHOLDER_USERS, getPage, ONE_PLACEHOLDER, async () => ({ id: 5 }),
  );
  expect(value).toEqual({ id: 5 });
  expect(seen).toEqual([]);
});

test("a successful read below a parent never reads the parent", async () => {
  let parentReads = 0;
  const value = await requireFeatureBelow(REMINDERS, BELOW, async () => {
    parentReads += 1;
  }, async () => [1, 2]);
  expect(value).toEqual([1, 2]);
  expect(parentReads).toBe(0);
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// Comment attachments and emoji reactions (#84):
// `wp comment-attachments|comment-attach|comment-reactions|comment-react`
// and `wp reactions`.

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-activities-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      profiles: { default: { url: INSTANCE_URL } },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(new Agent());
  await rm(root, { recursive: true, force: true });
});

const pool = (): ReturnType<MockAgent["get"]> => mockAgent.get(INSTANCE_URL);

// fixture: spec-example (list_activity_emoji_reactions)
const REACTIONS_OF_ACTIVITY_1 = {
  _type: "Collection",
  total: 2,
  count: 2,
  _embedded: {
    elements: [
      {
        _type: "EmojiReaction",
        id: "1-thumbs_up",
        reaction: "thumbs_up",
        emoji: "👍",
        reactionsCount: 3,
        firstReactionAt: "2024-04-08T15:37:19.275Z",
        _links: {
          self: { href: "/api/v3/emoji_reactions/1-thumbs_up" },
          reactable: { href: "/api/v3/activities/1" },
          reactingUsers: [
            { href: "/api/v3/users/435", title: "Dana Example" },
            { href: "/api/v3/users/436", title: "Bob Example" },
            { href: "/api/v3/users/437", title: "Carol Example" },
          ],
        },
      },
      {
        _type: "EmojiReaction",
        id: "1-heart",
        reaction: "heart",
        emoji: "❤️",
        reactionsCount: 1,
        firstReactionAt: "2024-04-08T15:38:19.275Z",
        _links: {
          self: { href: "/api/v3/emoji_reactions/1-heart" },
          reactable: { href: "/api/v3/activities/1" },
          reactingUsers: [{ href: "/api/v3/users/435", title: "Dana Example" }],
        },
      },
    ],
  },
  _links: { self: { href: "/api/v3/activities/1/emoji_reactions" } },
};

// fixture: live-capture 2026-12-10 (list_activity_emoji_reactions); the
// PATCH of toggle_activity_emoji_reaction answered the same collection,
// not the single EmojiReaction the spec names. User renamed.
const REACTIONS_OF_ACTIVITY_32410 = {
  _type: "Collection",
  total: 1,
  count: 1,
  _embedded: {
    elements: [
      {
        _type: "EmojiReaction",
        id: "32410-thumbs_up",
        reaction: "thumbs_up",
        emoji: "👍",
        reactionsCount: 1,
        firstReactionAt: "2026-12-10T08:35:26.307Z",
        _links: {
          reactingUsers: [{ href: "/api/v3/users/5", title: "Alice Example" }],
          reactable: { href: "/api/v3/activities/32410" },
        },
      },
    ],
  },
  _links: { self: { href: "/api/v3/activities/32410/emoji_reactions" } },
};

// fixture: live-capture 2026-12-10 (list_activity_emoji_reactions), a
// comment nobody reacted to.
const NO_REACTIONS_32410 = {
  _type: "Collection",
  total: 0,
  count: 0,
  _embedded: { elements: [] },
  _links: { self: { href: "/api/v3/activities/32410/emoji_reactions" } },
};

// fixture: live-capture 2026-12-10 (list_work_package_activities_emoji_reactions); user renamed.
const REACTIONS_OF_WP_3334 = {
  ...REACTIONS_OF_ACTIVITY_32410,
  _links: { self: { href: "/api/v3/work_packages/3334/activities_emoji_reactions" } },
};

// fixture: live-capture 2026-12-10 (list_activity_attachments); user renamed.
const ATTACHMENT_1351 = {
  _type: "Attachment",
  id: 1351,
  fileName: "op-cli-84-test.txt",
  fileSize: 16,
  description: { format: "plain", raw: "capture-84", html: "<p>capture-84</p>" },
  status: "uploaded",
  contentType: "text/plain",
  digest: { algorithm: "md5", hash: "482e1d3e6797a5cfc7963e19377b15fb" },
  createdAt: "2026-12-10T08:35:32.445Z",
  _links: {
    self: { href: "/api/v3/attachments/1351", title: "op-cli-84-test.txt" },
    author: { href: "/api/v3/users/5", title: "Alice Example" },
    container: { href: "/api/v3/activities/32410" },
    staticDownloadLocation: { href: "/api/v3/attachments/1351/content" },
    downloadLocation: { href: "/api/v3/attachments/1351/content" },
    delete: { href: "/api/v3/attachments/1351", method: "delete" },
  },
};

const ATTACHMENTS_OF_32410 = {
  _type: "Collection",
  total: 1,
  count: 1,
  _embedded: { elements: [ATTACHMENT_1351] },
  _links: { self: { href: "/api/v3/activities/32410/attachments" } },
};

const ME = { _type: "User", id: 5, name: "Alice Example", login: "alice" };

const NOT_FOUND_BODY = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

describe("wp comment-reactions", () => {
  test("lists the reactions of one comment", async () => {
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "GET" })
      .reply(200, REACTIONS_OF_ACTIVITY_1);

    const result = await run(["wp", "comment-reactions", "1"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^REACTION\s+EMOJI\s+COUNT\s+FIRST\s*\n/);
    expect(result.stdout).toMatch(/thumbs_up\s+👍\s+3\s+2024-04-08T15:37:19.275Z/);
  });

  test("--json emits one flat array", async () => {
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "GET" })
      .reply(200, REACTIONS_OF_ACTIVITY_1);

    const result = await run(["wp", "comment-reactions", "1", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      activity: 1,
      reaction: "heart",
      emoji: "❤️",
      reactionsCount: 1,
      firstReactionAt: "2024-04-08T15:38:19.275Z",
      users: [{ id: 435, name: "Dana Example" }],
    });
  });
});

describe("wp comment-reactions: refusals and errors", () => {
  test("a comment nobody reacted to is an empty array", async () => {
    pool().intercept({ path: "/api/v3/activities/32410/emoji_reactions", method: "GET" })
      .reply(200, NO_REACTIONS_32410);

    const result = await run(["wp", "comment-reactions", "32410", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  test("--fields projects the columns", async () => {
    pool().intercept({ path: "/api/v3/activities/32410/emoji_reactions", method: "GET" })
      .reply(200, REACTIONS_OF_ACTIVITY_32410);

    const result = await run(
      ["wp", "comment-reactions", "32410", "--json", "--fields", "reaction,reactionsCount"], env, {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ reaction: "thumbs_up", reactionsCount: 1 }]);
  });

  test("a non-numeric activity is refused before any request", async () => {
    const result = await run(["wp", "comment-reactions", "abc"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("USAGE_ERROR");
    expect(result.stderr).toContain("wp comments");
  });

  test("an unknown --fields name is refused before any request", async () => {
    const result = await run(["wp", "comment-reactions", "1", "--fields", "nope"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("nope");
  });

  test("a 404 under a comment that exists is FEATURE_UNAVAILABLE", async () => {
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "GET" })
      .reply(404, NOT_FOUND_BODY);
    pool().intercept({ path: "/api/v3/activities/1", method: "GET" })
      .reply(200, { _type: "Activity::Comment", id: 1 });

    const result = await run(["wp", "comment-reactions", "1"], env, {});

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("FEATURE_UNAVAILABLE");
    expect(result.stderr).toContain("Emoji reactions");
  });

  test("a missing comment stays NOT_FOUND", async () => {
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "GET" })
      .reply(404, NOT_FOUND_BODY);
    pool().intercept({ path: "/api/v3/activities/1", method: "GET" })
      .reply(404, NOT_FOUND_BODY);

    const result = await run(["wp", "comment-reactions", "1"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("NOT_FOUND");
  });
});

describe("wp reactions", () => {
  const PATH = "/api/v3/work_packages/3334/activities_emoji_reactions";

  test("lists the reactions on every comment of a work package, by activity", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(200, REACTIONS_OF_WP_3334);

    const result = await run(["wp", "reactions", "3334"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^ACTIVITY\s+REACTION\s+EMOJI\s+COUNT\s+FIRST/);
    expect(result.stdout).toMatch(/32410\s+thumbs_up\s+👍\s+1\s+2026-12-10T08:35:26.307Z/);
  });

  test("--json carries the reacting users as id and name", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(200, REACTIONS_OF_WP_3334);

    const result = await run(["wp", "reactions", "3334", "--json"], env, {});

    expect(JSON.parse(result.stdout)).toEqual([{
      activity: 32410,
      reaction: "thumbs_up",
      emoji: "👍",
      reactionsCount: 1,
      firstReactionAt: "2026-12-10T08:35:26.307Z",
      users: [{ id: 5, name: "Alice Example" }],
    }]);
  });

  test("a 404 under a work package that exists is FEATURE_UNAVAILABLE", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(404, NOT_FOUND_BODY);
    pool().intercept({ path: "/api/v3/work_packages/3334", method: "GET" })
      .reply(200, { _type: "WorkPackage", id: 3334 });

    const result = await run(["wp", "reactions", "3334"], env, {});

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("Emoji reactions");
  });

  test("a missing work package stays NOT_FOUND", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(404, NOT_FOUND_BODY);
    pool().intercept({ path: "/api/v3/work_packages/3334", method: "GET" }).reply(404, NOT_FOUND_BODY);

    const result = await run(["wp", "reactions", "3334"], env, {});

    expect(result.exitCode).toBe(4);
  });

  test("a non-numeric work package is refused before any request", async () => {
    const result = await run(["wp", "reactions", "abc"], env, {});

    expect(result.exitCode).toBe(1);
  });
});

describe("wp comment-react", () => {
  const PATH = "/api/v3/activities/32410/emoji_reactions";

  function readsAs(collection: unknown): void {
    pool().intercept({ path: "/api/v3/users/me", method: "GET" }).reply(200, ME);
    pool().intercept({ path: PATH, method: "GET" }).reply(200, collection);
  }

  test("adds your reaction when it is absent", async () => {
    readsAs(NO_REACTIONS_32410);
    let sent: unknown;
    pool().intercept({ path: PATH, method: "PATCH" }).reply((call) => {
      sent = JSON.parse(call.body as string);
      return { statusCode: 200, data: REACTIONS_OF_ACTIVITY_32410 };
    });

    const result = await run(["wp", "comment-react", "32410", "thumbs_up", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual({ reaction: "thumbs_up" });
    expect(JSON.parse(result.stdout)).toEqual({
      activityId: 32410, reaction: "thumbs_up", reacted: true, changed: true,
    });
  });

  test("is a reported no-op when you already reacted: the toggle is not sent", async () => {
    readsAs(REACTIONS_OF_ACTIVITY_32410);

    const result = await run(["wp", "comment-react", "32410", "thumbs_up"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("You already react with thumbs_up to comment 32410.\n");
  });

  test("someone else's reaction does not count as yours", async () => {
    pool().intercept({ path: "/api/v3/users/me", method: "GET" }).reply(200, ME);
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "GET" })
      .reply(200, REACTIONS_OF_ACTIVITY_1);
    pool().intercept({ path: "/api/v3/activities/1/emoji_reactions", method: "PATCH" })
      .reply(200, REACTIONS_OF_ACTIVITY_1);

    const result = await run(["wp", "comment-react", "1", "heart"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("You now react with heart to comment 1.\n");
  });

  test("--remove takes your reaction away", async () => {
    readsAs(REACTIONS_OF_ACTIVITY_32410);
    let sent: unknown;
    pool().intercept({ path: PATH, method: "PATCH" }).reply((call) => {
      sent = JSON.parse(call.body as string);
      return { statusCode: 200, data: NO_REACTIONS_32410 };
    });

    const result = await run(
      ["wp", "comment-react", "32410", "thumbs_up", "--remove", "--json"], env, {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual({ reaction: "thumbs_up" });
    expect(JSON.parse(result.stdout)).toEqual({
      activityId: 32410, reaction: "thumbs_up", reacted: false, changed: true,
    });
  });

  test("--remove without your reaction is a reported no-op", async () => {
    readsAs(NO_REACTIONS_32410);

    const result = await run(["wp", "comment-react", "32410", "thumbs_up", "--remove"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("You had not reacted with thumbs_up to comment 32410.\n");
  });

  test("an unknown reaction is refused before any request, listing the valid ones", async () => {
    const result = await run(["wp", "comment-react", "32410", "smile"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("USAGE_ERROR");
    expect(result.stderr).toContain("thumbs_up, thumbs_down, grinning_face_with_smiling_eyes");
  });

  // Observed live 2026-12-10: a journal that is not a comment answers 400.
  test("a change journal that cannot take reactions is the instance's API_ERROR", async () => {
    readsAs(NO_REACTIONS_32410);
    pool().intercept({ path: PATH, method: "PATCH" }).reply(400, {
      _type: "Error",
      errorIdentifier: "urn:openproject-org:api:v3:errors:BadRequest",
      message: "Bad request: This activity type does not support emoji reactions.",
    });

    const result = await run(["wp", "comment-react", "32410", "thumbs_up"], env, {});

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("does not support emoji reactions");
  });

  test("a 5xx on the toggle is the unknown-state NETWORK_ERROR naming the read to check", async () => {
    readsAs(NO_REACTIONS_32410);
    pool().intercept({ path: PATH, method: "PATCH" }).reply(502, {});

    const result = await run(["wp", "comment-react", "32410", "thumbs_up"], env, {});

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("op-cli wp comment-reactions 32410");
  });

  test("a missing feature is FEATURE_UNAVAILABLE and nothing is toggled", async () => {
    pool().intercept({ path: "/api/v3/users/me", method: "GET" }).reply(200, ME);
    pool().intercept({ path: PATH, method: "GET" }).reply(404, NOT_FOUND_BODY);
    pool().intercept({ path: "/api/v3/activities/32410", method: "GET" })
      .reply(200, { _type: "Activity::Comment", id: 32410 });

    const result = await run(["wp", "comment-react", "32410", "thumbs_up"], env, {});

    expect(result.exitCode).toBe(9);
  });
});

describe("wp comment-attachments", () => {
  const PATH = "/api/v3/activities/32410/attachments";

  test("lists the attachments of one comment", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(200, ATTACHMENTS_OF_32410);

    const result = await run(["wp", "comment-attachments", "32410"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^ID\s+FILE NAME\s+SIZE\s+CONTENT TYPE\s+AUTHOR\s+CREATED/);
    expect(result.stdout).toMatch(/1351\s+op-cli-84-test.txt\s+16\s+text\/plain\s+Alice Example/);
  });

  test("--json emits flat records with the comment as container", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(200, ATTACHMENTS_OF_32410);

    const result = await run(["wp", "comment-attachments", "32410", "--json"], env, {});

    const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 1351,
      fileName: "op-cli-84-test.txt",
      description: "capture-84",
      author: { id: 5, name: "Alice Example" },
      container: { id: 32410 },
    });
  });

  test("--fields projects the columns", async () => {
    pool().intercept({ path: PATH, method: "GET" }).reply(200, ATTACHMENTS_OF_32410);

    const result = await run(
      ["wp", "comment-attachments", "32410", "--json", "--fields", "id,fileName"], env, {},
    );

    expect(JSON.parse(result.stdout)).toEqual([{ id: 1351, fileName: "op-cli-84-test.txt" }]);
  });

  test("a non-numeric activity is refused before any request", async () => {
    const result = await run(["wp", "comment-attachments", "x1"], env, {});

    expect(result.exitCode).toBe(1);
  });
});

describe("wp comment-attach", () => {
  const PATH = "/api/v3/activities/32410/attachments";

  async function sampleFile(): Promise<string> {
    const path = join(root, "op-cli-84-test.txt");
    await writeFile(path, "capture for #84\n");
    return path;
  }

  test("uploads the file to the comment as multipart and prints the record", async () => {
    const path = await sampleFile();
    pool().intercept({ path: "/api/v3/configuration", method: "GET" })
      .reply(200, { maximumAttachmentFileSize: 1_000_000 });
    let form: FormData | undefined;
    // fixture: live-capture 2026-12-10 (create_activity_attachment); the
    // embedded author and container trimmed, which leaves ATTACHMENT_1351.
    pool().intercept({ path: PATH, method: "POST" }).reply((call) => {
      form = call.body as FormData;
      return { statusCode: 201, data: ATTACHMENT_1351 };
    });

    const result = await run(
      ["wp", "comment-attach", "32410", path, "--description", "capture-84", "--json"], env, {},
    );

    expect(result.exitCode).toBe(0);
    expect(form?.get("metadata")).toBe(
      '{"fileName":"op-cli-84-test.txt","description":{"raw":"capture-84"}}',
    );
    expect(await (form?.get("file") as File).text()).toBe("capture for #84\n");
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: 1351, fileName: "op-cli-84-test.txt", fileSize: 16, container: { id: 32410 },
    });
  });

  test("an unknown --fields name is refused before the upload", async () => {
    const path = await sampleFile();

    const result = await run(["wp", "comment-attach", "32410", path, "--fields", "nope"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("nope");
  });

  test("a 5xx on the upload names the list command to check", async () => {
    const path = await sampleFile();
    pool().intercept({ path: "/api/v3/configuration", method: "GET" }).reply(200, {});
    pool().intercept({ path: PATH, method: "POST" }).reply(502, {});

    const result = await run(["wp", "comment-attach", "32410", path], env, {});

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("op-cli wp comment-attachments 32410");
  });

  test("a non-numeric activity is refused before any request", async () => {
    const path = await sampleFile();

    const result = await run(["wp", "comment-attach", "abc", path], env, {});

    expect(result.exitCode).toBe(1);
  });
});

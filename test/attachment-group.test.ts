import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// The container-independent `attachment` group (#85, maintainer decision
// Q3): `attachment get|download|delete <id>`.

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-attachment-group-"));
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

// fixture: live-capture 2026-12-10 (get_attachment); `_embedded` (the full
// author and container records) trimmed, author renamed.
const ATTACHMENT_1350 = {
  _type: "Attachment",
  id: 1350,
  fileName: "op-cli-85-test.txt",
  fileSize: 16,
  description: { format: "plain", raw: "capture-85", html: "<p>capture-85</p>" },
  status: "uploaded",
  contentType: "text/plain",
  digest: { algorithm: "md5", hash: "4bda22994aa3544f38a001e490d80043" },
  createdAt: "2026-12-10T08:23:40.282Z",
  _links: {
    self: { href: "/api/v3/attachments/1350", title: "op-cli-85-test.txt" },
    author: { href: "/api/v3/users/5", title: "Alice Example" },
    container: { href: "/api/v3/work_packages/3334", title: "test" },
    staticDownloadLocation: { href: "/api/v3/attachments/1350/content" },
    downloadLocation: { href: "/api/v3/attachments/1350/content" },
    delete: { href: "/api/v3/attachments/1350", method: "delete" },
  },
};

const ATTACHMENT_PATH = "/api/v3/attachments/1350";

describe("attachment get", () => {
  test("shows one attachment as a FIELD / VALUE table", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);

    const result = await run(["attachment", "get", "1350"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^FIELD\s+VALUE/);
    for (const cell of ["op-cli-85-test.txt", "16", "text/plain", "capture-85", "Alice Example"]) {
      expect(result.stdout).toContain(cell);
    }
  });

  test("--json emits the flat record, the container as id and name", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);

    const result = await run(["attachment", "get", "1350", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: 1350,
      fileName: "op-cli-85-test.txt",
      fileSize: 16,
      description: "capture-85",
      status: "uploaded",
      author: { id: 5, name: "Alice Example" },
      container: { id: 3334, name: "test" },
    });
  });

  test("--fields projects the record", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);

    const result = await run(["attachment", "get", "1350", "--json", "--fields", "id,fileName"], env, {});

    expect(JSON.parse(result.stdout)).toEqual({ id: 1350, fileName: "op-cli-85-test.txt" });
  });

  test("a non-numeric id is refused before any request", async () => {
    const result = await run(["attachment", "get", "notes.txt"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is not an id");
  });

  test("a missing attachment is NOT_FOUND", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(404, { message: "gone" });

    expect((await run(["attachment", "get", "1350"], env, {})).exitCode).toBe(4);
  });
});

describe("attachment download", () => {
  // `wp attachment-download` is kept as an alias (Q3): both spellings
  // must read the same metadata, fetch the same bytes, save the same file.
  for (const argv of [["attachment", "download"], ["wp", "attachment-download"]]) {
    test(`${argv.join(" ")} saves the file under its own name in --output`, async () => {
      pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);
      pool().intercept({ path: `${ATTACHMENT_PATH}/content`, method: "GET" })
        .reply(200, "hello op-cli 85\n", { headers: { "content-type": "text/plain" } });

      const result = await run([...argv, "1350", "--output", root, "--json"], env, {});

      expect(result.exitCode).toBe(0);
      const target = join(root, "op-cli-85-test.txt");
      expect(JSON.parse(result.stdout)).toEqual({
        id: 1350, fileName: "op-cli-85-test.txt", path: target, size: 16,
      });
      expect(await readFile(target, "utf8")).toBe("hello op-cli 85\n");
    });
  }

  test("--output - writes the bytes to stdout without reading metadata", async () => {
    pool().intercept({ path: `${ATTACHMENT_PATH}/content`, method: "GET" }).reply(200, "hello op-cli 85\n");

    const result = await run(["attachment", "download", "1350", "--output", "-"], env, {});

    expect(result.exitCode).toBe(0);
    expect(Buffer.from(result.stdoutBytes ?? new Uint8Array()).toString("utf8")).toBe("hello op-cli 85\n");
  });

  test("a non-numeric id is refused before any request", async () => {
    expect((await run(["attachment", "download", "abc"], env, {})).exitCode).toBe(1);
  });
});

describe("attachment delete", () => {
  /**
   * Counts DELETE requests; MockAgent refuses anything not intercepted.
   * fixture: live-capture 2026-12-10 (delete_attachment): 204, empty body.
   */
  function deleteReply(status: number | "network"): () => number {
    let calls = 0;
    const interceptor = pool().intercept({ path: ATTACHMENT_PATH, method: "DELETE" });
    if (status === "network") {
      interceptor.reply(() => {
        calls += 1;
        throw new Error("socket hang up");
      });
    } else {
      interceptor.reply(() => {
        calls += 1;
        return { statusCode: status, data: status === 204 ? "" : { message: "You are not allowed." } };
      });
    }
    return () => calls;
  }

  test("without --yes reads the attachment, previews it, exits 10 and deletes nothing", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);

    const result = await run(["attachment", "delete", "1350"], env, {});

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toBe(
      "[CONFIRMATION_REQUIRED] attachment delete refuses to remove attachment 1350 without confirmation."
        + " op-cli-85-test.txt (16 bytes) on work package 3334 (test)."
        + " Hint: repeat the command with --yes to confirm.\n",
    );
    expect(result.stdout).toBe("");
  });

  test("--yes deletes after the read and names what was removed", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);
    const deletes = deleteReply(204);

    const result = await run(["attachment", "delete", "1350", "--yes"], env, {});

    expect(result.exitCode).toBe(0);
    expect(deletes()).toBe(1);
    expect(result.stdout).toBe(
      "Deleted attachment 1350 (op-cli-85-test.txt) from work package 3334 (test).\n",
    );
  });

  test("--json emits the flat record read before the deletion", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);
    deleteReply(204);

    const result = await run(
      ["attachment", "delete", "1350", "--yes", "--json", "--fields", "id,fileName,container"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1350, fileName: "op-cli-85-test.txt", container: { id: 3334, name: "test" },
    });
  });

  test("an unknown --fields name is refused before any request", async () => {
    const result = await run(["attachment", "delete", "1350", "--yes", "--fields", "nme"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nme" is not a column');
  });

  test("a missing attachment is NOT_FOUND and nothing is deleted", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(404, { message: "gone" });

    const result = await run(["attachment", "delete", "1350", "--yes"], env, {});

    expect(result.exitCode).toBe(4);
  });

  test("a refused delete is PERMISSION_DENIED", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);
    deleteReply(403);

    expect((await run(["attachment", "delete", "1350", "--yes"], env, {})).exitCode).toBe(8);
  });

  test("an unfinished delete is never retried and says how to check", async () => {
    pool().intercept({ path: ATTACHMENT_PATH, method: "GET" }).reply(200, ATTACHMENT_1350);
    const deletes = deleteReply("network");

    const result = await run(["attachment", "delete", "1350", "--yes"], env, {});

    expect(result.exitCode).toBe(6);
    expect(deletes()).toBe(1);
    expect(result.stderr).toContain("whether the attachment was deleted is unknown");
    expect(result.stderr).toContain("op-cli attachment get 1350");
  });

  test("a non-numeric id is refused before any request", async () => {
    expect((await run(["attachment", "delete", "abc", "--yes"], env, {})).exitCode).toBe(1);
  });
});

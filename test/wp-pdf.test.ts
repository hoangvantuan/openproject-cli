import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-wp-pdf-"));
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

// fixture: live-capture 2026-12-10 (get_work_package_pdf): the headers as the
// instance sent them (names scrubbed); the bytes stand in for the PDF body.
const PDF_BYTES = Buffer.from("%PDF-1.4\nfake\n%%EOF\n");
const PDF_HEADERS = {
  "content-type": "application/pdf",
  "content-disposition": "attachment; filename=\"Test_Project_12_Write_the_release_notes.pdf\"; "
    + "filename*=UTF-8''Test_Project_12_Write_the_release_notes.pdf",
};

describe("wp pdf", () => {
  test("saves the PDF under the name the instance gives it", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(200, PDF_BYTES, { headers: PDF_HEADERS });

    const result = await run(["wp", "pdf", "12", "--output", root], env, {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const target = join(root, "Test_Project_12_Write_the_release_notes.pdf");
    expect(result.stdout).toBe(`Saved ${target} (${String(PDF_BYTES.length)} bytes).\n`);
    expect(await readFile(target)).toEqual(PDF_BYTES);
  });

  test("falls back to wp-<id>.pdf and reports a JSON record", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(200, PDF_BYTES, { headers: { "content-type": "application/pdf" } });

    const result = await run(["wp", "pdf", "12", "--output", root, "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 12,
      fileName: "wp-12.pdf",
      path: join(root, "wp-12.pdf"),
      size: PDF_BYTES.length,
    });
  });

  test("--output - writes the bytes to stdout", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(200, PDF_BYTES, { headers: PDF_HEADERS });

    const result = await run(["wp", "pdf", "12", "--output", "-"], env, {});

    expect(result.exitCode).toBe(0);
    expect(Buffer.from(result.stdoutBytes ?? new Uint8Array())).toEqual(PDF_BYTES);
  });

  test("refuses to overwrite an existing file without --force", async () => {
    const target = join(root, "out.pdf");
    await writeFile(target, "old");

    // The target is known up front, so the refusal sends no request.
    const refused = await run(["wp", "pdf", "12", "--output", target], env, {});
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("already exists");
    expect(await readFile(target, "utf8")).toBe("old");

    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(200, PDF_BYTES, { headers: PDF_HEADERS });
    const forced = await run(["wp", "pdf", "12", "--output", target, "--force"], env, {});
    expect(forced.exitCode).toBe(0);
    expect(await readFile(target)).toEqual(PDF_BYTES);
  });

  test("template options become the API's query parameters", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/pdf?template=attributes&pageOrientation=landscape"
        + "&footerText=Draft&hyphenation=true&hyphenationLanguage=de",
      method: "GET",
    }).reply(200, PDF_BYTES, { headers: PDF_HEADERS });

    const result = await run(
      ["wp", "pdf", "12", "--output", join(root, "a.pdf"), "--template", "attributes",
        "--page-orientation", "landscape", "--footer-text", "Draft", "--hyphenation", "de"],
      env,
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("artefact switches and a bare --hyphenation are booleans", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/pdf?template=artefact&toc=true&includeLifecycle=true"
        + "&includeBudget=true&hyphenation=true",
      method: "GET",
    }).reply(200, PDF_BYTES, { headers: PDF_HEADERS });

    const result = await run(
      ["wp", "pdf", "12", "--output", join(root, "b.pdf"), "--template", "artefact",
        "--toc", "--include-lifecycle", "--include-budget", "--hyphenation"],
      env,
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("contract options become the API's query parameters", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/pdf?template=contract&headerTextRight=ACME"
        + "&footerTextCenter=Confidential",
      method: "GET",
    }).reply(200, PDF_BYTES, { headers: PDF_HEADERS });

    const result = await run(
      ["wp", "pdf", "12", "--output", join(root, "c.pdf"), "--template", "contract",
        "--header-text-right", "ACME", "--footer-text-center", "Confidential"],
      env,
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("an option of another template is refused before traffic", async () => {
    const result = await run(["wp", "pdf", "12", "--template", "contract", "--toc"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--toc");
    expect(result.stderr).toContain("artefact");
  });

  test("unknown template, orientation or language values are refused before traffic", async () => {
    expect((await run(["wp", "pdf", "12", "--template", "poster"], env, {})).exitCode).toBe(1);
    expect((await run(["wp", "pdf", "12", "--page-orientation", "diagonal"], env, {})).exitCode).toBe(1);
    expect((await run(["wp", "pdf", "12", "--hyphenation", "german"], env, {})).exitCode).toBe(1);
    expect((await run(["wp", "pdf", "abc"], env, {})).exitCode).toBe(1);
  });

  test("--output - cannot be combined with --json", async () => {
    const result = await run(["wp", "pdf", "12", "--output", "-", "--json"], env, {});

    expect(result.exitCode).toBe(1);
  });

  // fixture: spec-example (get_work_package_pdf, 400 response)
  test("a 400 (template not enabled for the type) is USAGE_ERROR quoting the instance", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf?template=contract", method: "GET" })
      .reply(400, {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:InvalidQuery",
        message: "The template contract is not enabled for this type.",
      });

    const result = await run(
      ["wp", "pdf", "12", "--output", join(root, "c.pdf"), "--template", "contract"],
      env,
      {},
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("The template contract is not enabled for this type.");
  });

  test("a 404 on an existing work package is FEATURE_UNAVAILABLE", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });
    pool().intercept({ path: "/api/v3/work_packages/12", method: "GET" })
      .reply(200, { _type: "WorkPackage", id: 12, subject: "x", _links: {} });

    const result = await run(["wp", "pdf", "12", "--output", root, "--json"], env, {});

    expect(result.exitCode).toBe(9);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "FEATURE_UNAVAILABLE" } });
  });

  test("a 404 on a missing work package stays NOT_FOUND", async () => {
    pool().intercept({ path: "/api/v3/work_packages/99/pdf", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });
    pool().intercept({ path: "/api/v3/work_packages/99", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });

    const result = await run(["wp", "pdf", "99", "--output", root], env, {});

    expect(result.exitCode).toBe(4);
  });
});

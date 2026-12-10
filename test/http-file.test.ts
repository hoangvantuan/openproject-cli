import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, expect, test } from "vitest";

import { OpCliError } from "../src/core/errors.js";
import { apiGetFile, apiGetLocation, apiPostLocation } from "../src/core/http.js";
import { INSTANCE } from "./fixtures/metadata.js";

// The two HTTP helpers W1 commands need before any command uses them:
// apiGetFile for a generated download that names itself (`wp pdf`), and
// apiGetLocation for an endpoint that answers with a redirect the CLI
// must print, not follow (`wp file-link-url`).

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function installMockAgent(): MockAgent {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  return mockAgent;
}

async function failureOf(promise: Promise<unknown>): Promise<OpCliError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OpCliError) {
      return error;
    }
    throw error;
  }
  throw new Error("the request did not fail");
}

const PDF_PATH = "/api/v3/work_packages/5/pdf";

test("a file download returns its bytes, its server-given name, and its content type", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: PDF_PATH, method: "GET" })
    .reply(200, Buffer.from("%PDF-1.7"), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="Task-5.pdf"',
      },
    });

  const file = await apiGetFile(INSTANCE, "key", PDF_PATH);

  expect(Buffer.from(file.bytes).toString()).toBe("%PDF-1.7");
  expect(file.fileName).toBe("Task-5.pdf");
  expect(file.contentType).toBe("application/pdf");
});

test("the encoded filename* form wins over the plain filename", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: PDF_PATH, method: "GET" })
    .reply(200, Buffer.from("x"), {
      headers: {
        "content-disposition": "attachment; filename=\"uber.pdf\"; filename*=UTF-8''%C3%BCber%20plan.pdf",
      },
    });

  const file = await apiGetFile(INSTANCE, "key", PDF_PATH);

  expect(file.fileName).toBe("über plan.pdf");
});

test("a download without Content-Disposition names no file", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: PDF_PATH, method: "GET" })
    .reply(200, Buffer.from("x"));

  const file = await apiGetFile(INSTANCE, "key", PDF_PATH);

  expect(file.fileName).toBeUndefined();
});

test("a file download answering 404 is NOT_FOUND", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: PDF_PATH, method: "GET" })
    .reply(404, { _type: "Error" });

  const error = await failureOf(apiGetFile(INSTANCE, "key", PDF_PATH));

  expect(error.code).toBe("NOT_FOUND");
});

test("a refused file download quotes the server and keeps the status", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: `${PDF_PATH}?template=contract`, method: "GET" })
    .reply(400, {
      _type: "Error",
      errorIdentifier: "urn:openproject-org:api:v3:errors:InvalidQuery",
      message: "The template is not enabled for this type.",
    });

  const error = await failureOf(apiGetFile(INSTANCE, "key", `${PDF_PATH}?template=contract`));

  expect(error.code).toBe("API_ERROR");
  expect(error.message).toBe("OpenProject rejected the request: The template is not enabled for this type.");
  expect(error.details).toMatchObject({ status: 400 });
});

const OPEN_PATH = "/api/v3/file_links/7/open";

test("a redirect is reported by its Location and never followed", async () => {
  const mockAgent = installMockAgent();
  // No interceptor exists for the storage host: following the redirect
  // would fail the test under disableNetConnect.
  mockAgent.get(INSTANCE)
    .intercept({ path: OPEN_PATH, method: "GET" })
    .reply(303, "", { headers: { location: "https://storage.example.test/f/42" } });

  const location = await apiGetLocation(INSTANCE, "key", OPEN_PATH);

  expect(location).toBe("https://storage.example.test/f/42");
});

test("a relative Location resolves against the instance", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: OPEN_PATH, method: "GET" })
    .reply(302, "", { headers: { location: "/files/42" } });

  const location = await apiGetLocation(INSTANCE, "key", OPEN_PATH);

  expect(location).toBe(`${INSTANCE}/files/42`);
});

test("an answer that is not a redirect is an API_ERROR", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: OPEN_PATH, method: "GET" })
    .reply(200, { _type: "FileLink" });

  const error = await failureOf(apiGetLocation(INSTANCE, "key", OPEN_PATH));

  expect(error.code).toBe("API_ERROR");
});

test("a redirect read answering 404 is NOT_FOUND", async () => {
  const mockAgent = installMockAgent();
  mockAgent.get(INSTANCE)
    .intercept({ path: OPEN_PATH, method: "GET" })
    .reply(404, { _type: "Error" });

  const error = await failureOf(apiGetLocation(INSTANCE, "key", OPEN_PATH));

  expect(error.code).toBe("NOT_FOUND");
});

// apiPostLocation (W4 preparation slice) for a write answered with a
// redirect to the started work: `project copy` answers 302 to a job status.
const COPY_PATH = "/api/v3/projects/5/copy";

test("a POST answered with a redirect reports its Location and never follows it", async () => {
  const mockAgent = installMockAgent();
  const bodies: Array<string> = [];
  // fixture: spec-schema (create_project_copy): 302 with a job status Location
  mockAgent.get(INSTANCE)
    .intercept({ path: COPY_PATH, method: "POST" })
    .reply((call) => {
      bodies.push(String(call.body ?? ""));
      return { statusCode: 302, data: "", responseOptions: { headers: { location: "/api/v3/job_statuses/abc" } } };
    });

  const response = await apiPostLocation(INSTANCE, "key", COPY_PATH, { name: "Copy" });

  expect(bodies).toEqual([JSON.stringify({ name: "Copy" })]);
  expect(response.status).toBe(302);
  expect(response.location).toBe(`${INSTANCE}/api/v3/job_statuses/abc`);
});

test("a POST answered without a redirect is left to the caller, unretried", async () => {
  const mockAgent = installMockAgent();
  // One interceptor per answer: a retry would find none and fail.
  mockAgent.get(INSTANCE)
    .intercept({ path: COPY_PATH, method: "POST" })
    .reply(422, { _type: "Error", message: "Identifier has already been taken." });
  mockAgent.get(INSTANCE)
    .intercept({ path: COPY_PATH, method: "POST" })
    .reply(503, "");

  const refused = await apiPostLocation(INSTANCE, "key", COPY_PATH, {});
  const failed = await apiPostLocation(INSTANCE, "key", COPY_PATH, {});

  expect(refused).toEqual({
    status: 422,
    body: { _type: "Error", message: "Identifier has already been taken." },
  });
  expect(failed).toEqual({ status: 503, body: undefined });
});

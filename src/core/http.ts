import { constraintDetails, explanationOf, OpCliError, writeRefusal } from "./errors.js";
import type { RunEnvironment } from "../run.js";

export interface AuthenticatedUser {
  readonly id: number;
  readonly name: string;
  readonly login: string;
}

export async function authenticate(
  instanceUrl: string,
  apiKey: string,
): Promise<AuthenticatedUser> {
  const user = (await apiGet(
    instanceUrl,
    apiKey,
    "/api/v3/users/me",
  )) as AuthenticatedUser;
  return {
    id: user.id,
    name: user.name,
    login: user.login,
  };
}

// Reads may burn exactly one extra attempt on a transient 429/5xx; writes
// never retry (ADR-0002): a replayed create or update can duplicate data.
const READ_RETRY_DELAY_MS = 200;

// The per-attempt budget is a policy of the run environment, not a
// constant: OP_CLI_TIMEOUT_MS names a larger one for slow reads, and an
// unusable value is refused like a bad --limit instead of silently
// falling back.
const DEFAULT_TIMEOUT_MS = 10_000;

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new OpCliError(
      "USAGE_ERROR",
      `OP_CLI_TIMEOUT_MS "${raw}" is not a positive integer.`,
      "pass a whole number of milliseconds, 1 or more.",
    );
  }
  return Number(raw);
}

let timeoutMs = DEFAULT_TIMEOUT_MS;

/**
 * Derive the per-request timeout from the run environment. Called once
 * per run so every request of one session shares one budget.
 */
export function bindRequestTimeout(env: RunEnvironment): void {
  timeoutMs = parseTimeoutMs(env.OP_CLI_TIMEOUT_MS);
}

async function attempt(
  instanceUrl: string,
  apiKey: string,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  body?: unknown,
  accept = "application/hal+json",
  redirect: RequestRedirect = "follow",
): Promise<Response> {
  // A multipart upload carries its own boundary-bearing content type;
  // fetch only writes it when the caller leaves the header alone.
  const multipart = body instanceof FormData;
  // AbortSignal.timeout aborts with a TimeoutError reason. A budget
  // problem (too impatient) and a reachability problem (wrong URL)
  // share the NETWORK_ERROR code and exit 6 by contract; only the
  // wording and machine-readable details tell them apart.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(`${instanceUrl}${path}`, {
      headers: {
        accept,
        authorization: `Basic ${Buffer.from(`apikey:${apiKey}`).toString("base64")}`,
        // The API rejects non-JSON bodies with 415; without this header
        // fetch would label the body text/plain.
        ...((method === "POST" || method === "PATCH") && !multipart
          ? { "content-type": "application/json" }
          : {}),
      },
      signal,
      redirect,
      ...(method === "POST" || method === "PATCH"
        ? { method, body: multipart ? body : JSON.stringify(body) }
        : { method }),
    });
  } catch {
    if (signal.reason instanceof Error && signal.reason.name === "TimeoutError") {
      throw new OpCliError(
        "NETWORK_ERROR",
        `The request exceeded the ${timeoutMs} ms timeout.`,
        "raise OP_CLI_TIMEOUT_MS and try again.",
        { timedOut: true, timeoutMs },
      );
    }
    throw new OpCliError("NETWORK_ERROR");
  }
}

async function request(
  instanceUrl: string,
  apiKey: string,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  body?: unknown,
  accept?: string,
  redirect?: RequestRedirect,
): Promise<Response> {
  let response = await attempt(instanceUrl, apiKey, path, method, body, accept, redirect);
  if (method === "GET" && (response.status === 429 || response.status >= 500)) {
    // Promise.withResolvers needs ES2024 lib; the executor form stays.
    await new Promise<void>((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
    response = await attempt(instanceUrl, apiKey, path, method, body, accept, redirect);
  }

  if (response.status === 401) {
    throw new OpCliError("AUTH_FAILED");
  }
  if (response.status === 403) {
    throw permissionDenied(path, await bodyOf(response));
  }
  return response;
}

/**
 * A 403 names what was refused: the credentials work, the account lacks
 * a permission on this path. The query string is left out; it repeats
 * filters the caller already knows and buries the path.
 */
function permissionDenied(path: string, body: unknown): OpCliError {
  const bare = path.split("?")[0] ?? path;
  const explanation = explanationOf(body);
  return new OpCliError(
    "PERMISSION_DENIED",
    `OpenProject denied access to ${bare}`
      + (explanation === undefined ? "." : `: ${explanation}`),
    undefined,
    { status: 403, path: bare, ...constraintDetails(body) },
  );
}

async function send(
  instanceUrl: string,
  apiKey: string,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  body?: unknown,
): Promise<unknown> {
  const response = await request(instanceUrl, apiKey, path, method, body);
  if (response.status === 204) {
    return undefined;
  }
  if (response.status === 404) {
    throw new OpCliError("NOT_FOUND");
  }
  if (response.status < 500 && !response.ok) {
    // A client error carries OpenProject's own explanation, and waiting
    // will not change the answer: quote it instead of "try again later".
    throw writeRefusal("request", response.status, await bodyOf(response));
  }
  if (!response.ok) {
    throw new OpCliError("API_ERROR");
  }
  return await response.json();
}

/**
 * A write response left unmapped so the proof-carrying retry of ADR-0002
 * can inspect the status and body before the catalogue mapping happens.
 * The caller owns that mapping; only network failures (including timeouts),
 * authentication errors, and permission refusals throw here, because no
 * refresh can repair them.
 */
export interface RawWriteResponse {
  readonly status: number;
  readonly body: unknown | undefined;
}

async function bodyOf(response: Response): Promise<unknown | undefined> {
  const text = await response.text();
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {return text;
  }
}

export async function apiPostRaw(
  instanceUrl: string,
  apiKey: string,
  path: string,
  body: unknown,
): Promise<RawWriteResponse> {
  const response = await request(instanceUrl, apiKey, path, "POST", body);
  return { status: response.status, body: await bodyOf(response) };
}

export async function apiPatchRaw(
  instanceUrl: string,
  apiKey: string,
  path: string,
  body: unknown,
): Promise<RawWriteResponse> {
  const response = await request(instanceUrl, apiKey, path, "PATCH", body);
  return { status: response.status, body: await bodyOf(response) };
}

export async function apiDelete(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<unknown> {
  return send(instanceUrl, apiKey, path, "DELETE");
}

export async function apiDeleteRaw(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<RawWriteResponse> {
  const response = await request(instanceUrl, apiKey, path, "DELETE");
  return { status: response.status, body: await bodyOf(response) };
}

export async function apiGet(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<unknown> {
  return send(instanceUrl, apiKey, path, "GET");
}

export async function apiPost(
  instanceUrl: string,
  apiKey: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  return send(instanceUrl, apiKey, path, "POST", body);
}

export async function apiPatch(
  instanceUrl: string,
  apiKey: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  return send(instanceUrl, apiKey, path, "PATCH", body);
}

/**
 * The raw bytes of a file download. Redirects (external storage) are
 * followed by fetch; it drops the credentials on a cross-origin hop.
 */
export async function apiGetBytes(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<Uint8Array> {
  const response = await request(instanceUrl, apiKey, path, "GET", undefined, "*/*");
  if (response.status === 404) {
    throw new OpCliError("NOT_FOUND");
  }
  if (!response.ok) {
    throw new OpCliError("API_ERROR");
  }
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new OpCliError("NETWORK_ERROR");
  }
}

/** A downloaded file with what the server said about it. */
export interface DownloadedFile {
  readonly bytes: Uint8Array;
  /** From Content-Disposition; untrusted, never use it as a path as is. */
  readonly fileName?: string;
  readonly contentType?: string;
}

/**
 * The file name a Content-Disposition header gives: the RFC 5987
 * `filename*` form when present and decodable, else the plain one.
 */
function dispositionFileName(header: string | null): string | undefined {
  if (header === null) {
    return undefined;
  }
  const encoded = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (encoded?.[2] !== undefined) {
    try {
      return decodeURIComponent(encoded[2].trim());
    } catch {
      // A malformed encoding falls back to the plain form.
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const name = plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]?.trim();
  return name === undefined || name === "" ? undefined : name;
}

/**
 * A generated download that names itself (a work package PDF): the
 * bytes plus the server's file name and content type. 404 is NOT_FOUND;
 * another client error quotes OpenProject and keeps its status in the
 * details so the command can map it (a 400 for a bad option).
 */
export async function apiGetFile(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<DownloadedFile> {
  const response = await request(instanceUrl, apiKey, path, "GET", undefined, "*/*");
  if (response.status === 404) {
    throw new OpCliError("NOT_FOUND");
  }
  if (response.status < 500 && !response.ok) {
    const refusal = writeRefusal("request", response.status, await bodyOf(response));
    throw new OpCliError(refusal.code, refusal.message, refusal.hint, { ...refusal.details, status: response.status });
  }
  if (!response.ok) {
    throw new OpCliError("API_ERROR");
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new OpCliError("NETWORK_ERROR");
  }
  const fileName = dispositionFileName(response.headers.get("content-disposition"));
  const contentType = response.headers.get("content-type") ?? undefined;
  return {
    bytes,
    ...(fileName === undefined ? {} : { fileName }),
    ...(contentType === undefined ? {} : { contentType }),
  };
}

/**
 * The target of an endpoint that answers with a redirect (a file link's
 * open or download URL), as an absolute URL. The redirect is never
 * followed: the target is another system that needs its own login.
 */
export async function apiGetLocation(
  instanceUrl: string,
  apiKey: string,
  path: string,
): Promise<string> {
  const response = await request(instanceUrl, apiKey, path, "GET", undefined, undefined, "manual");
  if (response.status === 404) {
    throw new OpCliError("NOT_FOUND");
  }
  const location = response.headers.get("location");
  if (response.status < 300 || response.status >= 400 || location === null) {
    throw new OpCliError(
      "API_ERROR",
      `${path.split("?")[0] ?? path} answered ${String(response.status)} instead of a redirect.`,
    );
  }
  return new URL(location, `${instanceUrl}${path}`).toString();
}

/** A write answered with a redirect: the raw response plus where it points. */
export interface LocatedWriteResponse extends RawWriteResponse {
  /** The absolute URL of a 3xx `Location`; absent on any other answer. */
  readonly location?: string;
}

/**
 * A POST whose success is a redirect to the started work (`project copy`
 * answers 302 to a job status). The redirect is never followed, and like
 * every write the POST is never retried. The response stays unmapped, as
 * with apiPostRaw: the caller maps a status without `location` (writeOnce
 * or its own wording), so a 2xx without a redirect is the caller's call.
 */
export async function apiPostLocation(
  instanceUrl: string,
  apiKey: string,
  path: string,
  body: unknown,
): Promise<LocatedWriteResponse> {
  const response = await request(instanceUrl, apiKey, path, "POST", body, undefined, "manual");
  const location = response.headers.get("location");
  const redirected = response.status >= 300 && response.status < 400 && location !== null;
  return {
    status: response.status,
    body: await bodyOf(response),
    ...(redirected ? { location: new URL(location, `${instanceUrl}${path}`).toString() } : {}),
  };
}

/** A multipart/form-data POST; like every write it is never retried. */
export async function apiPostMultipartRaw(
  instanceUrl: string,
  apiKey: string,
  path: string,
  form: FormData,
): Promise<RawWriteResponse> {
  const response = await request(instanceUrl, apiKey, path, "POST", form);
  return { status: response.status, body: await bodyOf(response) };
}

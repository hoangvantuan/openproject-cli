export const ERROR_CATALOGUE = {
  USAGE_ERROR: {
    exitCode: 1,
    message: "Invalid command usage.",
    hint: "run op-cli --help.",
  },
  PROFILE_NOT_FOUND: {
    exitCode: 1,
    message: "No active profile.",
    hint: "run op-cli auth login.",
  },
  NOT_FOUND: {
    exitCode: 4,
    message: "Not found.",
    hint: "check the id; run op-cli meta refresh if names changed recently.",
  },
  API_ERROR: {
    exitCode: 2,
    message: "OpenProject request failed.",
    hint: "try again later.",
  },
  INTERNAL_ERROR: {
    exitCode: 2,
    message: "Unexpected failure.",
    hint: "retry or report the error.",
  },
  AUTH_FAILED: {
    exitCode: 3,
    message: "Authentication failed.",
    hint: "run op-cli auth login.",
  },
  // A 403: the credentials are fine, the account lacks a permission, so
  // logging in again cannot help.
  PERMISSION_DENIED: {
    exitCode: 8,
    message: "Permission denied.",
    hint: "ask an administrator for the missing permission, or use an account that has it.",
  },
  UNSUPPORTED_VERSION: {
    exitCode: 7,
    message: "The instance version is not supported.",
    hint: "OpenProject v13 with API v3 or newer is required.",
  },
  CONFLICT: {
    exitCode: 5,
    message: "The work package was modified while the update ran.",
    hint: "read the current values, merge them with your change, and repeat.",
  },
  NETWORK_ERROR: {
    exitCode: 6,
    message: "Could not reach the instance.",
    hint: "check the instance URL and try again.",
  },
  // A 404 on a collection root (ADR-0008): the instance lacks the
  // feature (older release, module disabled, no Enterprise token), so
  // checking the id cannot help. A 404 on one resource stays NOT_FOUND.
  FEATURE_UNAVAILABLE: {
    exitCode: 9,
    message: "The instance does not offer this feature.",
    hint: "enable the module in the project settings, or upgrade OpenProject.",
  },
  // A dangerous command without its confirmation flag (ADR-0007): nothing
  // was written; the message previews what the command would change.
  CONFIRMATION_REQUIRED: {
    exitCode: 10,
    message: "The command needs explicit confirmation.",
    hint: "repeat the command with --yes or --confirm, as its --help says.",
  },
} as const;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;

export class OpCliError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: number;
  readonly hint: string;
  /** Extra machine-readable facts merged into JSON error output. */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  // The code stays inside the closed catalogue; only the wording is
  // contextual, so scripts matching on codes keep their promise.
  constructor(code: ErrorCode, message?: string, hint?: string,
    details?: Readonly<Record<string, unknown>>) {
    const definition = ERROR_CATALOGUE[code];
    super(message ?? definition.message);
    this.name = "OpCliError";
    this.code = code;
    this.exitCode = definition.exitCode;
    this.hint = hint ?? definition.hint;
    this.details = details;
  }
}

/**
 * Refuse flags that exclude one another: each entry is the flag's spelling
 * when it was given and undefined when it was not. More than one given is
 * a USAGE_ERROR naming them, so a mutual-exclusion rule is one call and
 * one wording wherever it applies.
 */
export function refuseCombined(
  given: ReadonlyArray<string | undefined>,
  hint: string,
): void {
  const flags = given.filter((flag): flag is string => flag !== undefined);
  if (flags.length > 1) {
    throw new OpCliError("USAGE_ERROR", `${flags.join(" and ")} cannot be combined.`, hint);
  }
}

/** One violated constraint of a refusal; attribute is null when unnamed. */
export interface ConstraintError {
  readonly attribute: string | null;
  readonly message: string;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function topMessageOf(body: unknown): string | undefined {
  const message = recordOf(body)?.message;
  return typeof message === "string" ? message : undefined;
}

/**
 * The errors a MultipleErrors body embeds under `_embedded.errors`, each
 * with the attribute its `_embedded.details` names. An embedded message
 * that only repeats the top-level one is left out (the spec lets the
 * top-level message describe one of them). Undefined when none remain.
 */
export function constraintErrorsOf(body: unknown): ConstraintError[] | undefined {
  const embedded = recordOf(recordOf(body)?._embedded)?.errors;
  if (!Array.isArray(embedded)) {
    return undefined;
  }
  const top = topMessageOf(body);
  const errors: ConstraintError[] = [];
  for (const item of embedded) {
    const message = topMessageOf(item);
    if (message === undefined || message === top) {
      continue;
    }
    const attribute = recordOf(recordOf(recordOf(item)?._embedded)?.details)?.attribute;
    errors.push({ attribute: typeof attribute === "string" ? attribute : null, message });
  }
  return errors.length === 0 ? undefined : errors;
}

/**
 * OpenProject's own explanation of a refusal, when the body carries one:
 * the top-level message, then each embedded constraint error, prefixed
 * with its attribute when it names one.
 */
export function explanationOf(body: unknown): string | undefined {
  const parts = [
    topMessageOf(body),
    ...(constraintErrorsOf(body) ?? []).map((error) =>
      error.attribute === null ? error.message : `${error.attribute}: ${error.message}`),
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** The machine-readable list of a refusal's errors, for OpCliError details. */
export function constraintDetails(body: unknown): { errors: ConstraintError[] } | undefined {
  const errors = constraintErrorsOf(body);
  return errors === undefined ? undefined : { errors };
}

/**
 * The catalogue entry for a write the instance refused. A refusal is not
 * an outage: the same request will be refused the same way until the
 * values change, so it must not borrow the "try again later" hint that
 * belongs to an unreachable or overloaded instance. The one exception is
 * 429, where waiting is exactly the repair.
 */
export function writeRefusal(
  subject: string,
  status: number,
  body: unknown,
): OpCliError {
  const explanation = explanationOf(body);
  const message = `OpenProject rejected the ${subject}`
    + (explanation === undefined ? "." : `: ${explanation}`);
  const details = constraintDetails(body);
  if (status === 429) {
    return new OpCliError("API_ERROR", message, undefined, details);
  }
  return new OpCliError(
    "API_ERROR",
    message,
    "fix the rejected values and repeat the command.",
    details,
  );
}

/** How one kind of write words its refusals and its unknown outcomes. */
export interface WriteWording {
  /** The write as a noun: "create", "update", "upload", "comment". */
  readonly action: string;
  /** What is not known after a 5xx or an unfinished request. */
  readonly unknown: string;
  /** What to run before repeating the command. */
  readonly check: string;
}

/**
 * The catalogue entry for a write that did not succeed, shared by every
 * command that writes (ADR-0002): 404 is NOT_FOUND, a 5xx is the
 * unknown-state NETWORK_ERROR because the request may still have been
 * applied (never a retry that could write twice), and anything else is a
 * refusal that quotes the instance's own explanation.
 */
export function writeFailure(
  status: number,
  body: unknown,
  wording: WriteWording,
): OpCliError {
  if (status === 404) {
    return new OpCliError("NOT_FOUND");
  }
  if (status >= 500) {
    return new OpCliError(
      "NETWORK_ERROR",
      `the ${wording.action} failed with HTTP ${String(status)}; ${wording.unknown}.`,
      wording.check,
    );
  }
  return writeRefusal(wording.action, status, body);
}

/**
 * Runs a read and replaces a NOT_FOUND it throws with `missing()`, the
 * wording that names the record; any other failure passes through.
 * `missing` gets the original error, to keep its message and change
 * only the hint.
 */
export async function rewordNotFound<T>(
  read: () => Promise<T>,
  missing: (original: OpCliError) => OpCliError,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw missing(error);
    }
    throw error;
  }
}

/**
 * Runs a write whose request may never complete: timeouts and network
 * errors are never retried on writes, and exit 6 says the outcome is
 * unknown instead of inviting a duplicate.
 */
export async function unknownIfUnfinished<T>(
  attempt: () => Promise<T>,
  wording: WriteWording,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NETWORK_ERROR") {
      throw new OpCliError(
        "NETWORK_ERROR",
        `the ${wording.action} request did not complete; ${wording.unknown}.`,
        wording.check,
      );
    }
    throw error;
  }
}

/** The usual `WriteWording.unknown` after a write whose outcome is unknown. */
export const UNKNOWN_OUTCOME = "whether it was applied is unknown";

/**
 * A write sent once and never retried: a success gives its body, an
 * unfinished request or a 5xx is the unknown-outcome NETWORK_ERROR, and
 * any other status is writeFailure's error.
 */
export async function writeOnce(
  attempt: () => Promise<{ readonly status: number; readonly body: unknown }>,
  wording: WriteWording,
): Promise<unknown> {
  const response = await unknownIfUnfinished(attempt, wording);
  if (response.status < 400) {
    return response.body;
  }
  throw writeFailure(response.status, response.body, wording);
}

export function renderTextError(error: OpCliError): string {
  return `[${error.code}] ${error.message} Hint: ${error.hint}\n`;
}

export function renderJsonError(error: OpCliError): string {
  return `${JSON.stringify({
    error: {
      code: error.code,
      message: error.message,
      hint: error.hint,
      ...(error.details ?? {}),
    },
  })}\n`;
}


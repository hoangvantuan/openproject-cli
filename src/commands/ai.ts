import { Command } from "commander";

import {
  emitRows,
  requireKnownFields,
  type CollectionColumn,
  type ParsedOptions,
} from "../core/define.js";
import {
  OpCliError,
  refuseCombined,
  rewordNotFound,
  unknownIfUnfinished,
  writeFailure,
  writeOnce,
  type WriteWording,
} from "../core/errors.js";
import {
  featureUnavailable,
  requireFeature,
  requireFeatureBelow,
  type Feature,
} from "../core/feature.js";
import { flattenHalRecord, formattableRaw } from "../core/hal.js";
import { apiPostRaw } from "../core/http.js";
import { embeddedElements } from "../core/paginate.js";
import { liveSource, type GetPage } from "../context/principals.js";
import { resolveProjectRef } from "../context/projectref.js";
import { closestNames, isIdForm, resolveName } from "../context/resolve.js";
import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./runtime.js";

/** No `availableFeatures` key exists for it: only root 404s word it. */
const AI_ASSISTANT: Feature = {
  name: "AI text assistant",
  edition: "enterprise",
  setup: "an administrator enables it and connects an LLM provider",
};

const ACTIONS_COLLECTION = "/api/v3/ai_text_actions";
const RUNS_COLLECTION = "/api/v3/ai_text_transform_runs";

/** The spec's limit on the text a run works on. */
const MAX_CONTENT = 100_000;
const DEFAULT_TIMEOUT_SECONDS = 120;
/** Spec polling: start after 400 ms, +150 ms per poll, at most 1000 ms. */
const FIRST_POLL_MS = 400;
const POLL_STEP_MS = 150;
const MAX_POLL_MS = 1000;

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

/** The spec's meaning of an empty action list. */
const UNAVAILABLE_REASONS =
  "the AI assistant is not available here: the feature or its setting is off, or the instance has no LLM connection";

const ACTION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "LABEL", field: "label" },
  { title: "TEMPLATE", field: "injectsTypeTemplate" },
];

/** The fields of an AI run record; fixed, so --fields is checked up front. */
const RUN_FIELDS: ReadonlyArray<string> = ["id", "status", "text", "error", "reason", "seq"];

const NO_OPENPROJECT_CHANGE = "Writes nothing to OpenProject";
const LLM_WARNING = "sends the text to the instance's LLM provider, which may cost money";

type ContextOptions = ParsedOptions & {
  readonly wp?: string;
  readonly project?: string;
  readonly type?: string;
  readonly profile?: string;
  readonly json?: boolean;
  readonly fields?: string;
};

type RunOptions = ContextOptions & {
  readonly text?: string;
  readonly stdin?: boolean;
  readonly wait: boolean;
  readonly timeout?: string;
};

/** Where the actions are listed and what a run sends as its context. */
interface AiContext {
  /** The path the actions are listed from. */
  readonly path: string;
  /** Lists the actions offered in this context (feature errors worded). */
  readonly listActions: () => Promise<ReadonlyArray<unknown>>;
  /** The context half of the run payload. */
  readonly payload: Readonly<Record<string, number>>;
  /** Set for --wp: reads the work package (its NOT_FOUND worded). */
  readonly readWorkPackage?: () => Promise<unknown>;
  /** For messages: "", " for work package 5", " for type Task in project Demo". */
  readonly where: string;
}

/** --wp excludes --project/--type; --project and --type come together. */
function validateContext(options: ContextOptions, helpers: WpHelpers): void {
  refuseCombined(
    [
      options.wp === undefined ? undefined : "--wp",
      options.project === undefined && options.type === undefined
        ? undefined
        : options.project === undefined ? "--type" : "--project",
    ],
    "pass --wp for an existing work package, or --project with --type for a new one.",
  );
  if (options.wp !== undefined) {
    helpers.requireWpId(options.wp);
  }
  if (options.project !== undefined && options.type === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "--project needs --type: the actions depend on the type of the new work package.",
      "add --type <type>, or drop --project for the actions usable everywhere.",
    );
  }
  if (options.type !== undefined && options.project === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "--type needs --project: a type is enabled per project.",
      "add --project <name-or-id>.",
    );
  }
}

/**
 * The type enabled in the project, by id or exact name. Either form that
 * names no enabled type is NOT_FOUND (a project enables its own types;
 * type names are unique, so no name is ambiguous).
 */
async function resolveProjectType(
  getPage: GetPage,
  project: { readonly id: number; readonly name: string },
  raw: string,
): Promise<{ readonly id: number; readonly name: string }> {
  const types = embeddedElements<{ readonly id?: unknown; readonly name?: unknown }>(
    await getPage(`/api/v3/projects/${String(project.id)}/types`),
  ).map((element) => ({ id: Number(element.id), name: String(element.name) }));
  const hit = (isIdForm(raw) ? types.find((type) => String(type.id) === raw) : undefined)
    ?? types.find((type) => type.name === raw);
  if (hit !== undefined) {
    return hit;
  }
  const enabled = types.length === 0
    ? " It enables no type."
    : ` Enabled types, closest first: ${closestNames(raw, types.map((type) => type.name))}.`;
  throw new OpCliError(
    "NOT_FOUND",
    `type ${raw} is not enabled in project ${project.name}.${enabled}`,
    `pass the exact name (case counts) or the id; op-cli project types ${String(project.id)} shows them.`,
  );
}

async function contextOf(
  getPage: GetPage,
  options: ContextOptions,
  helpers: WpHelpers,
): Promise<AiContext> {
  if (options.wp !== undefined) {
    const wp = options.wp;
    const path = `/api/v3/work_packages/${wp}/ai_text_actions`;
    const readWorkPackage = (): Promise<unknown> => rewordNotFound(
      () => getPage(`/api/v3/work_packages/${wp}`),
      () => helpers.wpNotFound(wp),
    );
    return {
      path,
      listActions: async () => embeddedElements(
        await requireFeatureBelow(AI_ASSISTANT, path, readWorkPackage, () => getPage(path)),
      ),
      payload: { workPackageId: Number(wp) },
      readWorkPackage,
      where: ` for work package ${wp}`,
    };
  }
  if (options.project !== undefined && options.type !== undefined) {
    const project = await resolveProjectRef(getPage, options.project);
    const type = await resolveProjectType(getPage, project, options.type);
    const path = `/api/v3/projects/${String(project.id)}/ai_text_actions?typeId=${String(type.id)}`;
    return {
      path,
      // The type was checked above (an unknown typeId would 404 too); a 404
      // re-reads the project, so one deleted meanwhile stays NOT_FOUND.
      listActions: async () => embeddedElements(
        await requireFeatureBelow(
          AI_ASSISTANT,
          path,
          () => resolveProjectRef(getPage, String(project.id)),
          () => getPage(path),
        ),
      ),
      payload: { projectId: project.id, typeId: type.id },
      where: ` for type ${type.name} in project ${project.name}`,
    };
  }
  return {
    path: ACTIONS_COLLECTION,
    listActions: async () => embeddedElements(
      await requireFeature(AI_ASSISTANT, ACTIONS_COLLECTION, () => getPage(ACTIONS_COLLECTION)),
    ),
    payload: {},
    where: "",
  };
}

/** Flat action rows, ordered by position as the web UI shows them. */
function actionRows(elements: ReadonlyArray<unknown>): Array<Record<string, unknown>> {
  return elements
    .map((element) => flattenHalRecord(element))
    .sort((a, b) => Number(a.position) - Number(b.position));
}

/** The action by id or exact label among those offered in the context. */
async function resolveAction(
  raw: string,
  rows: ReadonlyArray<Record<string, unknown>>,
  context: AiContext,
): Promise<number> {
  const hint = `pass the exact label (case counts) or the id; op-cli ai actions shows them.`;
  if (isIdForm(raw)) {
    if (!rows.some((row) => String(row.id) === raw)) {
      throw new OpCliError(
        "USAGE_ERROR",
        `AI text action ${raw} is not offered${context.where}. Offered: `
          + `${rows.map((row) => `${String(row.id)} (${String(row.label)})`).join(", ")}.`,
        hint,
      );
    }
    return Number(raw);
  }
  return resolveName(raw, liveSource(
    "AI text action",
    () => Promise.resolve(rows.map((row) => ({
      name: String(row.label),
      owner: "AI text action",
      value: Number(row.id),
    }))),
    hint,
  ));
}

/** A run id: a UUID string, so it is only checked for being usable in a path. */
function requireRunId(raw: string): void {
  if (raw.trim() === "" || raw.includes("/")) {
    throw new OpCliError(
      "USAGE_ERROR",
      `AI run "${raw}" is not a run id.`,
      "pass the id op-cli ai run printed (a UUID).",
    );
  }
}

function runPath(id: string): string {
  return `${RUNS_COLLECTION}/${encodeURIComponent(id)}`;
}

function runNotFound(id: string): OpCliError {
  return new OpCliError(
    "NOT_FOUND",
    `AI run ${id} was not found.`,
    "runs are private to the user who started them and are deleted after a while; check the id.",
  );
}

/** The text a run works on: not blank, at most 100 000 characters (spec). */
function requireContent(text: string, source: string): string {
  if (text.trim() === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      `${source} is blank; an AI run needs text to work on.`,
      "pass the text with --text or --stdin.",
    );
  }
  const length = [...text].length;
  if (length > MAX_CONTENT) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${source} has ${String(length)} characters; an AI run takes at most ${String(MAX_CONTENT)}.`,
      "shorten the text and repeat the command.",
    );
  }
  return text;
}

function parseTimeout(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_TIMEOUT_SECONDS * 1000;
  }
  if (!/^\d+$/.test(raw) || Number(raw) === 0) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--timeout "${raw}" is not a whole number of seconds above 0.`,
      `pass seconds, e.g. --timeout 60 (default ${String(DEFAULT_TIMEOUT_SECONDS)}).`,
    );
  }
  return Number(raw) * 1000;
}

interface RunEvent {
  readonly seq?: unknown;
  readonly kind?: unknown;
  readonly payload?: {
    readonly text?: unknown;
    readonly message?: unknown;
    readonly reason?: unknown;
  };
}

/** What a client knows about a run after reading its events so far. */
interface RunState {
  id: string;
  status: string;
  text: string | null;
  error: string | null;
  reason: string | null;
  seq: number;
}

function newState(id: string, after = 0): RunState {
  return { id, status: "queued", text: null, error: null, reason: null, seq: after };
}

/**
 * Folds one run response into the state: its status, the highest `seq`
 * (the next cursor), the `completed` text (never the joined deltas, per
 * the spec) and an `error` event's message and reason.
 */
function absorb(state: RunState, body: unknown): void {
  const run = body as { readonly id?: unknown; readonly status?: unknown; readonly events?: unknown };
  if (typeof run.id === "string") {
    state.id = run.id;
  }
  if (typeof run.status === "string") {
    state.status = run.status;
  }
  const events = Array.isArray(run.events) ? run.events as ReadonlyArray<RunEvent> : [];
  for (const event of events) {
    if (typeof event.seq === "number" && event.seq > state.seq) {
      state.seq = event.seq;
    }
    if (event.kind === "completed" && typeof event.payload?.text === "string") {
      state.text = event.payload.text;
    }
    if (event.kind === "error") {
      state.error = typeof event.payload?.message === "string" ? event.payload.message : null;
      state.reason = typeof event.payload?.reason === "string" ? event.payload.reason : null;
    }
  }
}

function recordOf(state: RunState): Record<string, unknown> {
  return { ...state };
}

/** A failed run as an error: not_available is the missing feature. */
function failureOf(state: RunState): OpCliError {
  const details = { run: state.id, ...(state.reason === null ? {} : { reason: state.reason }) };
  if (state.reason === "not_available") {
    return featureUnavailable(
      AI_ASSISTANT,
      runPath(state.id),
      undefined,
      `AI run ${state.id} failed: ${(state.error ?? "the AI assistant is not available").replace(/\.$/, "")}`,
      details,
    );
  }
  return new OpCliError(
    "API_ERROR",
    `AI run ${state.id} failed${state.error === null ? "." : `: ${state.error}`}`,
    "nothing in OpenProject changed; repeat the command, or try a shorter text.",
    details,
  );
}

function runWording(): WriteWording {
  return {
    action: "AI run",
    unknown: "whether the run started is unknown",
    check: "nothing in OpenProject changed; repeat the command to start a new run.",
  };
}

/**
 * The refusal of a run start. The 422 reasons feature_disabled and
 * llm_unavailable are the missing feature; every reason is kept in the
 * error details.
 */
function startRefusal(status: number, body: unknown): OpCliError {
  const reason = (body as { _embedded?: { details?: { reason?: unknown } } } | undefined)
    ?._embedded?.details?.reason;
  if (status === 422 && (reason === "llm_unavailable" || reason === "feature_disabled")) {
    return featureUnavailable(
      AI_ASSISTANT,
      RUNS_COLLECTION,
      status,
      `${RUNS_COLLECTION} answered 422 (${reason})`,
      { reason },
    );
  }
  const error = writeFailure(status, body, runWording());
  return typeof reason === "string"
    ? new OpCliError(error.code, error.message, error.hint, { ...error.details, reason })
    : error;
}

/** --json or --fields: the record; otherwise the human text. */
function emitRun(
  runtime: Pick<GroupRuntime, "write">,
  helpers: WpHelpers,
  options: ContextOptions,
  state: RunState,
  human: string,
): void {
  if (options.json === true || options.fields !== undefined) {
    helpers.renderRecord(runtime, options, recordOf(state));
    return;
  }
  runtime.write(human);
}

function withNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * #113 `op-cli ai actions|run|run-get|run-cancel`, the AI text assistant
 * (Enterprise only). A run changes nothing in OpenProject; it sends the
 * text to the instance's LLM provider and polls for the result.
 */
export const registerAiGroup: GroupRegistrar = (program, runtime, helpers) => {
  const ai = new Command("ai")
    .description("Run the instance's AI text actions on a text (Enterprise only)");

  /** The profile opens without --project: only an explicit one scopes. */
  const connect = async (options: ContextOptions): Promise<{
    readonly getPage: GetPage;
    readonly instanceUrl: string;
    readonly apiKey: string;
  }> => {
    // Only an explicit --project scopes a lookup here (contextOf resolves
    // it); the profile's default project never counts.
    const { profile, getPage } = await helpers.openConnection(runtime, {
      ...(options.json === undefined ? {} : { json: options.json }),
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    });
    return { getPage, instanceUrl: profile.instanceUrl, apiKey: profile.apiKey };
  };

  const contextFlags = (command: Command): Command => command
    .option("--wp <id>", "the actions for this work package's description (its type decides)")
    .option("--project <name-or-id>", "with --type: the actions for a new work package of that type in this project")
    .option("--type <type>", "with --project: the type of the new work package, by name or id");

  contextFlags(
    ai
      .command("actions")
      .description(
        "List the AI text actions the instance offers, everywhere or for one work package "
          + "or one project and type (Enterprise only)",
      ),
  )
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (options: ContextOptions) => {
      runtime.setJsonMode(options.json === true);
      requireKnownFields(options.fields, ACTION_COLUMNS.map((column) => column.field));
      validateContext(options, helpers);
      const { getPage } = await connect(options);
      const context = await contextOf(getPage, options, helpers);
      const rows = actionRows(await context.listActions());
      emitRows(runtime, ACTION_COLUMNS, rows, options);
      if (rows.length === 0) {
        runtime.writeErr(`No AI text action is offered${context.where}: ${UNAVAILABLE_REASONS}.\n`);
      }
    });

  contextFlags(
    ai
      .command("run")
      .description(
        "Run one AI text action on a text and print the result. "
          + `It ${LLM_WARNING}. ${NO_OPENPROJECT_CHANGE}: `
          + "apply the result with op-cli wp update --description (Enterprise only)",
      )
      .argument("<action>", "AI text action, by id or exact label (op-cli ai actions lists them)"),
  )
    .option("--text <text>", "the text to work on")
    .option("--stdin", "read the text to work on from stdin")
    .option("--no-wait", "print the queued run and return; op-cli ai run-get reads it later")
    .option("--timeout <seconds>", `stop waiting after this many seconds (default ${String(DEFAULT_TIMEOUT_SECONDS)}); the run goes on`)
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (reference: string, options: RunOptions) => {
      runtime.setJsonMode(options.json === true);
      requireKnownFields(options.fields, RUN_FIELDS);
      refuseCombined(
        [options.text === undefined ? undefined : "--text", options.stdin === true ? "--stdin" : undefined],
        "pass the text one way: --text or --stdin.",
      );
      validateContext(options, helpers);
      const timeoutMs = parseTimeout(options.timeout);
      if (options.text === undefined && options.stdin !== true && options.wp === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "ai run needs a text to work on.",
          "pass --text <text> or --stdin, or --wp <id> to use the work package's description.",
        );
      }
      // run() always sets it; only a derived runtime could lack it.
      const sleep = runtime.sleep;
      if (sleep === undefined) {
        throw new OpCliError("INTERNAL_ERROR");
      }
      let content: string | undefined;
      if (options.text !== undefined) {
        content = requireContent(options.text, "--text");
      } else if (options.stdin === true) {
        const readStdin = runtime.readStdin;
        if (readStdin === undefined) {
          throw new OpCliError(
            "USAGE_ERROR",
            "stdin is not readable in this environment.",
            "pass the text with --text instead.",
          );
        }
        content = requireContent(await readStdin(), "stdin");
      }

      const { getPage, instanceUrl, apiKey } = await connect(options);
      const context = await contextOf(getPage, options, helpers);
      const rows = actionRows(await context.listActions());
      if (rows.length === 0) {
        throw featureUnavailable(
          AI_ASSISTANT,
          context.path,
          undefined,
          `no AI text action is offered${context.where}; ${UNAVAILABLE_REASONS}`,
        );
      }
      const actionId = await resolveAction(reference, rows, context);
      if (content === undefined && context.readWorkPackage !== undefined) {
        const workPackage = await context.readWorkPackage() as { readonly description?: unknown };
        content = requireContent(
          formattableRaw(workPackage.description) ?? "",
          `the description of work package ${options.wp ?? ""}`,
        );
      }

      const response = await unknownIfUnfinished(
        () => apiPostRaw(instanceUrl, apiKey, RUNS_COLLECTION, {
          actionId,
          content,
          ...context.payload,
        }),
        runWording(),
      );
      if (response.status >= 400) {
        throw startRefusal(response.status, response.body);
      }
      const state = newState("");
      absorb(state, response.body);
      const id = state.id;
      if (!options.wait) {
        emitRun(runtime, helpers, options, state, `AI run ${id} is ${state.status}.\n`);
        runtime.writeErr(`op-cli ai run-get ${id} reads its result.\n`);
        return;
      }

      let interval = FIRST_POLL_MS;
      let waited = 0;
      while (!TERMINAL.has(state.status) && waited + interval <= timeoutMs) {
        await sleep(interval);
        waited += interval;
        try {
          absorb(state, await getPage(`${runPath(id)}?after=${String(state.seq)}`));
        } catch (error) {
          if (error instanceof OpCliError) {
            throw new OpCliError(
              error.code,
              error.message,
              `run ${id} was started; op-cli ai run-get ${id} reads its result.`,
              error.details,
            );
          }
          throw error;
        }
        interval = Math.min(interval + POLL_STEP_MS, MAX_POLL_MS);
      }

      if (!TERMINAL.has(state.status)) {
        emitRun(runtime, helpers, options, state, `AI run ${id} is ${state.status}.\n`);
        runtime.writeErr(
          `AI run ${id} is still ${state.status} after ${String(timeoutMs / 1000)} s; `
            + `op-cli ai run-get ${id} reads its result.\n`,
        );
        return;
      }
      if (state.status === "failed") {
        throw failureOf(state);
      }
      if (state.status === "cancelled") {
        emitRun(runtime, helpers, options, state, `AI run ${id} was cancelled.\n`);
        return;
      }
      if (state.text === null) {
        throw new OpCliError(
          "API_ERROR",
          `AI run ${id} succeeded without its completed text.`,
          `op-cli ai run-get ${id} shows every event of the run.`,
          { run: id },
        );
      }
      emitRun(runtime, helpers, options, state, withNewline(state.text));
    });

  ai
    .command("run-get")
    .description("Show one of your AI runs: its status and, once it succeeded, its text (Enterprise only)")
    .argument("<run>", "AI run id, as op-cli ai run printed it")
    .option("--after <seq>", "only read the events after this sequence number (default 0, all)")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (reference: string, options: ContextOptions & { readonly after?: string }) => {
      runtime.setJsonMode(options.json === true);
      requireKnownFields(options.fields, RUN_FIELDS);
      requireRunId(reference);
      if (options.after !== undefined && !/^\d+$/.test(options.after)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--after "${options.after}" is not a non-negative whole number.`,
          "pass the highest seq already read, e.g. --after 3; 0 reads every event.",
        );
      }
      const { getPage } = await connect(options);
      const after = options.after === undefined ? 0 : Number(options.after);
      const path = options.after === undefined ? runPath(reference) : `${runPath(reference)}?after=${String(after)}`;
      const body = await rewordNotFound(() => getPage(path), () => runNotFound(reference));
      const state = newState(reference, after);
      absorb(state, body);
      const lines = [`AI run ${state.id}: ${state.status}`];
      if (state.text !== null) {
        lines.push(state.text);
      }
      if (state.error !== null) {
        lines.push(`error: ${state.error}${state.reason === null ? "" : ` (${state.reason})`}`);
      }
      emitRun(runtime, helpers, options, state, withNewline(lines.join("\n")));
    });

  ai
    .command("run-cancel")
    .description(
      "Ask OpenProject to stop one of your AI runs; a finished run stays as it is (Enterprise only)",
    )
    .argument("<run>", "AI run id, as op-cli ai run printed it")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (reference: string, options: ContextOptions) => {
      requireRunId(reference);
      const { instanceUrl, apiKey } = await connect(options);
      // The spec requires the JSON content type on this bodiless POST;
      // apiPostRaw sends it, and an undefined body sends no bytes.
      await rewordNotFound(
        () => writeOnce(
          () => apiPostRaw(instanceUrl, apiKey, `${runPath(reference)}/cancel`, undefined),
          {
            action: "cancel",
            unknown: "whether the cancel was recorded is unknown",
            check: `run op-cli ai run-get ${reference} to see the run's status.`,
          },
        ),
        () => runNotFound(reference),
      );
      runtime.write(`Cancel of AI run ${reference} was requested; op-cli ai run-get ${reference} shows its status.\n`);
    });

  program.addCommand(ai.copyInheritedSettings(program));
};

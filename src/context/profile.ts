import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RunEnvironment } from "../run.js";
import { requireConfirmation } from "../core/confirm.js";
import { OpCliError } from "../core/errors.js";
import { isIdForm } from "./resolve.js";
import { resolveProjectOverride } from "./projectref.js";

export const LOGIN_PROFILE = "default";

interface StoredConfig {
  readonly default_profile?: string;
  readonly active_profile?: string;
  readonly profiles: Readonly<Record<string, StoredProfileEntry>>;
}

interface StoredProfileEntry {
  readonly url: string;
  readonly project?: number;
}

interface StoredCredentials {
  [profile: string]: { readonly api_key: string };
}

interface StoredState {
  readonly config: StoredConfig;
  readonly credentials: StoredCredentials;
}

export interface ActiveProfile {
  readonly name: string;
  readonly instanceUrl: string;
  readonly apiKey: string;
  readonly project: number | undefined;
}

export interface ProfileSummary {
  readonly name: string;
  readonly instanceUrl: string;
  readonly project: number | undefined;
  /** Whether credentials are stored for the profile (#75). */
  readonly loggedIn: boolean;
}

export interface ProfileListResult {
  readonly activeName: string | undefined;
  readonly profiles: readonly ProfileSummary[];
}

/**
 * The directory profiles live in, when one can be located at all:
 * OP_CLI_CONFIG_DIR wins, then ~/.config/op-cli. Optional features
 * (the update notice cache) use this to silence themselves when no
 * directory exists; writes go through writableConfigDirectory instead.
 */
export function configDirectory(env: RunEnvironment): string | undefined {
  return env.OP_CLI_CONFIG_DIR
    ?? (env.HOME !== undefined ? join(env.HOME, ".config", "op-cli") : undefined);
}

function writableConfigDirectory(env: RunEnvironment): string {
  const directory = configDirectory(env);
  if (directory === undefined) {
    throw new OpCliError("USAGE_ERROR");
  }
  return directory;
}

async function readStored(env: RunEnvironment): Promise<StoredState | undefined> {
  const directory =
    env.OP_CLI_CONFIG_DIR ??
    (env.HOME !== undefined ? join(env.HOME, ".config", "op-cli") : undefined);
  if (directory === undefined) {
    return undefined;
  }
  try {
    const config = JSON.parse(
      await readFile(join(directory, "config.json"), "utf8"),
    ) as StoredConfig;
    let credentials: StoredCredentials = {};
    try {
      credentials = JSON.parse(
        await readFile(join(directory, "credentials.json"), "utf8"),
      ) as StoredCredentials;
    } catch {
      // Credentials are optional when only the profile identity is needed,
      // e.g. --version reading cached metadata without an API key.
    }
    // `profiles` is required by the type but comes straight from JSON, so a
    // config file that parses without it would otherwise reach every caller
    // as a missing map. Normalising here keeps the guards downstream simple.
    return {
      config: { ...config, profiles: config.profiles ?? {} },
      credentials,
    };
  } catch {
    return undefined;
  }
}

async function writeStored(
  env: RunEnvironment,
  parts: {
    readonly config?: StoredConfig;
    readonly credentials?: StoredCredentials;
  },
): Promise<void> {
  const directory = writableConfigDirectory(env);
  await mkdir(directory, { recursive: true });

  if (parts.config) {
    await writeFile(
      join(directory, "config.json"),
      `${JSON.stringify(parts.config, null, 2)}\n`,
    );
  }
  if (!parts.credentials) {
    return;
  }
  const credentialsPath = join(directory, "credentials.json");
  await writeFile(credentialsPath, `${JSON.stringify(parts.credentials, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(credentialsPath, 0o600);
}

export async function saveProfile(
  env: RunEnvironment,
  instanceUrl: string,
  apiKey: string,
  name: string = LOGIN_PROFILE,
  project?: number,
): Promise<void> {
  const state = await readStored(env);
  const profiles: Record<string, StoredProfileEntry> = {
    ...state?.config.profiles,
    [name]:
      project === undefined
        ? { url: instanceUrl }
        : { url: instanceUrl, project },
  };
  const credentials: StoredCredentials = {
    ...state?.credentials,
    [name]: { api_key: apiKey },
  };

  const config: {
    default_profile?: string;
    active_profile?: string;
    profiles: Record<string, StoredProfileEntry>;
  } = { profiles };
  // Only the first login ever claims default+active; logging into another
  // profile merges alongside instead of stealing the selection.
  config.default_profile =
    state?.config.default_profile ?? name;
  config.active_profile = state?.config.active_profile ?? name;

  await writeStored(env, { config, credentials });
}

function storedSelectedName(state: StoredState): string | undefined {
  const { config } = state;
  if (config.active_profile && config.profiles[config.active_profile]) {
    return config.active_profile;
  }
  if (config.default_profile && config.profiles[config.default_profile]) {
    return config.default_profile;
  }
  return undefined;
}

export async function listProfiles(env: RunEnvironment): Promise<ProfileListResult> {
  const state = await readStored(env);
  if (!state) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  const profiles = Object.entries(state.config.profiles ?? {}).map(
    ([name, entry]): ProfileSummary => ({
      name,
      instanceUrl: entry.url.replace(/\/+$/, ""),
      project: entry.project,
      loggedIn: Boolean(state.credentials[name]?.api_key),
    }),
  );
  return { activeName: storedSelectedName(state), profiles };
}

export async function setActiveProfile(
  env: RunEnvironment,
  name: string,
  options: { readonly project?: number | undefined } = {},
): Promise<void> {
  const state = await readStored(env);
  if (!state || !state.config.profiles[name]) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  const profiles: Record<string, StoredProfileEntry> = {
    ...state.config.profiles,
  };
  const entry = state.config.profiles[name];
  if (options.project !== undefined && entry !== undefined) {
    profiles[name] = { ...entry, project: options.project };
  }
  const config: {
    default_profile?: string;
    active_profile?: string;
    profiles: Readonly<Record<string, StoredProfileEntry>>;
  } = { active_profile: name, profiles };
  if (state.config.default_profile !== undefined) {
    config.default_profile = state.config.default_profile;
  }
  await writeStored(env, { config });
}

export async function requireStoredName(env: RunEnvironment): Promise<string> {
  const state = await readStored(env);
  const name = state ? storedSelectedName(state) : undefined;
  if (!name) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  return name;
}

/**
 * Drops a profile's stored credentials and keeps its entry, so the profile
 * stays listed (as not logged in) and stays selected if it was. Returns
 * whether it is the selected profile, which then cannot authenticate.
 */
export async function logoutProfile(
  env: RunEnvironment,
  name: string,
): Promise<{ readonly stillActive: boolean }> {
  const state = await readStored(env);
  if (!state || !(state.config.profiles[name] || state.credentials[name])) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  const credentials: StoredCredentials = { ...state.credentials };
  delete credentials[name];

  await writeStored(env, { credentials });
  return { stillActive: storedSelectedName(state) === name };
}

export interface ProfileRemoval {
  /** Whether the removed profile was the selected one. */
  readonly wasActive: boolean;
  /** The profile selected after the removal, if any. */
  readonly activeNow: string | undefined;
  /** How many profiles are left. */
  readonly remaining: number;
}

/**
 * Deletes a profile's entry and credentials (#75). The selected profile is
 * refused while others remain unless `yes`, since commands would silently
 * fall back to another instance; removing it clears the selection, and the
 * default as well when it named the same profile.
 */
export async function removeStoredProfile(
  env: RunEnvironment,
  name: string,
  flags: { readonly yes?: boolean },
): Promise<ProfileRemoval> {
  const state = await readStored(env);
  if (!state || !(state.config.profiles[name] || state.credentials[name])) {
    throw new OpCliError(
      "PROFILE_NOT_FOUND",
      `Profile ${JSON.stringify(name)} does not exist.`,
      "run op-cli auth list.",
    );
  }
  const profiles: Record<string, StoredProfileEntry> = { ...state.config.profiles };
  delete profiles[name];
  const others = Object.keys(profiles);
  const wasActive = storedSelectedName(state) === name;
  if (wasActive && others.length > 0) {
    requireConfirmation(flags, {
      command: "auth remove",
      tier: "yes",
      target: `the active profile ${name}`,
      preview: `Other profiles remain: ${others.join(", ")}.`,
    });
  }

  const config: {
    default_profile?: string;
    active_profile?: string;
    profiles: Record<string, StoredProfileEntry>;
  } = { profiles };
  const { default_profile: defaultName, active_profile: activeName } = state.config;
  if (defaultName !== undefined && defaultName !== name) {
    config.default_profile = defaultName;
  }
  if (activeName !== undefined && activeName !== name) {
    config.active_profile = activeName;
  }
  const credentials: StoredCredentials = { ...state.credentials };
  delete credentials[name];

  await writeStored(env, { config, credentials });
  return {
    wasActive,
    activeNow: storedSelectedName({ config, credentials }),
    remaining: others.length,
  };
}

export const ENV_PROFILE_NAME = "env";

function firstDefined<T extends string | number>(
  ...values: Array<T | undefined>
): T | undefined {
  for (const value of values) {
    if (value) {
      return value;
    }
  }
  return undefined;
}

export function parseOptionalId(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new OpCliError("USAGE_ERROR");
  }
  return value;
}

/**
 * The parsed `--project` value: digit forms validate as ids through
 * parseOptionalId above, anything else stays a string for the instance
 * to resolve by identifier or name (#34).
 */
export function parseProjectOverride(
  raw: number | string | undefined,
): number | string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (typeof raw === "number") {
    return raw;
  }
  return isIdForm(raw) ? parseOptionalId(raw) : raw;
}

export interface ContextOverrides {
  readonly profile?: string | undefined;
  readonly project?: number | string | undefined;
}

export async function resolveProfile(
  env: RunEnvironment,
  overrides: ContextOverrides = {},
): Promise<ActiveProfile> {
  const state = await readStored(env);
  const explicitName = firstDefined(overrides.profile, env.OP_CLI_PROFILE);
  // A named profile has to exist, whether or not a config file was ever
  // written: environment variables alone form an implicit *unnamed* profile,
  // so no name can select it. Falling through here would run the named
  // command against the environment instance and report it as healthy.
  if (explicitName !== undefined && !state?.config.profiles[explicitName]) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  const storedName = state ? storedSelectedName(state) : undefined;
  const name = explicitName ?? storedName;
  const entry = name !== undefined ? state?.config.profiles[name] : undefined;
  const secret =
    name !== undefined ? state?.credentials[name]?.api_key : undefined;

  // An explicit --profile flag sits at the top of the documented order: the
  // named entry's own URL and key beat the environment for this command.
  // OP_CLI_PROFILE stays in the environment tier: environment first, then the
  // selected entry's stored values (#20).
  const flagCarriesValues = overrides.profile !== undefined;
  const instanceUrl = (
    flagCarriesValues
      ? firstDefined(entry?.url, env.OPENPROJECT_URL)
      : firstDefined(env.OPENPROJECT_URL, entry?.url)
  )?.replace(/\/+$/, "");
  const apiKey = flagCarriesValues
    ? firstDefined(secret, env.OPENPROJECT_API_KEY)
    : firstDefined(env.OPENPROJECT_API_KEY, secret);
  if (!instanceUrl) {
    throw new OpCliError("PROFILE_NOT_FOUND");
  }
  if (!apiKey) {
    // A selected profile without a key is a logged-out one (#75): name it
    // and point at the two ways out instead of a bare re-login.
    if (entry !== undefined && name !== undefined) {
      throw new OpCliError(
        "AUTH_FAILED",
        `Profile ${JSON.stringify(name)} has no stored credentials.`,
        `run op-cli auth use <profile> to switch, or op-cli auth login --profile ${name}.`,
      );
    }
    throw new OpCliError("AUTH_FAILED");
  }

  // Claim the profile name only when its own values were actually used; a run
  // served by the environment renders as the environment profile so it can
  // never contradict what auth list shows for that name.
  const claimsProfile =
    entry !== undefined &&
    name !== undefined &&
    instanceUrl === entry.url.replace(/\/+$/, "") &&
    apiKey === secret;
  // A project named on the flag or in OP_CLI_PROJECT resolves against
  // the instance before the profile is handed on, so every consumer
  // sees a numeric id; numeric overrides keep the no-traffic fast path.
  const override = firstDefined(
    parseProjectOverride(overrides.project),
    parseProjectOverride(env.OP_CLI_PROJECT),
  );
  const project = typeof override === "string"
    ? await resolveProjectOverride(instanceUrl, apiKey, override)
    : (override ?? entry?.project);
  return {
    name: claimsProfile ? name : ENV_PROFILE_NAME,
    instanceUrl,
    apiKey,
    project,
  };
}

export interface ProfilePeek {
  readonly name: string;
  readonly instanceUrl: string;
}

// Resolves the active profile identity without requiring credentials, for
// read-only commands such as --version that must run without an API key.
export async function peekActiveProfile(
  env: RunEnvironment,
): Promise<ProfilePeek | undefined> {
  const state = await readStored(env);
  const explicitName = env.OP_CLI_PROFILE;
  const storedName = state ? storedSelectedName(state) : undefined;
  const name = explicitName ?? storedName;
  const entry = name !== undefined ? state?.config.profiles[name] : undefined;
  const instanceUrl = firstDefined(
    env.OPENPROJECT_URL,
    entry?.url,
  )?.replace(/\/+$/, "");
  if (!instanceUrl) {
    return undefined;
  }
  return {
    name: entry !== undefined && name !== undefined ? name : ENV_PROFILE_NAME,
    instanceUrl,
  };
}

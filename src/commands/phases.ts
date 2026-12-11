import { Command } from "commander";

import {
  defineCollectionCommand,
  readRecord,
  withRecordOptions,
  type CollectionColumn,
  type RecordOptions,
} from "../core/define.js";
import { requireFeature, type Feature } from "../core/feature.js";
import { flattenHalRecord } from "../core/hal.js";
import { embeddedElements } from "../core/paginate.js";
import { isIdForm, requireIdForm, resolveName } from "../context/resolve.js";
import { liveSource } from "../context/principals.js";
import type { GroupRegistrar } from "./runtime.js";

const PHASES_COLLECTION = "/api/v3/project_phases";
const DEFINITIONS_COLLECTION = "/api/v3/project_phase_definitions";

/**
 * [assumption] Reading project phases is Community; the Enterprise
 * `customize_life_cycle` covers editing the life cycle in the web UI,
 * which API v3 does not expose.
 */
const PROJECT_PHASES: Feature = { name: "Project phases", edition: "community" };

const DEFINITION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "START_GATE", field: "startGateName" },
  { title: "FINISH_GATE", field: "finishGateName" },
];

const PHASE_HINT = "project phase ids come from the web UI; no endpoint lists a project's phases.";
const DEFINITION_HINT = "run op-cli phase-definition list to see what exists.";

/**
 * #103 `op-cli phase get` and `op-cli phase-definition list|get`. Each
 * group is built here and added to the program only once it has a
 * command.
 */
export const registerPhaseGroups: GroupRegistrar = (program, runtime, helpers) => {
  const phase = new Command("phase")
    .description("Inspect one project phase by id");

  withRecordOptions(
    phase
      .command("get")
      .description(
        "Show one project phase: its definition, its project, and whether it is active. "
          + "No endpoint lists a project's phases; the id comes from the web UI",
      )
      .argument("<phase>", "project phase id"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    requireIdForm(reference, "project phase", PHASE_HINT);
    const { getPage } = await helpers.openConnection(runtime, options);
    // Not wrapped in requireFeature: a 404 on one phase is a wrong id.
    const record = await readRecord(
      getPage,
      `${PHASES_COLLECTION}/${reference}`,
      `project phase ${reference} was not found.`,
      PHASE_HINT,
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(record));
  });

  const definition = new Command("phase-definition")
    .description("Inspect the phase definitions project phases are made from");

  definition.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the instance's phase definitions with their start and finish gates",
    argument: null,
    paged: false,
    path: () => DEFINITIONS_COLLECTION,
    feature: { feature: PROJECT_PHASES },
    row: (element) => flattenHalRecord(element),
    columns: DEFINITION_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    definition
      .command("get")
      .description("Show one phase definition by id or exact name")
      .argument("<definition>", "phase definition, by id or exact name"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    const { getPage } = await helpers.openConnection(runtime, options);
    const record = isIdForm(reference)
      ? await readRecord(
        getPage,
        `${DEFINITIONS_COLLECTION}/${reference}`,
        `phase definition ${reference} was not found.`,
        DEFINITION_HINT,
      )
      // One page holds every definition: the name is matched over it.
      : await resolveName(reference, liveSource(
        "phase definition",
        async () => embeddedElements<{ name?: unknown }>(
          await requireFeature(PROJECT_PHASES, DEFINITIONS_COLLECTION, () => getPage(DEFINITIONS_COLLECTION)),
        ).map((element) => ({
          name: String(element.name),
          owner: "phase definition",
          value: element as unknown,
        })),
        DEFINITION_HINT,
      ));
    helpers.renderRecord(runtime, options, flattenHalRecord(record));
  });

  for (const group of [phase, definition]) {
    if (group.commands.length > 0) {
      program.addCommand(group.copyInheritedSettings(program));
    }
  }
};

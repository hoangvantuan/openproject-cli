import type { GroupRegistrar } from "./wp.js";

/**
 * #101 Instance vocabulary: the `op-cli type`, `status`, `priority`,
 * `custom-field`, `help-text` and `label` groups (`meta` keeps the lists).
 * Seam from the W3 preparation slice; each group is added with
 * `program.command(<noun>)` only once it has commands, so it adds nothing
 * yet.
 */
export const registerVocabularyGroups: GroupRegistrar = () => {
  // #101 adds the vocabulary groups here.
};

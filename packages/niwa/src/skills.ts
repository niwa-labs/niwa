/**
 * The kinds that read agent skills, and where: what `niwa skill install` writes to. Each kind
 * declares its own roots in its own directory; this only lists them.
 */

import type { KindSkills } from "@niwa-labs/harness";
import { agySkills } from "@niwa-labs/harness-agy";
import { claudeCodeSkills } from "@niwa-labs/harness-claude";
import { codexSkills } from "@niwa-labs/harness-codex";
import { mcodeSkills } from "@niwa-labs/harness-mcode";
import { ncodeSkills } from "@niwa-labs/harness-ncode";
import { opencodeSkills } from "@niwa-labs/harness-opencode";
import { piSkills } from "@niwa-labs/harness-pi";
import { zcodeSkills } from "@niwa-labs/harness-zcode";

export const KINDS_WITH_SKILLS: readonly KindSkills[] = [
  agySkills,
  claudeCodeSkills,
  codexSkills,
  mcodeSkills,
  ncodeSkills,
  opencodeSkills,
  piSkills,
  zcodeSkills,
];

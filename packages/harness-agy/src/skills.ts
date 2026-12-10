/** Where Antigravity reads skills from: the root shared by the agents that read `.agents/skills`. */

import { SHARED_AGENTS_SKILLS } from "@niwa-labs/harness";
import type { KindSkills } from "@niwa-labs/harness";

export const agySkills: KindSkills = { kind: "agy", roots: SHARED_AGENTS_SKILLS };

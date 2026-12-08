/**
 * The fixtures of the conformance suite for Ncode: delegates to the shared MiniMax Code fixture
 * writer with the `ncode` harness id and model label.
 */

import type { FixtureWriter } from "@niwa-labs/harness";
import { harnessId } from "@niwa-labs/harness";
import { createMcodeFixtureWriter } from "@niwa-labs/harness-mcode/shared";

/** The installation id the fixtures are written for; the suite opens its reading side with it. */
export const FIXTURE_HARNESS = harnessId("ncode");

export const writeNcodeFixtures: FixtureWriter = createMcodeFixtureWriter(FIXTURE_HARNESS, "ncode-1");

import { reflectRelationship } from "../../tools/relationship/index";
import { HOME_FLAGS, flagTable, flagUsage } from "../flags";
import { oneOfUsage, readKnownFlags } from "./tool-flags";

const SCOPE_FLAGS = flagTable({ "--opinions-only": {}, "--milestones-only": {} });
const RUN_FLAGS = flagTable({ "--dry-run": {}, ...HOME_FLAGS });

export const RELATIONSHIP_REFLECT_USAGE = `Usage: soma relationship reflect ${oneOfUsage(SCOPE_FLAGS)} ${flagUsage(RUN_FLAGS)}`;

export async function runRelationshipCli(args: string[]): Promise<string> {
  const action = args[0];
  if (action !== "reflect") throw new Error(RELATIONSHIP_REFLECT_USAGE);
  if (args.includes("--opinions-only") && args.includes("--milestones-only")) {
    throw new Error("--opinions-only and --milestones-only cannot be combined.");
  }
  const result = await reflectRelationship(readKnownFlags({ ...SCOPE_FLAGS, ...RUN_FLAGS }, args));
  return [
    `relationship reflect: ${result.notes.length} note(s)`,
    `opinion updates: ${result.opinionUpdates.length}`,
    `milestones: ${result.milestones.length}`,
    result.storyPath ? `story: ${result.storyPath}` : "",
    result.dryRun ? "dry-run: no writes" : "",
  ].filter(Boolean).join("\n") + "\n";
}

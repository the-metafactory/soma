import { defaultSomaHome, invocationCwd } from "../core/index";
import {
  closeErrata, dropErrata, errataCloseCommand, linkErrataEval, readErrata, readErrataLanded, runErrataTriage, shown,
  type ErrataCloseDeps, type ErrataLandedResult, type ErrataTriageDeps,
} from "../flows/errata/index";
import { flagError, flagTable, flagUsage, parseFlags, type FlagFault, type FlagTable } from "./flags";

const ERRATA_ACTIONS = ["list", "drop", "triage", "landed", "link-eval", "close"] as const;
type ErrataAction = (typeof ERRATA_ACTIONS)[number];

export interface ParsedErrataArgs {
  command: "errata";
  action: ErrataAction;
  id?: string;
  options: {
    somaHome?: string; homeDir?: string; session?: string; all?: boolean; json?: boolean;
    check?: string; rejectedFixture?: string; fixedFixture?: string; approve?: string;
  };
}

const ERRATA_HOME_FLAGS = flagTable({ "--soma-home": { value: "<path>" }, "--home-dir": { value: "<path>" } });
const SOMA_HOME_FLAGS = flagTable({ "--soma-home": ERRATA_HOME_FLAGS["--soma-home"] });
const ALL_FLAGS = flagTable({ "--all": {} });
const JSON_FLAGS = flagTable({ "--json": {} });
const LINK_EVAL_FLAGS = flagTable({
  "--check": { value: "<command>", required: "by-caller", once: true },
  "--rejected-fixture": { value: "<path>", required: "by-caller", once: true },
  "--fixed-fixture": { value: "<path>", required: "by-caller", once: true },
});

export const ERRATA_FLAGS = {
  list: flagTable({ "--session": { value: "<id>" }, ...ALL_FLAGS, ...JSON_FLAGS, ...ERRATA_HOME_FLAGS }),
  drop: ERRATA_HOME_FLAGS,
  triage: ERRATA_HOME_FLAGS,
  landed: flagTable({ ...ALL_FLAGS, ...JSON_FLAGS, ...ERRATA_HOME_FLAGS }),
  "link-eval": flagTable({ ...LINK_EVAL_FLAGS, ...ERRATA_HOME_FLAGS }),
  close: flagTable({ "--approve": { value: "<token>", once: true }, ...ERRATA_HOME_FLAGS }),
} satisfies Record<ErrataAction, FlagTable>;

export const ERRATA_COMMAND_HELP = {
  usage: `Usage: soma errata <${ERRATA_ACTIONS.join("|")}> ${flagUsage(SOMA_HOME_FLAGS)}`,
  subcommands: {
    list: `Usage: soma errata list ${flagUsage(ERRATA_FLAGS.list)}`,
    drop: `Usage: soma errata drop E<n> ${flagUsage(ERRATA_FLAGS.drop)}`,
    triage: `Usage: soma errata triage ${flagUsage(ERRATA_FLAGS.triage)}`,
    landed: `Usage: soma errata landed <proposal-ref>|--all ${flagUsage({ ...JSON_FLAGS, ...ERRATA_HOME_FLAGS })}`,
    "link-eval": `Usage: soma errata link-eval E<n> ${flagUsage(ERRATA_FLAGS["link-eval"])}`
      + " (the check runs in the current directory with SOMA_ERRATA_FIXTURE set to a fixture's path)",
    close: `Usage: soma errata close E<n> ${flagUsage(ERRATA_FLAGS.close)}`
      + " (an Errata rejected after passing closes only when its linked check fails on the rejected fixture and passes on the fixed one;"
      + " a linked check runs only with the approval token for that exact check)",
  } satisfies Record<ErrataAction, string>,
};

function isErrataAction(action: string | undefined): action is ErrataAction {
  return (ERRATA_ACTIONS as readonly (string | undefined)[]).includes(action);
}

export function parseErrataArgs(args: string[]): ParsedErrataArgs {
  const [command, action, ...rest] = args;
  if (command !== "errata" || !isErrataAction(action)) throw new Error(ERRATA_COMMAND_HELP.usage);
  const usage = ERRATA_COMMAND_HELP.subcommands[action];
  const takesErrataId = action === "drop" || action === "link-eval" || action === "close";
  const idPattern = takesErrataId ? /^E[1-9]\d*$/ : action === "landed" ? /^[A-Za-z0-9][A-Za-z0-9._-]*$/u : undefined;
  let id: string | undefined;
  const report = (fault: FlagFault): Error => fault.kind === "duplicate" ? new Error(`${fault.message}.\n${usage}`) : flagError(fault);
  const { all, json, ...values }: ParsedErrataArgs["options"] = parseFlags(ERRATA_FLAGS[action], rest, report, (argument) => {
    if (id !== undefined || !idPattern?.test(argument)) throw new Error(`Unexpected Errata argument: ${argument}.\n${usage}`);
    id = argument;
  });
  const options: ParsedErrataArgs["options"] = { ...values, ...(all && { all }), ...(json && { json }) };
  if (takesErrataId && id === undefined) throw new Error(usage);
  if (action === "link-eval") {
    const given = { "--check": options.check, "--rejected-fixture": options.rejectedFixture, "--fixed-fixture": options.fixedFixture };
    const missing = Object.entries(given).filter(([, value]) => !value?.trim()).map(([flag]) => flag);
    if (missing.length > 0) throw new Error(`soma errata link-eval requires ${missing.join(", ")}.\n${usage}`);
  }
  if (action === "landed" && ((id === undefined && !options.all) || (id !== undefined && options.all))) throw new Error(ERRATA_COMMAND_HELP.subcommands.landed);
  return { command, action, id, options };
}

function formatLandedWindow(value: ErrataLandedResult["before"]): string {
  return value === null ? "unavailable" :
    `[${value.start}, ${value.end}) errata=${value.errata} candidates=${value.candidates} rate=${value.rate ?? "n/a"}`;
}

function formatLandedRow(row: ErrataLandedResult): string {
  return `${row.ref}\t${row.verdict}\tclusterId=${row.clusterId} key=${JSON.stringify(row.key)}\tlandedAt=${row.landedAt ?? "unavailable"}\twindowDays=${row.windowDays}`
    + `\tbefore=${formatLandedWindow(row.before)}\tafter=${formatLandedWindow(row.after)}\treason=${row.reason ?? "none"}`;
}

export async function runErrataCli(
  parsed: ParsedErrataArgs,
  deps: Omit<ErrataTriageDeps, "somaHome"> & { close?: ErrataCloseDeps } = {},
): Promise<string> {
  const somaHome = defaultSomaHome(parsed.options);
  if (parsed.action === "landed") {
    const rows = await readErrataLanded(somaHome, { ref: parsed.id });
    if (parsed.options.json) return JSON.stringify(parsed.options.all ? rows : rows[0], null, 2);
    if (rows.length === 0) return "No Errata proposals.";
    return rows.map(formatLandedRow).join("\n");
  }
  if (parsed.action === "triage") {
    const result = await runErrataTriage({ ...deps, somaHome });
    const counts = `${result.promoted} promoted, ${result.dropped} dropped, ${result.skipped} skipped, ${result.unlinkable} unlinkable, `
      + `${result.clustered} clustered, ${result.ripe} ripe, ${result.proposed} proposed, ${result.unroutable} unroutable`;
    if (result.outcome === "failed") throw new Error(`Errata triage failed: ${counts}. Unjudged candidates and unclustered Errata will be retried.`);
    return `Errata triage: ${counts}.`;
  }
  if (parsed.action === "drop") {
    if (parsed.id === undefined) throw new Error(ERRATA_COMMAND_HELP.subcommands.drop);
    await dropErrata(somaHome, parsed.id);
    return `Dropped ${parsed.id}.`;
  }
  if (parsed.action === "link-eval") {
    const { check, rejectedFixture, fixedFixture } = parsed.options;
    if (parsed.id === undefined || check === undefined || rejectedFixture === undefined || fixedFixture === undefined) {
      throw new Error(ERRATA_COMMAND_HELP.subcommands["link-eval"]);
    }
    const link = await linkErrataEval(somaHome, parsed.id, { check, rejectedFixture, fixedFixture, cwd: invocationCwd() });
    // The principal just wrote this check, so its approval token is theirs to use.
    return `Linked ${parsed.id}: rejected=${shown(link.rejectedFixture)} fixed=${shown(link.fixedFixture)}.\n`
      + `Close with: ${errataCloseCommand(somaHome, parsed.id, link)}`;
  }
  if (parsed.action === "close") {
    if (parsed.id === undefined) throw new Error(ERRATA_COMMAND_HELP.subcommands.close);
    const result = await closeErrata(somaHome, parsed.id, { ...deps.close, ...(parsed.options.approve === undefined ? {} : { approval: parsed.options.approve }) });
    if (result.status === "already-closed") return `${parsed.id} was already closed.`;
    if (result.verification === undefined) return `Closed ${parsed.id}.`;
    const { digest, rejectedExitCode, fixedExitCode } = result.verification;
    return `Closed ${parsed.id}: check failed on the rejected fixture (exit ${rejectedExitCode}) and passed on the fixed fixture (exit ${fixedExitCode}); digest ${digest}.`;
  }
  const records = (await readErrata(somaHome, parsed.options))
    .filter((record) => parsed.options.session === undefined || record.sessionId === parsed.options.session);
  if (parsed.options.json) return JSON.stringify(records, null, 2);
  if (records.length === 0) return "No Errata.";
  // The complaint stays home; the list identifies the rejection without printing it.
  return records.map((record) => `${record.id}\t${record.status}\t${record.sessionId}\t${record.rejectedTurnUuid}\t${record.artifacts.join(", ")}`).join("\n");
}

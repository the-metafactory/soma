import { expect, test } from "bun:test";
import { RUNTIME_COMMAND_HELP, parseRuntimeArgs } from "../src/cli/runtime";
import { RUNTIME_ARTIFACT_TARGETS } from "../src/substrates/index";

const parse = (line: string) => parseRuntimeArgs(["runtime", ...line.split(" ")]);
const status = RUNTIME_COMMAND_HELP.subcommands.status;

test("usage names the target and the Soma home", () => {
  expect(status).toBe(`Usage: soma runtime status --target <${RUNTIME_ARTIFACT_TARGETS.join("|")}> [--soma-home <dir>]`);
});

test("another flag is not taken as a value", () => {
  expect(() => parse("status --soma-home --target --target codex")).toThrow("--soma-home requires a value.");
  expect(() => parse("rollback --target --soma-home /s")).toThrow("--target requires a value.");
});

test("--target and its older spelling --substrate name the target; the last one wins", () => {
  expect(parse("rollback --substrate claude-code")).toEqual({ command: "runtime", action: "rollback", target: "claude-code", somaHome: undefined });
  expect(parse("status --target cli --soma-home /s")).toEqual({ command: "runtime", action: "status", target: "cli", somaHome: "/s" });
  expect(parse("status --target cli --substrate codex").target).toBe("codex");
  expect(parse("status --substrate codex --target cli").target).toBe("cli");
});

test("a missing or unknown target and an unknown argument get the usage", () => {
  expect(() => parse("status --target nope")).toThrow(`unknown runtime target nope.\n${status}`);
  for (const line of ["status --soma-home /s", "status --target cli --json", "status cli"]) {
    expect(() => parse(line)).toThrow(status);
  }
});

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { portableProjectionInput } from "../fixtures";
import { recordedBunRuns, recordingBun, runPiExtension, type RecordingBun } from "../fixtures/fake-pi";
import { projectPiDevHome } from "../../src/substrates/adapters/pi-dev/adapter";
import { PI_DEV_HOME_EXTENSION_PATH } from "../../src/substrates/adapters/pi-dev/projection-constants";

/**
 * `soma_context`, run from the projected extension against a fake Pi. The
 * assertions are on what the tool returns to the model.
 */

const SECRET = "SECRET-OUTSIDE-TEXT";

interface World {
  root: string;
  somaHome: string;
  bun: RecordingBun;
  read: (...params: Record<string, unknown>[]) => string[];
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** Projects the extension for `somaHome` and returns a caller for its tool. */
async function projectExtension(root: string, somaHome: string): Promise<World> {
  const runtimeHome = join(root, "runtime-home");
  await mkdir(runtimeHome, { recursive: true });
  const content = projectPiDevHome(portableProjectionInput, somaHome).files.find((file) => file.path === PI_DEV_HOME_EXTENSION_PATH)?.content;
  if (content === undefined) throw new Error("The projection holds no home extension.");
  const extensionPath = join(root, "soma.ts");
  await writeFile(extensionPath, content);
  const bun = await recordingBun(root);
  return {
    root,
    somaHome,
    bun,
    read: (...params) =>
      runPiExtension({ extensionPath, runtimeHome, bun, calls: params.map((entry) => ({ tool: "soma_context", params: entry })) }).map((result) => {
        const { content: parts } = result as { content: { type: string; text: string }[] };
        expect(parts.map((part) => part.type)).toEqual(["text"]);
        return parts[0].text;
      }),
  };
}

let world: World;

beforeAll(async () => {
  // Canonical, so a temp directory behind a symlink cannot hide a path bug.
  const root = await realpath(await mkdtemp(join(tmpdir(), "soma-pi-context-")));
  const somaHome = join(root, "soma");
  await put(join(root, "outside.txt"), SECRET);
  await put(join(root, "soma-other/notes.md"), SECRET);
  await put(join(somaHome, "profile/purpose.md"), "purpose text");
  await put(join(somaHome, "profile/..odd-name.md"), "odd name text");
  await put(join(somaHome, "skills/local/SKILL.md"), "local skill body");
  await symlink(join(root, "outside.txt"), join(somaHome, "profile/link.md"));
  await symlink(root, join(somaHome, "profile/linked-dir"));
  await symlink(join(root, "missing.md"), join(somaHome, "profile/dangling.md"));
  await symlink(join(somaHome, "profile/purpose.md"), join(somaHome, "profile/inner-link.md"));
  await symlink(join(root, "outside.txt"), join(somaHome, "skills/loose.md"));

  const pack = join(root, "packages/skills/packaged");
  await put(join(pack, "SKILL.md"), "packaged skill body");
  await put(join(pack, "references/guide.md"), "packaged guide");
  await put(join(root, "packages/skills/packaged-other/x.md"), SECRET);
  await symlink(join(root, "outside.txt"), join(pack, "references/escape.md"));
  await symlink(join(root, "packages/skills/packaged-other"), join(pack, "sibling"));
  await symlink(pack, join(somaHome, "skills/packaged"));

  const hollow = join(root, "packages/skills/hollow");
  await mkdir(hollow, { recursive: true });
  await symlink(join(root, "outside.txt"), join(hollow, "SKILL.md"));
  await symlink(hollow, join(somaHome, "skills/hollow"));

  world = await projectExtension(root, somaHome);
});

afterAll(async () => {
  await rm(world.root, { recursive: true, force: true });
});

describe("pi-dev soma_context containment", () => {
  test("source_file refuses every path that leaves the Soma home", () => {
    const { root, somaHome } = world;
    const paths = [
      join(root, "outside.txt"),
      `${somaHome}/../outside.txt`,
      `${somaHome}/profile/../../outside.txt`,
      `${root}/soma-other/notes.md`,
      `${somaHome}/profile/link.md`,
      `${somaHome}/profile/linked-dir/outside.txt`,
      `${somaHome}/skills/loose.md`,
      "profile/purpose.md",
      "outside.txt",
      "../outside.txt",
    ];
    const results = world.read(...paths.map((path) => ({ action: "source_file", path })));
    for (const [index, text] of results.entries()) {
      expect(text).toBe(`Error: refusing to read outside Soma home: ${paths[index]}`);
    }
  });

  test("a path that does not resolve is an error without content", () => {
    const paths = [`${world.somaHome}/profile/absent.md`, `${world.somaHome}/profile/dangling.md`, `${world.somaHome}/profile/purpose.md\0`];
    for (const text of world.read(...paths.map((path) => ({ action: "source_file", path })))) {
      expect(text).toStartWith("Error reading ");
      expect(text).not.toContain("purpose text");
    }
    expect(world.read({ action: "source_file" })).toEqual(["Error: path is required for source_file"]);
  });

  test("source_file reads files inside the Soma home", () => {
    const paths = ["profile/purpose.md", "profile/../profile/purpose.md", "profile/..odd-name.md", "profile/inner-link.md", "skills/local/SKILL.md"];
    expect(world.read(...paths.map((path) => ({ action: "source_file", path: `${world.somaHome}/${path}` })))).toEqual([
      "purpose text", "purpose text", "odd name text", "purpose text", "local skill body",
    ]);
  });

  test("a Soma home reached through a symlink reads as before", async () => {
    const root = join(world.root, "linked");
    await mkdir(root);
    await symlink(world.somaHome, join(root, "home"));
    const linked = await projectExtension(root, join(root, "home"));
    expect(linked.read(
      { action: "source_file", path: join(linked.somaHome, "profile/purpose.md") },
      { action: "skill_body", skill: "local" },
      { action: "skill_body", skill: "packaged" },
      { action: "source_file", path: `${linked.somaHome}/../../outside.txt` },
    )).toEqual([
      "purpose text", "local skill body", "packaged skill body",
      `Error: refusing to read outside Soma home: ${linked.somaHome}/../../outside.txt`,
    ]);
  });

  test("an installed skill that is a symlink stays readable inside its own folder", () => {
    const skill = `${world.somaHome}/skills/packaged`;
    expect(world.read(
      { action: "skill_body", skill: "packaged" },
      { action: "source_file", path: `${skill}/SKILL.md` },
      { action: "source_file", path: `${skill}/references/guide.md` },
    )).toEqual(["packaged skill body", "packaged skill body", "packaged guide"]);
  });

  test("a path that leaves an installed skill's folder is refused", () => {
    const skill = `${world.somaHome}/skills/packaged`;
    const paths = [`${skill}/references/escape.md`, `${skill}/sibling/x.md`, `${skill}/../../../outside.txt`];
    expect(world.read(...paths.map((path) => ({ action: "source_file", path })), { action: "skill_body", skill: "hollow" })).toEqual(
      [...paths, `${world.somaHome}/skills/hollow/SKILL.md`].map((path) => `Error: refusing to read outside Soma home: ${path}`),
    );
  });
});

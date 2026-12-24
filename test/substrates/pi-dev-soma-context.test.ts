import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { portableProjectionInput } from "../fixtures";
import { recordedBunRuns, recordingBun, runPiExtension, type RecordingBun } from "../fixtures/fake-pi";
import { memoryNotePath, serializeMemoryNote } from "../../src/memory/index";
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
    read: (...params) => {
      const results = runPiExtension({ extensionPath, runtimeHome, bun, cwd: root, calls: params.map((entry) => ({ tool: "soma_context", params: entry })) });
      expect(results).toHaveLength(params.length);
      return results.map((result) => {
        const { content: parts } = result as { content: { type: string; text: string }[] };
        expect(parts.map((part) => part.type)).toEqual(["text"]);
        return parts[0].text;
      });
    },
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
  await put(join(somaHome, "..odd-name.md"), "odd name text");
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
      join(root, "absent.txt"),
      `${root}/soma-other/notes.md`,
      `${somaHome}/profile/link.md`,
      `${somaHome}/profile/linked-dir/outside.txt`,
      `${somaHome}/skills/loose.md`,
      "profile/purpose.md",
      // The run starts in `root`, so this one does reach a file in the home.
      "soma/profile/purpose.md",
    ];
    const results = world.read(...paths.map((path) => ({ action: "source_file", path })));
    for (const [index, text] of results.entries()) {
      expect(text).toBe(`Error: refusing to read outside Soma home: ${paths[index]}`);
    }
  });

  test("a path with a parent segment is refused, wherever it leads", () => {
    const { somaHome } = world;
    const paths = [
      `${somaHome}/../outside.txt`,
      `${somaHome}/profile/../../outside.txt`,
      `${somaHome}/skills/packaged/../../../outside.txt`,
      `${somaHome}/missing/../profile/purpose.md`,
      `${somaHome}/skills/../profile/purpose.md`,
    ];
    expect(world.read(...paths.map((path) => ({ action: "source_file", path })))).toEqual(
      paths.map((path) => `Error reading ${path}: a path with a ".." segment is refused`),
    );
  });

  test("a path that does not resolve is an error without content", () => {
    const paths = [`${world.somaHome}/profile/absent.md`, `${world.somaHome}/profile/dangling.md`, `${world.somaHome}/profile/purpose.md\0`, `${world.somaHome}/profile/purpose.md/`, `${world.somaHome}/profile/purpose.md/.`];
    for (const text of world.read(...paths.map((path) => ({ action: "source_file", path })))) {
      expect(text).toStartWith("Error reading ");
      expect(text).not.toContain("purpose text");
    }
    expect(world.read({ action: "source_file" })).toEqual(["Error: path is required for source_file"]);
  });

  test("source_file reads files inside the Soma home", () => {
    const paths = ["profile/purpose.md", "..odd-name.md", "profile/inner-link.md", "skills/local/SKILL.md"];
    expect(world.read(...paths.map((path) => ({ action: "source_file", path: `${world.somaHome}/${path}` })))).toEqual([
      "purpose text", "odd name text", "purpose text", "local skill body",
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
      { action: "source_file", path: `${linked.somaHome}/profile/link.md` },
    )).toEqual([
      "purpose text", "local skill body", "packaged skill body",
      `Error: refusing to read outside Soma home: ${linked.somaHome}/profile/link.md`,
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
    const paths = [`${skill}/references/escape.md`, `${skill}/sibling/x.md`];
    expect(world.read(...paths.map((path) => ({ action: "source_file", path })), { action: "skill_body", skill: "hollow" })).toEqual(
      [...paths, `${world.somaHome}/skills/hollow/SKILL.md`].map((path) => `Error: refusing to read outside Soma home: ${path}`),
    );
  });

  test("a skills folder that is itself a symlink out of the home is refused", async () => {
    const root = join(world.root, "skills-linked");
    await mkdir(join(root, "soma"), { recursive: true });
    await symlink(join(world.root, "packages/skills"), join(root, "soma/skills"));
    const linked = await projectExtension(root, join(root, "soma"));
    expect(linked.read(
      { action: "source_file", path: `${linked.somaHome}/skills/packaged-other/x.md` },
      { action: "skill_body", skill: "packaged" },
    )).toEqual(["packaged-other/x.md", "packaged/SKILL.md"].map((path) => `Error: refusing to read outside Soma home: ${linked.somaHome}/skills/${path}`));
  });

  test("a skills folder that is an alias of another folder in the home grants no exception", async () => {
    const root = join(world.root, "skills-aliased");
    await mkdir(join(root, "soma/profile"), { recursive: true });
    await symlink(world.root, join(root, "soma/profile/linked-dir"));
    await symlink(join(root, "soma/profile"), join(root, "soma/skills"));
    const aliased = await projectExtension(root, join(root, "soma"));
    const path = `${aliased.somaHome}/skills/linked-dir/outside.txt`;
    expect(aliased.read({ action: "source_file", path })).toEqual([`Error: refusing to read outside Soma home: ${path}`]);
  });
});

describe("pi-dev soma_context routing", () => {
  test("skill_body refuses a name that is not a plain skill name", () => {
    const names = ["../../etc/passwd", "calendar/../../.ssh/id_rsa", "a/b", "..", ".", "", "-rf", "local\0", "a..b", "a".repeat(129), undefined];
    const results = world.read(...names.map((skill) => ({ action: "skill_body", skill })));
    for (const text of results) expect(text).toStartWith("Error: skill_body needs a skill name");
  });

  test("skill_body reads the registry slot of every real name shape", async () => {
    const names = ["calendar", "the-algorithm", "AgentState", "z9._-x"];
    for (const name of names) await put(join(world.somaHome, "skills", name, "SKILL.md"), `body of ${name}`);
    expect(world.read(...names.map((skill) => ({ action: "skill_body", skill })))).toEqual(names.map((name) => `body of ${name}`));
  });

  test("a fixed action reads its projected file and ignores path", async () => {
    await put(join(world.root, "runtime-home/.pi/agent/soma/profile.md"), "projected profile");
    expect(world.read({ action: "profile", path: join(world.root, "outside.txt") })).toEqual(["projected profile"]);
  });

  test("memory_recall and memory_search pass the query to the Soma CLI", async () => {
    const before = (await recordedBunRuns(world.bun)).length;
    world.read({ action: "memory_recall", query: "the gateway", limit: 3 }, { action: "memory_search", query: "retries" });
    const runs = (await recordedBunRuns(world.bun)).slice(before).map((argv) => argv.slice(argv.indexOf("memory")));
    expect(runs).toEqual([
      ["memory", "recall", "--soma-home", world.somaHome, "--query", "the gateway", "--limit", "3"],
      ["memory", "search", "--soma-home", world.somaHome, "--query", "retries"],
    ]);
  });

  test("memory_index tells an index that is not built from one it cannot read", async () => {
    const index = join(world.somaHome, "memory/INDEX.md");
    expect(world.read({ action: "memory_index" })[0]).toStartWith(`Soma memory INDEX.md not yet built (${index})`);
    await mkdir(index, { recursive: true });
    expect(world.read({ action: "memory_index" })[0]).toStartWith(`Error reading Soma memory INDEX.md at ${index}: EISDIR`);
    await rm(index, { recursive: true });
    await put(index, "- a durable note");
    expect(world.read({ action: "memory_index" })).toEqual(["- a durable note"]);
  });
});

const CAP = 100_000;

/** The number after `offset=` in a cut result's note. */
function nextOffset(text: string): number {
  return Number(/offset=(\d+)/.exec(text.slice(-500))?.[1]);
}

/** Splits a cut result into the text and its closing note. */
function splitNote(text: string): { body: string; note: string } {
  const at = text.lastIndexOf("\n\n[soma_context");
  expect(at).toBeGreaterThan(-1);
  return { body: text.slice(0, at), note: text.slice(at + 2) };
}

describe("pi-dev soma_context result size", () => {
  test("a result of exactly the cap is whole, and one character more is cut with a note", async () => {
    const exact = "x".repeat(CAP);
    await put(join(world.somaHome, "size/exact.md"), exact);
    await put(join(world.somaHome, "size/over.md"), `${exact}y`);
    const [whole, cut] = world.read(
      { action: "source_file", path: `${world.somaHome}/size/exact.md` },
      { action: "source_file", path: `${world.somaHome}/size/over.md` },
    );
    expect(whole === exact).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(CAP);
    const { body, note } = splitNote(cut);
    expect(note).toContain(`${String(CAP + 1 - body.length)} of ${String(CAP + 1)} characters`);
    expect(nextOffset(note)).toBe(body.length);
  });

  test("a long file, skill and projected file read whole in parts", async () => {
    const long = Array.from({ length: 30_000 }, (_, line) => `line ${String(line)}`).join("\n");
    await put(join(world.somaHome, "size/long.md"), long);
    await put(join(world.somaHome, "skills/long/SKILL.md"), long);
    const projected = { profile: "profile", startup_context: "startup-context", memory_layout: "memory-layout", pai_imports: "pai-imports" };
    for (const name of Object.values(projected)) await put(join(world.root, `runtime-home/.pi/agent/soma/${name}.md`), long);
    const requests = [
      { action: "source_file", path: `${world.somaHome}/size/long.md` },
      { action: "skill_body", skill: "long" },
      ...Object.keys(projected).map((action) => ({ action })),
    ];
    let pending = requests.map((request) => ({ request, offset: 0, read: "" }));
    let finished = 0;
    for (let part = 0; part < 10 && pending.length > 0; part += 1) {
      const texts = world.read(...pending.map(({ request, offset }) => ({ ...request, offset })));
      pending = pending.flatMap(({ request, read }, index) => {
        const text = texts[index];
        expect(text.length).toBeLessThanOrEqual(CAP);
        if (text.includes("[soma_context cut")) {
          const { body, note } = splitNote(text);
          return [{ request, offset: nextOffset(note), read: read + body }];
        }
        expect(read + text === long).toBe(true);
        finished += 1;
        return [];
      });
    }
    expect(finished).toBe(requests.length);
  });

  test("a surrogate pair is never split, at the cut or at the offset", async () => {
    const path = `${world.somaHome}/size/emoji.md`;
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // The two files put the pairs on even and on odd offsets.
    const texts = ["\u{1F600}".repeat(60_000), `a${"\u{1F600}".repeat(60_000)}`];
    for (const text of texts) {
      await put(path, text);
      const { body, note } = splitNote(world.read({ action: "source_file", path })[0]);
      expect(lone.test(body)).toBe(false);
      const [rest] = world.read({ action: "source_file", path, offset: nextOffset(note) });
      expect(body + rest === text).toBe(true);
    }
    expect(world.read({ action: "source_file", path, offset: 119_999 }, { action: "source_file", path, offset: 120_000 })).toEqual(["\u{1F600}", "\u{1F600}"]);
  });

  test("an offset that names no text is an error that says so", async () => {
    const path = `${world.somaHome}/profile/purpose.md`;
    await put(join(world.somaHome, "size/empty.md"), "");
    expect(world.read(
      ...[12, 13, -1, 1.5].map((offset) => ({ action: "source_file", path, offset })),
      { action: "source_file", path: `${world.somaHome}/size/empty.md`, offset: 0 },
    )).toEqual([
      "Error: offset 12 is past the end; the text has 12 characters",
      "Error: offset 13 is past the end; the text has 12 characters",
      "Error: offset must be a whole number, 0 or more, got: -1",
      "Error: offset must be a whole number, 0 or more, got: 1.5",
      "",
    ]);
  });

  test("a refused path stays refused with an offset", () => {
    const paths = [join(world.root, "outside.txt"), `${world.somaHome}/profile/link.md`];
    for (const offset of [0, 3, -1]) {
      expect(world.read(...paths.map((path) => ({ action: "source_file", path, offset })))).toEqual(paths.map((path) => `Error: refusing to read outside Soma home: ${path}`));
    }
  });

  test("an action that is not read in parts refuses an offset", () => {
    const actions = ["memory_search", "memory_recall", "memory_index", "algorithm_work_index"];
    for (const [index, text] of world.read(...actions.map((action) => ({ action, query: "q", offset: 5 }))).entries()) {
      expect(text).toStartWith(`Error: ${actions[index]} takes no offset`);
    }
  });

  test("memory results are cut, and each note says what can and cannot be read on", async () => {
    const root = join(world.root, "loud");
    const loud = await projectExtension(root, join(root, "soma"));
    const script = join(root, "loud.ts");
    // More than execFile's default 1 MiB buffer, so the note's total is the real one.
    await writeFile(script, 'process.stdout.write("m".repeat(2_000_000));\n');
    await writeFile(loud.bun.bunPath, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
    const index = join(loud.somaHome, "memory/INDEX.md");
    await put(index, "i".repeat(150_000));
    const [recall, search, memoryIndex] = loud.read({ action: "memory_recall", query: "q" }, { action: "memory_search", query: "q" }, { action: "memory_index" });
    for (const text of [recall, search]) {
      expect(text.length).toBeLessThanOrEqual(CAP);
      expect(splitNote(text).note).toContain("of 2000000 characters");
    }
    expect(splitNote(search).note).toContain("Matches are listed best first, so the omitted ones rank lowest, and they cannot be paged. A narrower query or a lower limit gives a shorter list. To read a match in full, use action=source_file with its path.");
    expect(splitNote(recall).note).toContain("Matched notes are listed best first, then linked notes and warnings; what is omitted cannot be paged. A narrower query or a lower limit gives a shorter list. To read one note in full, find its file through action=memory_search with the note id from its ━━ heading as query, then use action=source_file with that path.");
    expect(memoryIndex.length).toBeLessThanOrEqual(CAP);
    const { body, note } = splitNote(memoryIndex);
    expect(note).toContain(`path=${index}`);
    const [rest] = loud.read({ action: "source_file", path: index, offset: nextOffset(note) });
    expect(body.length + rest.length).toBe(150_000);
  });
});

describe("pi-dev soma_context oversized note", () => {
  test("the note of a cut memory_recall leads to the end of a note longer than the cap", async () => {
    const root = join(world.root, "long-note");
    const home = await projectExtension(root, join(root, "soma"));
    // The real CLI, so recall and search return what they really print.
    await writeFile(home.bun.bunPath, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    const id = "long-gateway-note";
    const body = `${Array.from({ length: 6_000 }, (_, line) => `gateway line ${String(line)}`).join("\n")}\nTHE LAST LINE`;
    expect(body.length).toBeGreaterThan(CAP);
    await put(memoryNotePath(home.somaHome, "semantic", id), serializeMemoryNote({
      id, body, type: "semantic", created: "2026-07-01", last_verified: "2026-07-01", valid_until: null, provenance: "conversation",
      trust: "principal", source_of_truth: null, project: null, links: [], resurface_count: 0,
    }));

    const [recall] = home.read({ action: "memory_recall", query: "gateway", limit: 1 });
    expect(recall).toContain(`━━ ${id} `);
    expect(recall).not.toContain("THE LAST LINE");
    const { note } = splitNote(recall);
    expect(note).toContain("action=memory_search with the note id from its ━━ heading as query, then use action=source_file");

    const [search] = home.read({ action: "memory_search", query: id });
    const path = /^- (.+?):\d+ /m.exec(search)?.[1];
    const [first] = home.read({ action: "source_file", path });
    const start = splitNote(first);
    const [last] = home.read({ action: "source_file", path, offset: nextOffset(start.note) });
    expect((start.body + last).includes(body)).toBe(true);
  }, 60_000);
});

describe("pi-dev soma_context algorithm_work_index", () => {
  const phases = ["complete", "observe", "complete", "abandoned", "complete", "learn"];

  /** Oldest first, so the tool's own ordering is what the tests see. */
  function indexRuns(count: number) {
    return Array.from({ length: count }, (_, at) => {
      const id = `run-${String(at).padStart(5, "0")}`;
      return {
        id,
        path: `/soma/memory/WORK/algorithm-runs/${id}.json`,
        updatedAt: new Date(Date.UTC(2026, 0, 1) + at * 60_000).toISOString(),
        phase: phases[at % phases.length],
        effort: "E3",
        goal: `Synthetic goal ${String(at)} ${"words ".repeat(30)}`,
        openCriteria: 1, passedCriteria: 2, failedCriteria: 0, droppedCriteria: 0, deferredProbeCriteria: 0,
        progress: "2/3",
      };
    });
  }

  async function putIndex(content: string): Promise<string> {
    const path = join(world.somaHome, "memory/STATE/algorithm-work-index.json");
    await rm(path, { recursive: true, force: true });
    await put(path, content);
    return path;
  }

  const putRuns = (runs: unknown[]) => putIndex(`${JSON.stringify({ updatedAt: "2026-12-24T00:00:00.000Z", runs }, null, 2)}\n`);
  const rows = (text: string) => text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { id: string });

  test("returns the 20 most recently updated open runs of a 1,900-row index, with the counts", async () => {
    const runs = indexRuns(1_900);
    await putRuns(runs);
    const [text] = world.read({ action: "algorithm_work_index" });
    const open = runs.filter((run) => run.phase !== "complete" && run.phase !== "abandoned").reverse();
    expect(text.length).toBeLessThan(20_000);
    expect(text.split("\n")[0]).toContain(`1900 runs, ${String(open.length)} open`);
    expect(rows(text)).toEqual(open.slice(0, 20));
  });

  test("limit raises the number of runs and phases=all lists the finished ones too", async () => {
    const runs = indexRuns(60);
    await putRuns(runs);
    const newest = [...runs].reverse();
    const [more, all] = world.read({ action: "algorithm_work_index", limit: 100 }, { action: "algorithm_work_index", phases: "all", limit: 25 });
    expect(rows(more)).toEqual(newest.filter((run) => run.phase === "observe" || run.phase === "learn"));
    expect(rows(all)).toEqual(newest.slice(0, 25));
  });

  test("the heading counts the rows shown, and every row is whole, whether or not the list fits", async () => {
    const runs = indexRuns(1_900);
    const path = await putRuns(runs);
    const [cut, whole] = world.read({ action: "algorithm_work_index", phases: "all", limit: 1_900 }, { action: "algorithm_work_index", phases: "all", limit: 50 });
    const newest = [...runs].reverse();
    const shownIn = (text: string) => Number(/Below: (\d+) /.exec(text)?.[1]);
    const rowLines = (text: string) => text.split("\n").filter((line) => line.startsWith("{"));

    const shown = rowLines(cut).length;
    expect(shownIn(cut)).toBe(shown);
    expect(rows(cut)).toEqual(newest.slice(0, shown));
    expect(cut.length).toBeLessThanOrEqual(CAP);
    // The next row would not have fitted.
    expect(cut.length + JSON.stringify(newest[shown]).length + 200).toBeGreaterThan(CAP);
    expect(cut).toContain(`${String(1_900 - shown)} more did not fit`);
    expect(cut).toContain(`path=${path}`);

    expect(shownIn(whole)).toBe(50);
    expect(rows(whole)).toEqual(newest.slice(0, 50));
    expect(whole).not.toContain("did not fit");
    for (const text of [cut, whole]) expect(() => JSON.parse(text) as unknown).toThrow();
  });

  test("a limit that is not a positive whole number is an error", async () => {
    await putRuns(indexRuns(3));
    for (const limit of [0, -1, 1.5]) {
      expect(world.read({ action: "algorithm_work_index", limit })).toEqual([`Error: limit must be a whole number, 1 or more, got: ${String(limit)}`]);
    }
  });

  test("an index without runs is empty, and one that is missing or malformed is an error", async () => {
    await putRuns([]);
    expect(world.read({ action: "algorithm_work_index" })[0]).toContain("0 runs, 0 open");
    const malformed = {
      "": "not valid JSON",
      '{"runs": [': "not valid JSON",
      "null": "no runs list",
      "{}": "no runs list",
      '{"runs": {}}': "no runs list",
      '{"runs": [null]}': "run 0 needs an id, a known phase and an updatedAt date",
      '{"runs": [{"id": "a", "phase": "observe", "updatedAt": "2026-01-01T00:00:00.000Z"}, {"id": "b"}]}': "run 1 needs an id, a known phase and an updatedAt date",
      '{"runs": [{"id": "a", "phase": "bogus", "updatedAt": "2026-01-01T00:00:00.000Z"}]}': "run 0 needs",
      '{"runs": [{"id": "a", "phase": "observe", "updatedAt": "zzz"}]}': "run 0 needs",
      '{"runs": [{"id": "a", "phase": "observe", "updatedAt": 2099}]}': "run 0 needs",
    };
    for (const [content, problem] of Object.entries(malformed)) {
      const path = await putIndex(content);
      const [text] = world.read({ action: "algorithm_work_index" });
      expect(text).toStartWith(`Error reading the Algorithm work index at ${path}: `);
      expect(text).toContain(problem);
    }
    const path = await putIndex("{}");
    await rm(path);
    const [missing] = world.read({ action: "algorithm_work_index" });
    expect(missing).toStartWith(`Error reading the Algorithm work index at ${path}: `);
    expect(missing).toContain("ENOENT");
  });
});

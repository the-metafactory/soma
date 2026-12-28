import { expect, test } from "bun:test";
import { evaluatePathGuard, parseBashDestructivePaths } from "../../src/policy/policy-path-guard";

const P = "/srv/me/.config/cortex";
const X = `${P}/cortex.yaml`;

function blocks(command: string, cwd = "/srv/me/repo"): boolean {
  const { targetPaths } = parseBashDestructivePaths(command, cwd);
  return evaluatePathGuard({ targetPaths, cwd, protectedPaths: [{ path: P, description: "Cortex config" }], action: "delete" }).blocked;
}

interface Row {
  refused: string[];
  allowed: string[];
  /** Commands without a path that write where they run. */
  refusedInside?: string[];
}

// #1542: each command is refused when it writes the protected folder, and allowed when it only reads it.
const ROWS: Record<string, Row> = {
  "sed -i": {
    refused: [`sed -i s/a/b/ ${X}`, `sed -i '' s/a/b/ ${X}`, `sed -i.bak s/a/b/ ${X}`, `sed -i .bak s/a/b/ ${X}`, `sed -Ei s/a/b/ ${X}`, `sed -n -i p ${X}`, `sed -i -e s/a/b/ -e s/c/d/ a ${X}`, `sed --in-place=.bak s/a/b/ ${X}`, `gsed -i s/a/b/ ${X}`, `sed -i s/a/b/ ${X} 2>&1`, `find . -name x && sed -i s/a/b/ "${X}"`],
    allowed: [`sed -n p ${X}`, `sed s/a/b/ ${X} > /tmp/y`, `sed -i "s#${X}#b#" /tmp/y`, `sed -i -f ${X} /tmp/y`, `sed -e s/i/j/ ${X}`],
  },
  "perl -pi": {
    refused: [`perl -pi -e s/a/b/ ${X}`, `perl -i.bak -pe s/a/b/ ${X}`, `perl -0777 -pi -e s/a/b/ ${X}`, `perl -p -i -e s/a/b/ a ${X}`, `ruby -pi -e x ${X}`],
    allowed: [`perl -ne print ${X}`, `perl -pi -e "s#${X}#b#" /tmp/y`, `perl -Mstrict -ne print ${X}`, `perl -pi ${X} /tmp/y`],
  },
  truncate: {
    refused: [`truncate -s 0 ${X}`, `truncate --size=0 ${X}`, `truncate -s0 a ${X}`],
    allowed: [`truncate -r ${X} /tmp/y`, `truncate --reference ${X} /tmp/y`],
  },
  chmod: {
    refused: [`chmod 600 ${X}`, `chmod -R u+w ${P}`, `chmod -w ${X}`, `chmod --reference=/tmp/y ${X}`],
    allowed: [`chmod --reference=${X} /tmp/y`, `chmod 600 /tmp/y`],
  },
  touch: {
    refused: [`touch ${X}`, `touch -r /tmp/y ${X}`, `touch -d now ${X}`],
    allowed: [`touch -r ${X} /tmp/y`, `touch --reference=${X} /tmp/y`],
  },
  mkdir: {
    refused: [`mkdir ${P}/a`, `mkdir -p ${P}/a/b`, `mkdir -m 700 ${P}/a`],
    allowed: ["mkdir -p /tmp/cortex"],
  },
  ln: {
    refused: [`ln -sf a ${X}`, `ln a ${X}`, `ln -s -t ${P} a`, `ln -s --target-directory=${P} a`],
    allowed: [`ln -s ${X} /tmp/y`, `ln ${X} /tmp/y`, `ln -s ${X}`, `ln -s ${P}/* -t /tmp`],
    refusedInside: ["ln -s /tmp/y"],
  },
  install: {
    refused: [`install a ${X}`, `install -m 644 a b ${P}`, `install -t ${P} a`, `install -d ${P}/a`, `install -dm 755 ${P}/a /tmp/y`],
    allowed: [`install ${X} /tmp/y`, `install -m 600 -t /tmp ${X}`, `npm install ${P}`],
  },
  rsync: {
    refused: [`rsync a ${X}`, `rsync -av --delete a/ ${P}/`, `rsync -a host:a ${P}`, `rsync -a a ${P} --exclude b`, `rsync --remove-source-files ${X} /tmp`, `rsync -n --log-file=${X} a /tmp`, "rsync -ab --backup-dir=../cortex a/ /srv/me/.config/live/", "rsync -a --partial-dir ../cortex a/ /srv/me/.config/live", `rsync -ab --backup-dir=${P} a/ /tmp/b`],
    allowed: [`rsync ${X} /tmp`, `rsync -av ${P}/ host:b`, `rsync ${P}/`, `rsync -a a /tmp --exclude ${X}`, `rsync -avn a/ ${P}/`, `rsync -a --dry-run a/ ${P}/`, "rsync -ab --backup-dir=../old a/ /srv/me/.config/live/", "rsync -ab --backup-dir=../cortex a/ host:.config/live/"],
  },
  curl: {
    refused: [`curl -o ${X} https://example.invalid`, `curl -fsSLo ${X} https://example.invalid`, `curl --output ${X} https://example.invalid`, `curl --output=${X} https://example.invalid`, `curl https://example.invalid -O --output-dir ${P}`, `curl -D ${X} https://example.invalid`, `curl --output-dir ${P} -o a https://example.invalid --next --output-dir /tmp -o b https://example.invalid`, `curl -o /tmp/a https://example.invalid -: -o ${X} https://example.invalid`],
    allowed: ["curl -o /tmp/y https://example.invalid", `curl -o /tmp/y https://example.invalid/${P}`, "curl https://example.invalid"],
    refusedInside: ["curl -O https://example.invalid/a", "curl -o a https://example.invalid"],
  },
  tar: {
    refused: [`tar xf a -C ${P}`, `tar -xzf a --directory=${P}`, `tar -xzf a --directory ${P}`, `tar xfC a ${P}`, `tar -C /srv/me/.config -xf a -C cortex`, `tar czf ${P}/a.tgz b`, `tar --extract --file=a -C ${P}`, "tar xf a -C /srv/me/.config cortex/x", "tar -C /srv/me -xf a -C .config b cortex/x", `tar -cf /tmp/a --remove-files -C ${P} cortex.yaml`, `tar cf /tmp/a --remove-files --directory=/srv/me -C .config cortex/cortex.yaml`, `tar cf /tmp/a --remove-files ${X} -C /tmp y`],
    allowed: [`tar cf /tmp/a ${P}`, `tar czf /tmp/a -C ${P} .`, `tar tf ${P}/a.tgz`, `tar xf ${P}/a.tgz -C /tmp`, `tar xOf a -C ${P}`, "tar xf a -C /tmp cortex/x", "tar xf a -C /srv/me/.config live/x", `tar cf /tmp/a --remove-files -C /tmp cortex.yaml`],
    refusedInside: ["tar xf /tmp/a"],
  },
  unzip: {
    refused: [`unzip a -d ${P}`, `unzip -o a -d ${P}`, `unzip -qod ${P} a`],
    allowed: [`unzip -l ${P}/a.zip`, `unzip ${P}/a.zip -d /tmp`, `unzip -p ${P}/a.zip`],
    refusedInside: ["unzip /tmp/a"],
  },
  "git clean": {
    refused: [`git -C ${P} clean -fd`, `git -C /srv/me/.config -C cortex clean -fdx`, `git --work-tree=${P} clean -f`, `git -C /srv/me clean -fd .config/cortex`, `rtk git -C ${P} clean -fd`],
    allowed: [`git -C ${P} status`, `git -C ${P} clean -nd`, `git -C ${P} log --grep clean`, `git -C /srv/me clean -fd /tmp/y`],
    refusedInside: ["git clean -fd"],
  },
};

const body = (code: string, run = "python3 -") => `${run} <<'EOF'\n${code}\nEOF`;

// The two `python3` forms of #1542, and the same in `bun` and `node`.
ROWS["inline code"] = {
  refused: [
    `python3 -c 'open("${X}","w")'`,
    `python3 -c "open('${X}', mode='a').write('x')"`,
    body(`open("${X}","w")`),
    `${body(`# it's\nopen("${X}", "w")`)}\nls 2>&1`,
    body(`import json\np = "${X}"\nd = json.load(open(p))\njson.dump(d, open(p, "w"), indent=2)`),
    body(`from pathlib import Path\nPath("${X}").write_text("x")`),
    body(`from pathlib import Path\np = Path("${X}")\np.unlink()`, "/usr/bin/python3.12"),
    body(`import os\nos.remove("${X}")`, "python3"),
    body(`from pathlib import Path\nPath("${X}").open("w").write("x")`),
    body(`from pathlib import Path\np = Path("${X}")\nwith p.open(mode="a") as f:\n    f.write("x")`),
    body(`# a comment\nopen("${X}", "w")  # and one behind`),
    body(`import shutil\nshutil.copy("/tmp/y", "${X}")`),
    body(`import os\nos.replace(\n    "/tmp/y",\n    "${X}"\n)`),
    body(`import os, shutil\nshutil.copy(os.path.join("/tmp", str(y)), "${X}")`),
    `cd /tmp && python3 -c 'open("${X}","w")' 2>&1`,
    `bun -e 'await Bun.write("${X}", "x")'`,
    `node -e 'require("fs").writeFileSync("${X}", "x")'`,
  ],
  allowed: [
    `python3 -c 'print(open("${X}").read())'`,
    `python3 -c 'open("/tmp/y","w").write(open("${X}").read())'`,
    body(`p = "${X}"\ns = open(p).read()\nopen("/tmp/y", "w").write(s.replace("a", "${X}"))`),
    body(`import shutil\nshutil.copy("${X}", "/tmp/y")`),
    body(`import shutil\nshutil.copy(\n    "${X}",\n    "/tmp/y",\n)`),
    body(`os.rename(a)\nprint(b, "${X}")`),
    `cat ${X} && python3 -c 'open("/tmp/y","w")'`,
    `git commit -m 'open("${X}","w")'`,
    body(`from pathlib import Path\nprint(Path("${X}").open("rb").read(), Path("${X}").open().read())`),
    body(`# open("${X}", "w")\n    # open("${X}", "w")\nprint(1)`),
    body(`// Bun.write("${X}", "x")\nconsole.log(1)`, "bun -"),
    `bun -e 'await Bun.write("/tmp/y", await Bun.file("${X}").text())'`,
  ],
};

ROWS["pathlib moves"] = {
  refused: [
    body(`Path("${X}").rename("/tmp/y")`),
    body(`Path("${X}").replace("/tmp/y")`),
    body(`pathlib.Path(os.path.expanduser("${X}")).replace("/tmp/y")`),
    body(`p = Path("${X}")\np.rename("/tmp/y")`),
    `python3 -c 'from pathlib import Path; p = Path("${X}"); p.replace("/tmp/y")'`,
    body(`p = Path("${X}").expanduser()\nprint(p.replace("/tmp/y"))`),
    body(`Path("/tmp/y").replace("${X}")`),
    body(`new = Path("/tmp/y")\np = Path("${X}")\nnew.replace(p)`),
    body(`Path("/tmp/y").rename("${X}")`),
    body(`new = Path("/tmp/y")\np = Path("${X}")\nnew.rename(p)`),
  ],
  allowed: [
    body(`print("${X}".replace("a", "b"))`),
    `node -e 'const p = "${X}"; console.log(p.replace("a", "b"))'`,
    body(`p = "${X}"\nprint(p.replace("a", "b"))`),
    body(`print(str(Path("${X}")).replace("a", "b"))`),
    body(`p = Path("${X}")\nprint(str(p).replace("a", "b"))`),
    body(`print(os.path.expanduser("${X}").replace("a", "b"))`),
    body(`s = Path("${X}").read_text()\nprint(s.replace("a", "b"))`),
    body(`print("a".replace("a", "${X}"))`),
    body(`Path("/tmp/a").rename("/tmp/y")\nprint("${X}")`),
  ],
};

ROWS["os.renames"] = {
  refused: [body(`os.renames("${X}", "/tmp/y")`), body(`os.renames("/tmp/y", "${X}")`)],
  allowed: [body(`os.renames("/tmp/a", "/tmp/y")\nprint("${X}")`)],
};

ROWS["open with keywords"] = {
  refused: [
    body(`open(file="${X}", mode="w")`),
    body(`open(mode="w", file="${X}")`),
    body(`open("${X}", encoding="utf-8", mode="w")`),
    body(`p = "${X}"\nopen(file=p, mode="a")`),
  ],
  allowed: [
    body(`open(file="${X}", mode="r")`),
    body(`open(file="${X}")`),
    body(`open("${X}", encoding="utf-8")`),
    body(`open(file="/tmp/y", mode="w").write(open(file="${X}").read())`),
  ],
};

ROWS["printed code"] = {
  refused: ["uv run", "env X=1", "sudo", "echo a; "].map((run) => `${run} python3 -c 'open("${X}","w")'`),
  allowed: ["echo", "printf %s"].map((run) => `${run} python3 -c 'open("${X}","w")'`),
};

// The commands behind a `cd` run in the folder it enters.
const CD = {
  refused: [
    `cd ${P} && rm x`, `cd ${P}; chmod 600 x`, `cd "${P}" && sed -i s/a/b/ x`, `cd ${P} && ls && mkdir d`, `pushd ${P} && rm x`,
    `cd -P -- ${P} && rm x`, "cd /srv/me/.config && rm -rf cortex", "cd ../.config && cp a cortex/x", "cd ..\ncd .config\ncd cortex\necho a > x",
    `(cd ${P} && rm x)`, `cd ${P} && (rm x)`, `bash -c 'cd ${P} && rm x'`, `cd ${P} && bash -c 'rm x'`, `cd ${P} && echo "$(rm x)"`, `cd ${P} && bash <<'EOF'\nrm x\nEOF`,
    `cd ${P} && for f in a; do rm $f; done`, `if cd ${P}; then rm x; fi`, `cd ${P} || exit 1\nrm x`, `cd ${P} && ls | tee x`, `cd "$D" && cd ${P} && rm x`,
    `cd ${P} && ls & rm ${X}`, `command cd ${P} && rm x`, "cd /srv/me && tar xf a .config/cortex/x", "cd /srv/me && git clean -fd .config/cortex",
  ],
  allowed: [
    `cd ${P} && ls`, `cd ${P} && ls 2>&1`, `cd ${P} && ls 2>/dev/null | head`, `cd ${P} && git status`, `cd ${P} && grep a x > /tmp/y`, `cd ${P} && cp x /tmp`,
    `(cd ${P} && ls) && rm x`, `x=$(cd ${P} && ls); rm x`, `bash -c 'cd ${P} && ls'; rm x`, `rm x && cd ${P} && ls`, `cd ${P} && ls && cd /tmp && rm x`,
    `cd ${P} | rm x`, `cd ${P} && ls & rm x`, `pushd ${P} && ls && popd && rm x`, `echo cd ${P}; rm x`, "cd && rm x",
  ],
  /** The folder is not in the text, so the target counts from where the command starts, as without the `cd`. */
  unknown: ['cd "$D" && rm x', "cd - && rm x", "cd $(git rev-parse --show-toplevel) && rm x", 'cd "$D" && cd sub && rm x', "cd a* && rm x"],
};

test("#1542: inline code runs in the folder that a cd before it enters", () => {
  const refused = [`cd ${P} && python3 -c 'open("x", "w")'`, `cd ${P} && bun -e 'await Bun.write("x", "a")'`, `cd ${P} && ${body('open("x", "w")')}`, `(cd ${P} && python3 -c 'open("x", "w")')`];
  const allowed = [`cd ${P} && python3 -c 'open("/tmp/x", "w")'`, `(cd ${P} && ls) && python3 -c 'open("x", "w")'`, `cd ${P} && python3 -c 'open("x")'`];
  expect(refused.filter((command) => !blocks(command))).toEqual([]);
  expect(allowed.filter((command) => blocks(command))).toEqual([]);
});

test("#1497: a literal cd moves the commands behind it", () => {
  expect(CD.refused.filter((command) => !blocks(command))).toEqual([]);
  expect(CD.allowed.filter((command) => blocks(command))).toEqual([]);
  expect(blocks("cd /tmp && rm x", P)).toBe(false);
});

test("#1497: a cd whose folder is not in the text changes nothing", () => {
  expect(CD.unknown.filter((command) => blocks(command))).toEqual([]);
  expect(CD.unknown.filter((command) => !blocks(command, P))).toEqual([]);
});

test("#1497: `bun` starts its first script, and the ones behind it are arguments", () => {
  const notes = (run: string) => `cat > notes <<'EOF'\nrm ${X}\nEOF\n${run}`;
  expect(blocks(notes("bun run x.sh inspect.ts"))).toBe(true);
  expect(blocks(notes("bun run inspect.ts x.sh"))).toBe(false);
});

test("#1542: `gunzip` is not `unzip`", () => {
  expect(blocks("gunzip /tmp/a.gz", P)).toBe(false);
});

for (const [name, { refused, allowed, refusedInside = [] }] of Object.entries(ROWS)) {
  test(`#1542: ${name} is judged by the argument it writes`, () => {
    expect(refused.filter((command) => !blocks(command))).toEqual([]);
    expect(allowed.filter((command) => blocks(command))).toEqual([]);
    expect(refusedInside.filter((command) => !blocks(command, P))).toEqual([]);
    expect(refusedInside.filter((command) => blocks(command))).toEqual([]);
  });
}

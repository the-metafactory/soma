import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    refused: [`perl -pi -e s/a/b/ ${X}`, `perl -i.bak -pe s/a/b/ ${X}`, `perl -0777 -pi -e s/a/b/ ${X}`, `perl -p -i -e s/a/b/ a ${X}`, `ruby -pi -e x ${X}`, `ruby -C ${P} -pi -e x cortex.yaml`, `ruby -C /srv/me -X .config -i -pe x cortex/x`],
    allowed: [`perl -ne print ${X}`, `perl -pi -e "s#${X}#b#" /tmp/y`, `perl -Mstrict -ne print ${X}`, `perl -pi ${X} /tmp/y`, `ruby -C ${P} -ne x cortex.yaml`, `ruby -C /tmp -pi -e x cortex.yaml`],
  },
  truncate: {
    refused: [`truncate -s 0 ${X}`, `truncate --size=0 ${X}`, `truncate -s0 a ${X}`],
    allowed: [`truncate -r ${X} /tmp/y`, `truncate --reference ${X} /tmp/y`],
  },
  chmod: {
    refused: [`chmod 600 ${X}`, `chmod -R u+w ${P}`, `chmod -w ${X}`, `chmod --reference=/tmp/y ${X}`, `chmod -N ${X}`, `chmod -RN ${P}`, `chmod -E ${X}`, `chmod -I ${X}`, `chmod -a "a deny write" ${X}`, `chmod -x,g-w ${X}`, `chmod -6000 ${X}`, `chmod --reference /tmp/y ${X}`],
    allowed: [`chmod --reference=${X} /tmp/y`, `chmod 600 /tmp/y`, `chmod -C ${X}`, `chmod --reference ${X} /tmp/y`],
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
    refused: [`ln -sf a ${X}`, `ln a ${X}`, `ln -s -t ${P} a`, `ln -s --target-directory=${P} a`, "ln -s /tmp/cortex /srv/me/.config", "ln -s /tmp/cortex a /srv/me/.config/", "ln -s -t /srv/me/.config /tmp/cortex"],
    allowed: [`ln -s ${X} /tmp/y`, `ln ${X} /tmp/y`, `ln -s ${X}`, `ln -s ${P}/* -t /tmp`, "ln -s /tmp/a /srv/me/.config", "ln -sT /tmp/cortex /tmp/y"],
    refusedInside: ["ln -s /tmp/y"],
  },
  install: {
    refused: [`install a ${X}`, `install -m 644 a b ${P}`, `install -t ${P} a`, `install -d ${P}/a`, `install -dm 755 ${P}/a /tmp/y`, `install -M ${X} a /tmp/y`, `install -d -M ${X} /tmp/y`, "install /tmp/cortex /srv/me/.config", "install -t /srv/me/.config /tmp/cortex"],
    allowed: [`install ${X} /tmp/y`, `install -m 600 -t /tmp ${X}`, `npm install ${P}`, `install -l s -h none ${X} /tmp/y`, "install /tmp/a /srv/me/.config"],
  },
  rsync: {
    refused: [`rsync a ${X}`, `rsync -av --delete a/ ${P}/`, `rsync -a host:a ${P}`, `rsync -a a ${P} --exclude b`, `rsync --remove-source-files ${X} /tmp`, `rsync -n --log-file=${X} a /tmp`, "rsync -ab --backup-dir=../cortex a/ /srv/me/.config/live/", "rsync -a --partial-dir ../cortex a/ /srv/me/.config/live", `rsync -ab --backup-dir=${P} a/ /tmp/b`, `rsync -rt a/ ${P}/`, `rsync -avzt --delete a/ ${P}/`, `rsync -a a/ ${P}/ --protocol 29`, `rsync -a a/ ${P}/ --sockopts x`, `rsync --write-batch=${X} a /tmp`, `rsync --only-write-batch ${X} a /tmp`, `rsync -a --read-batch=a ${P}/`, "rsync -a /tmp/cortex /srv/me/.config/", "rsync -a host:cortex /srv/me/.config", "rsync -a host:a/cortex /srv/me/.config", "rsync -aR .config/cortex/x /srv/me", "rsync -aR /tmp/./cortex/x /srv/me/.config", "rsync -a -T ../cortex a/ /srv/me/.config/live/"],
    allowed: [`rsync ${X} /tmp`, `rsync -av ${P}/ host:b`, `rsync ${P}/`, `rsync -a a /tmp --exclude ${X}`, `rsync -avn a/ ${P}/`, `rsync -a --list-only a/ ${P}/`, `rsync -a --dry-run a/ ${P}/`, "rsync -ab --backup-dir=../old a/ /srv/me/.config/live/", "rsync -ab --backup-dir=../cortex a/ host:.config/live/", `rsync -rt ${P}/ /tmp/b/`, `rsync --read-batch=${X} /tmp/b`, `rsync --only-write-batch=/tmp/a a/ ${P}/`, `rsync -aR ${P} /tmp/b`, "rsync -a /tmp/cortex/ /srv/me/.config/", "rsync -a /tmp/cortex host:.config"],
  },
  curl: {
    refused: [`curl -o ${X} https://example.invalid`, `curl -fsSLo ${X} https://example.invalid`, `curl --output ${X} https://example.invalid`, `curl --output=${X} https://example.invalid`, `curl https://example.invalid -O --output-dir ${P}`, `curl -D ${X} https://example.invalid`, `curl --output-dir ${P} -o a https://example.invalid --next --output-dir /tmp -o b https://example.invalid`, `curl -o /tmp/a https://example.invalid -: -o ${X} https://example.invalid`, `curl --hsts ${X} https://example.invalid`, `curl --alt-svc ${X} https://example.invalid`, `curl --libcurl ${X} https://example.invalid`, `curl --ssl-sessions=${X} https://example.invalid`, `curl -w '%{http_code}%output{${X}}' https://example.invalid`, `curl -w '%output{>>${X}}a' https://example.invalid`, "curl -O --output-dir /srv/me/.config https://example.invalid/a/cortex?b=/c", "curl --remote-name-all --output-dir /srv/me/.config --url https://example.invalid/cortex"],
    allowed: ["curl -o /tmp/y https://example.invalid", `curl -o /tmp/y https://example.invalid/${P}`, "curl https://example.invalid", `curl --etag-compare ${X} https://example.invalid`, `curl -T ${X} https://example.invalid`, `curl -w '%{http_code}' https://example.invalid`, "curl -O --output-dir /srv/me/.config https://example.invalid/cortex/a", "curl --output-dir /srv/me/.config -o a https://example.invalid/cortex"],
    refusedInside: ["curl -O https://example.invalid/a", "curl -o a https://example.invalid"],
  },
  tar: {
    refused: [`tar xf a -C ${P}`, `tar -xzf a --directory=${P}`, `tar -xzf a --directory ${P}`, `tar xfC a ${P}`, `tar -C /srv/me/.config -xf a -C cortex`, `tar czf ${P}/a.tgz b`, `tar --extract --file=a -C ${P}`, "tar xf a -C /srv/me/.config cortex/x", "tar -C /srv/me -xf a -C .config b cortex/x", `tar -cf /tmp/a --remove-files -C ${P} cortex.yaml`, `tar cf /tmp/a --remove-files --directory=/srv/me -C .config cortex/cortex.yaml`, `tar cf /tmp/a --remove-files ${X} -C /tmp y`, `tar xf a --cd ${P}`, `tar -xf a --cd=${P}`, `tar cf /tmp/a -g ${X} b`, `tar cf /tmp/a --listed-incremental=${X} b`, `tar tvf a --index-file=${X}`, `tar cMf /tmp/a --volno-file ${X} b`, `tar xf a --one-top-level=${P}`, `tar cVf label ${P}/a.tar b`, "tar xf a -C /srv/me/.config --one-top-level=cortex", "tar xf a -C /srv/me/.config --one-top-level=cortex x", "tar xf a -C /srv/me/.config --strip-components=1 a/cortex/x", "tar xf a -C /srv/me/.config --strip-components 2 a/b/cortex/x", "tar xf a -C /srv/me/.config --include 'cortex/*'"],
    allowed: [`tar cf /tmp/a ${P}`, `tar czf /tmp/a -C ${P} .`, `tar tf ${P}/a.tgz`, `tar xf ${P}/a.tgz -C /tmp`, `tar xOf a -C ${P}`, "tar xf a -C /tmp cortex/x", "tar xf a -C /srv/me/.config live/x", `tar cf /tmp/a --remove-files -C /tmp cortex.yaml`, `tar xf a -g ${X} -C /tmp`, `tar xf a -C /tmp -T ${X}`, `tar xf a -C /tmp -X ${X}`, "tar xf a -C /srv/me/.config --strip-components=1 cortex/x", "tar xf a -C /srv/me/.config --exclude cortex"],
    refusedInside: ["tar xf /tmp/a"],
  },
  unzip: {
    refused: [`unzip a -d ${P}`, `unzip -o a -d ${P}`, `unzip -qod ${P} a`, `unzip -d${P} a`, `unzip a -x b c -d ${P}`, `unzip -T ${P}/a.zip`, "unzip -o a.zip cortex/x -d /srv/me/.config", "unzip -d /srv/me/.config -o a.zip b cortex/x", "unzip a.zip 'cortex/*' -x cortex/y -d /srv/me/.config", "cd /srv/me/.config && unzip a.zip cortex/x", "unzip -j a.zip b/cortex -d /srv/me/.config"],
    allowed: [`unzip -l ${P}/a.zip`, `unzip ${P}/a.zip -d /tmp`, `unzip -p ${P}/a.zip`, "unzip -o a.zip other/x -d /tmp", "unzip -o a.zip cortex/x -d /tmp", "unzip -o a.zip -x cortex/x -d /srv/me/.config", "unzip -o a.zip b -x c cortex/x -d /srv/me/.config", "unzip -j a.zip cortex/x -d /srv/me/.config", "unzip -l a.zip cortex/x -d /srv/me/.config"],
    refusedInside: ["unzip /tmp/a"],
  },
  "git clean": {
    refused: [`git -C ${P} clean -fd`, `git -C /srv/me/.config -C cortex clean -fdx`, `git --work-tree=${P} clean -f`, `git -C /srv/me clean -fd .config/cortex`, `rtk git -C ${P} clean -fd`, "git --work-tree=cortex -C /srv/me/.config clean -fd", "git --work-tree cortex -C /srv/me/.config clean -fd", "git -C /srv/me/.config --work-tree=.. clean -fd cortex"],
    allowed: [`git -C ${P} status`, `git -C ${P} clean -nd`, `git -C ${P} log --grep clean`, `git -C /srv/me clean -fd /tmp/y`],
    refusedInside: ["git clean -fd", "git --work-tree=.. clean -fd"],
  },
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
    `cd ${P} && tar czf - .`, `(cd ${P} && ls) && rm x`, `x=$(cd ${P} && ls); rm x`, `bash -c 'cd ${P} && ls'; rm x`, `rm x && cd ${P} && ls`, `cd ${P} && ls && cd /tmp && rm x`,
    `cd ${P} | rm x`, `cd ${P} && ls & rm x`, `pushd ${P} && ls && popd && rm x`, `echo cd ${P}; rm x`, "cd && rm x",
  ],
  /** The folder is not in the text, so the target counts from where the command starts, as without the `cd`. */
  unknown: ['cd "$D" && rm x', "cd - && rm x", "cd $(git rev-parse --show-toplevel) && rm x", 'cd "$D" && cd sub && rm x', "cd a* && rm x"],
};

test("#1497: a literal cd moves the commands behind it", () => {
  expect(CD.refused.filter((command) => !blocks(command))).toEqual([]);
  expect(CD.allowed.filter((command) => blocks(command))).toEqual([]);
  expect(blocks("cd /tmp && rm x", P)).toBe(false);
});

test("#1497: a cd may fail, so behind anything but && the folder before it counts too", () => {
  const refused = [
    "cd /missing || rm -rf cortex", "cd /missing; rm -rf cortex", "cd /missing\nrm -rf cortex", "pushd /missing || rm -rf cortex", "cd /missing || true; rm -rf cortex",
    "cd /missing && ls || rm -rf cortex", "cd /missing && ls; echo a > cortex/x", "cd /missing; (rm -rf cortex)", "cd /missing; bash -c 'rm -rf cortex'", "cd cortex || exit 1; rm x",
    "cd /tmp; cd /missing && ls; rm -rf cortex", "ls | cd /tmp && rm -rf cortex", "ls | cd cortex && rm x", "cd /srv/me || cd /tmp && rm .config/cortex/x",
    "! cd /missing && rm -rf cortex", "if ! cd /missing && rm -rf cortex; then ls; fi", "if ! cd /missing; then rm -rf cortex; fi", "cd /srv/me; ! cd /missing && rm .config/cortex/x", "! { cd /missing; } && rm -rf cortex",
    "! command cd /missing && rm -rf cortex", "time ! pushd /missing && rm -rf cortex", "ls && ! cd /missing && echo a > cortex/x", "! cd cortex || rm x",
  ];
  const allowed = ["cd /tmp && rm -rf cortex", "cd /tmp && ls && rm -rf cortex", "cd /tmp; rm -rf other", "(cd /tmp && rm -rf cortex)", "cd /missing && ls | tee cortex/x", "! ls && cd /tmp && rm -rf cortex", "! cd /missing && ls cortex", "cd /tmp && ! ls && rm -rf cortex"];
  expect(refused.filter((command) => !blocks(command, "/srv/me/.config"))).toEqual([]);
  expect(allowed.filter((command) => blocks(command, "/srv/me/.config"))).toEqual([]);
});

test("#1497: a heredoc's text counts in every folder the command enters", () => {
  const script = (before: string, after: string) => `${before}bash <<'EOF'\nrm x\nEOF\n${after}`;
  expect(blocks(script(`cd ${P} && `, "cd /tmp"))).toBe(true);
  expect(blocks(script("", "cd /tmp"), P)).toBe(true);
  expect(blocks(script("cd /tmp && ", "ls"))).toBe(false);
});

test("#1497: a command that changes its folder too often to be judged throws", () => {
  const steps = (count: number) => Array.from({ length: count }, (_, index) => `cd a${index}`).join("\n");
  expect(blocks(`${steps(4)}\nrm x`)).toBe(false);
  expect(() => blocks(`${steps(40)}\nrm x`)).toThrow("changes its folder too often");
});

test("#1497: a cd whose folder is not in the text changes nothing", () => {
  expect(CD.unknown.filter((command) => blocks(command))).toEqual([]);
  expect(CD.unknown.filter((command) => !blocks(command, P))).toEqual([]);
});

test("#1497: a cd into the output of another command keeps the folder before it", () => {
  const folders = ['"$(pwd)"', "`pwd`", '"$(git rev-parse --show-toplevel)"', "$(dirname x)", '"$(pwd)/live"'];
  expect(folders.filter((folder) => !blocks(`cd ${folder} && rm -rf cortex`, "/srv/me/.config"))).toEqual([]);
  expect(folders.filter((folder) => blocks(`cd ${folder} && rm -rf dist`, "/srv/me/.config"))).toEqual([]);
});

/** Links into a protected folder. `c` names the folder, `s` its `sub`, and `config/out` leads away from it. */
function withLinks(check: (isBlocked: (command: string, cwd?: string) => boolean, places: { guarded: string; links: string; config: string }) => void): void {
  const root = mkdtempSync(join(tmpdir(), "soma-path-guard-"));
  try {
    const [config, links] = [join(root, "config"), join(root, "links")];
    const guarded = join(config, "cortex");
    for (const folder of [join(guarded, "sub"), join(guarded, "other"), links, join(root, "far/away")]) mkdirSync(folder, { recursive: true });
    symlinkSync(guarded, join(links, "c"));
    symlinkSync(join(guarded, "sub"), join(links, "s"));
    symlinkSync(join(root, "far/away"), join(config, "out"));
    check((command, cwd = links) => {
      const { targetPaths } = parseBashDestructivePaths(command, cwd);
      return evaluatePathGuard({ targetPaths, cwd, protectedPaths: [{ path: guarded, description: "Cortex config" }], action: "delete" }).blocked;
    }, { guarded, links, config });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("#1497: `cd -P` follows a link before the `..` behind it", () => {
  withLinks((isBlocked, { links }) => {
    const refused = [
      "cd -P c/.. && rm -rf cortex", `cd -P ${links}/c/.. && rm -rf cortex`, "cd -P c/sub && rm ../x", "cd -P s && rm ../x", "cd -P s/.. && rm x", "cd -P -- s && cd .. && rm x",
      "cd s && cd -P .. && rm x", "cd s && cd -P . && rm ../x", "cd -LP s && rm ../x", "cd -L -P s && rm ../x", "cd -P c/../cortex/missing && rm ../x",
    ];
    const allowed = ["cd -P c/.. && rm -rf other", "cd -P s/../.. && rm x", "cd c/.. && rm -rf cortex", "cd s && rm ./../../x", "cd -PL s/.. && rm x", "cd -P missing/.. && rm x"];
    expect(refused.filter((command) => !isBlocked(command))).toEqual([]);
    expect(allowed.filter((command) => isBlocked(command))).toEqual([]);
  });
});

test("#1497: behind a plain cd through a link, a file counts from the folder the link names", () => {
  withLinks((isBlocked, { guarded, links, config }) => {
    const refused = [
      "cd s && rm ../x", `cd ${links}/s && rm ../x`, "cd s; rm ../x", "cd s || ls; rm ../x", "! cd s || rm ../x", "pushd s && rm ../x", "cd s && echo a > ../x", "cd s && ls 2> ../x", "cd s && chmod 600 ../x",
      "cd s && tar xf a ../x", "cd s && bash -c 'rm ../x'", "cd s && (rm ../x)", "cd s && rm y/../../x", "cd s/missing && rm ../../x", "cd s && rm x", "cd c && rm x", "cd s && cd . && rm ../x", "cd s && cd ../s && rm ../x",
    ];
    // The shell itself keeps the name of the link, so `cd ..` leads back to `links`.
    const allowed = ["cd s && cd .. && rm x", "cd s && cd .. && rm ../x", "cd s && rm ../../x", "cd s && cd ../../far && rm x", "(cd s) && rm ../x", "cd missing && rm ../x"];
    expect(refused.filter((command) => !isBlocked(command))).toEqual([]);
    expect(allowed.filter((command) => isBlocked(command))).toEqual([]);
    expect(isBlocked(`cd ${links}/s && rm ../x`, join(guarded, "sub"))).toBe(true);
    // By the names alone this is the protected folder, so it stays refused.
    expect(isBlocked("cd out && rm -rf ../cortex", config)).toBe(true);
  });
});

test("#1497: a cd to a name that exists only behind the link enters it there", () => {
  withLinks((isBlocked) => {
    expect(isBlocked("cd s && cd ../other && rm x")).toBe(true);
    expect(isBlocked("cd s && cd ../nowhere && rm x")).toBe(false);
  });
});

test("#1497: `bun` starts its first script, and the ones behind it are arguments", () => {
  const notes = (run: string) => `cat > notes <<'EOF'\nrm ${X}\nEOF\n${run}`;
  expect(blocks(notes("bun run x.sh inspect.ts"))).toBe(true);
  expect(blocks(notes("bun run inspect.ts x.sh"))).toBe(false);
});

const many = (count: number, item: (index: number) => string, between = " ") => Array.from({ length: count }, (_, index) => item(index)).join(between);

test("#1542: more combinations of folders and names than can be judged throw, and quickly", () => {
  const folders = (count: number) => many(count, (index) => `-C /tmp/d${index}`);
  const names = (count: number) => many(count, (index) => `m${index}`);
  const cds = many(60, (index) => `cd /tmp/d${index}`, "; ");
  const tooMany = [
    `tar xf a ${folders(1000)} ${names(1000)}`, `tar cf a --remove-files ${folders(1000)} ${names(1000)}`, `tar xf a ${folders(1000)} ${many(1000, (index) => `--one-top-level=m${index}`)}`,
    `tar xf a ${many(4000, (index) => `-C d${index}`)}`, `unzip a ${names(1000)} ${many(1000, (index) => `-d /tmp/d${index}`)}`, `ln -s ${many(1000, (index) => `-t /tmp/d${index}`)} ${names(1000)}`,
    `${cds}; rm ${names(5000)}`, `${cds}; ${many(5000, (index) => `rm m${index}`, "; ")}`, `${cds}; ls ${many(5000, (index) => `> m${index}`)}`, `${cds}; tar xf a ${many(60, (index) => `-C d${index}`)} ${names(60)}`,
    many(100, () => `tar xf a ${folders(60)} ${names(60)}`, "; "),
  ];
  const start = performance.now();
  for (const command of tooMany) expect(() => blocks(command)).toThrow("too many combinations of folders and names");
  expect(performance.now() - start).toBeLessThan(10_000);
});

test("#1542: a long list of names in one folder is judged", () => {
  const names = many(5000, (index) => `m${index}`);
  for (const command of [`rm ${names}`, `tar xf a -C /tmp ${names}`, `ln -s ${names} /tmp`, many(5000, (index) => `rm m${index}`, "; "), `cd /tmp && rm ${names}`]) {
    expect(blocks(command)).toBe(false);
    expect(blocks(`${command}; rm ${X}`)).toBe(true);
  }
  expect(blocks(`tar xf a ${many(20, (index) => `-C /tmp/d${index}`)} ${many(20, (index) => `m${index}`)}`)).toBe(false);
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

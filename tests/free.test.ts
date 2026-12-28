import { expect, test } from "bun:test";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock } from "../src/lock.ts";
import {
  cli,
  exists,
  type Fixture,
  fixture,
  put,
  run,
  tree,
  wrapRclone,
} from "./support.ts";

async function backedUp(
  files: Record<string, string>,
  config: Record<string, unknown> = {},
) {
  const f = await fixture(config);
  for (const [path, content] of Object.entries(files))
    await put(join(f.videos, path), content);
  expect((await run(f, ["backup"])).code).toBe(0);
  return f;
}
const free = (
  f: Fixture,
  paths: string[],
  options: Parameters<typeof run>[2] = { input: "y\n" },
) => run(f, ["free", ...paths], options);

test("verified files are deleted locally and stay in the backup", async () => {
  const name = "meetings/2026-12-22 19-16-35 #1 [x] {y} (17:08.2).mp4";
  const f = await backedUp({
    [name]: "meeting",
    "meetings/sub/.hidden": "hidden",
    "OBS/keep.mp4": "keep",
  });
  const result = await free(f, ["Videos/meetings"]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Free finished; deleted=2; kept=0");
  expect(await tree(f.videos)).toEqual(["OBS/keep.mp4"]);
  // Later backups must neither fail nor remove the only copy.
  expect((await run(f, ["backup"])).stdout).toContain("transfers=0");
  expect(await tree(f.stored)).toEqual(
    [name, "meetings/sub/.hidden", "OBS/keep.mp4"].sort(),
  );
});

test("paths resolve from the current directory and may overlap", async () => {
  const f = await backedUp({
    "a/one.mp4": "1",
    "a/two.mp4": "2",
    "b.mp4": "3",
  });
  const result = await free(f, ["a", "a/one.mp4", join(f.videos, "b.mp4")], {
    input: "yes\n",
    cwd: f.videos,
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("deleted=3");
  expect(await tree(f.videos)).toEqual([]);
});

test("dry run, a refusal, and closed input delete nothing", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  for (const [args, input, code] of [
    [["--dry-run"], "y\n", 0],
    [[], "n\n", 1],
    [[], "\n", 1],
    [[], "", 1],
  ] as const) {
    const result = await free(f, ["Videos", ...args], { input });
    expect(result.code).toBe(code);
    expect(result.stdout).toContain("Videos/a.mp4 (5 B): backed up -> delete");
    expect(await tree(f.videos)).toEqual(["a.mp4"]);
  }
});

test("no paths deletes nothing and says so", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  for (const args of [[], ["--dry-run"], ["--"]]) {
    const result = await free(f, args, { input: "y\n", cwd: f.videos });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No paths given; nothing was deleted");
  }
  expect((await free(f, ["--help"])).code).toBe(0);
  expect(await tree(f.videos)).toEqual(["a.mp4"]);
});

test("an empty path is rejected instead of meaning the current folder", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  const result = await free(f, ["a.mp4", ""], { input: "y\n", cwd: f.videos });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Paths must not be empty");
  expect(await tree(f.videos)).toEqual(["a.mp4"]);
});

test("files without an identical backup at the same path are kept", async () => {
  const f = await backedUp({
    "fine.mp4": "fine",
    "same-size.mp4": "old1",
    "grown.mp4": "old",
    "moved.mp4": "moved",
  });
  await writeFile(join(f.videos, "same-size.mp4"), "new1");
  await writeFile(join(f.videos, "grown.mp4"), "longer");
  await mkdir(join(f.videos, "x"));
  await rename(join(f.videos, "moved.mp4"), join(f.videos, "x/moved.mp4"));
  await put(join(f.videos, "new.mp4"), "never backed up");
  await symlink(join(f.videos, "new.mp4"), join(f.videos, "link.mp4"));
  const result = await free(f, ["Videos"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Videos/x/moved.mp4: KEPT, not backed up");
  expect(result.stderr).toContain("Videos/new.mp4: KEPT, not backed up");
  expect(result.stderr).toContain("Videos/same-size.mp4: KEPT, its backup is");
  expect(result.stderr).toContain("Videos/grown.mp4: KEPT, its backup is");
  expect(await tree(f.videos)).toEqual([
    "grown.mp4",
    "link.mp4",
    "new.mp4",
    "same-size.mp4",
    "x/moved.mp4",
  ]);
  // Once a backup has followed the move, the same file can be freed.
  expect((await run(f, ["backup"])).code).toBe(0);
  expect((await free(f, ["Videos/x"])).code).toBe(0);
  expect(await exists(join(f.stored, "x/moved.mp4"))).toBe(true);
});

test("changes made while the question is open are caught", async () => {
  for (const [change, reason] of [
    [
      (f: Fixture) =>
        `await Bun.write(${JSON.stringify(join(f.stored, "a.mp4"))}, "other");`,
      "its backup changed",
    ],
    [
      (f: Fixture) =>
        `(await import("node:fs")).rmSync(${JSON.stringify(join(f.stored, "a.mp4"))});`,
      "its backup changed",
    ],
    [
      (f: Fixture) =>
        `await Bun.write(${JSON.stringify(join(f.videos, "a.mp4"))}, "edit!");`,
      "it changed since",
    ],
  ] as const) {
    const f = await backedUp({ "a.mp4": "video", "b.mp4": "other video" });
    // The first listing precedes the question; the second follows the answer.
    const marker = JSON.stringify(join(f.root, "listed"));
    const env = await wrapRclone(
      f,
      `if (await Bun.file(${marker}).exists()) { ${change(f)} } else await Bun.write(${marker}, "");`,
    );
    const result = await free(f, ["Videos"], { input: "y\n", env });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Kept Videos/a.mp4: ${reason}`);
    expect(await tree(f.videos)).toEqual(["a.mp4"]);
  }
});

test("listing errors and missing checksums delete nothing", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  const failing = await free(f, ["Videos"], {
    input: "y\n",
    env: await wrapRclone(f, "process.exit(1);"),
  });
  expect(failing.code).toBe(1);
  expect(failing.stderr).toContain("Free failed");
  const unhashed = await free(f, ["Videos"], {
    input: "y\n",
    env: await wrapRclone(
      f,
      `console.log('[{"Path":"Videos/a.mp4","Size":5}]'); process.exit(0);`,
    ),
  });
  expect(unhashed.code).toBe(1);
  expect(unhashed.stderr).toContain("no checksum");
  expect(await tree(f.videos)).toEqual(["a.mp4"]);
});

test("a freed file restored elsewhere before the next backup is not a move", async () => {
  const f = await backedUp({ "meetings/a.mp4": "video" });
  expect((await free(f, ["Videos/meetings"])).code).toBe(0);
  await put(join(f.videos, "editing/a.mp4"), "video");
  const result = await run(f, ["backup"]);
  expect(result.stdout).not.toContain("Moved in backup");
  expect(await tree(f.stored)).toEqual(["editing/a.mp4", "meetings/a.mp4"]);
});

test("paths outside the backup, links, and individually configured files are protected", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  await put(join(f.home, "Documents/a.txt"), "text");
  await symlink(f.videos, join(f.home, "linked"));
  for (const [path, message] of [
    ["Documents/a.txt", "Not part of the backup"],
    [".", "Not part of the backup"],
    ["Videos/../Documents", "Not part of the backup"],
    ["linked", "Symlinks are not backed up"],
    ["Videos/missing.mp4", "ENOENT"],
  ] as const) {
    const result = await free(f, [path]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
  }
  await writeFile(
    f.config,
    Bun.TOML.stringify({ destination: f.remote, paths: ["Videos/a.mp4"] }),
  );
  expect((await free(f, ["Videos/a.mp4"])).stderr).toContain(
    "named in the configured paths",
  );
  expect(await readFile(join(f.videos, "a.mp4"), "utf8")).toBe("video");
});

test("videos without audio beside them are all listed before the backup is checked", async () => {
  const many = Array.from({ length: 25 }, (_, i) => `meetings/many/${i}.mp4`);
  const f = await backedUp(
    {
      ...Object.fromEntries(many.map((name) => [name, name])),
      "meetings/done (1.2).mp4": "video",
      "meetings/done (1.2).m4a": "audio",
      "meetings/empty.MKV": "video",
      "meetings/empty.m4a": "",
      "meetings/notes.txt": "text",
      "meetings-other/a.mp4": "video",
      "clips/game.mkv": "video",
    },
    { expect_audio: ["Videos/meetings", "Videos/removed"] },
  );
  await put(join(f.videos, "meetings/new.mp4"), "not backed up");
  const unreachable = await free(f, ["Videos"], {
    env: await wrapRclone(f, "process.exit(1);"),
  });
  expect(unreachable.stderr).toMatch(
    /no \.m4a audio beside 27[\s\S]*Free failed/,
  );
  const expected = [...many, "meetings/empty.MKV", "meetings/new.mp4"]
    .map((name) => `  Videos/${name}`)
    .sort();
  for (const [args, input] of [
    [["--dry-run"], ""],
    [[], "n\n"],
    [[], "y\n"],
  ] as const) {
    const result = await free(f, ["Videos", ...args], { input });
    const [, warning = "", reminder] = result.stderr.split("WARNING: ");
    expect(warning).toStartWith("no .m4a audio beside 27 video(s):");
    expect(reminder).toStartWith("26 of the videos to delete still have no");
    expect(
      warning
        .split("\n")
        .filter((line) => line.includes("  Videos/") && !line.includes("KEPT"))
        .map((line) => line.slice(line.indexOf("  Videos/")))
        .sort(),
    ).toEqual(expected);
  }
  // A warning only: answering yes still deletes them.
  expect(await tree(f.videos)).toEqual(["meetings/new.mp4"]);
});

test("audio is only expected in configured folders inside the backup", async () => {
  const f = await backedUp({ "meetings/a.mp4": "video" });
  const quiet = await free(f, ["Videos", "--dry-run"]);
  expect(quiet.stderr).toBe("");
  for (const folder of ["Documents", "../outside", "Videos/*"]) {
    await writeFile(
      f.config,
      Bun.TOML.stringify({
        destination: f.remote,
        paths: ["Videos"],
        expect_audio: [folder],
      }),
    );
    expect((await run(f, ["plan"])).code).toBe(1);
  }
});

test("free shares the backup lock", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  const release = await acquireLock(f.state);
  try {
    expect((await free(f, ["Videos"])).code).toBe(75);
  } finally {
    await release();
  }
  expect(await tree(f.videos)).toEqual(["a.mp4"]);
});

test("cancelling keeps files and releases the lock", async () => {
  const f = await backedUp({ "a.mp4": "video" });
  const marker = join(f.root, "listing");
  const env = await wrapRclone(
    f,
    `await Bun.write(${JSON.stringify(marker)}, ""); await Bun.sleep(30_000);`,
  );
  const child = Bun.spawn(
    [process.execPath, cli, "free", f.videos, "--config", f.config],
    { env, stdin: Buffer.from("y\n"), stdout: "pipe", stderr: "pipe" },
  );
  while (!(await exists(marker))) await Bun.sleep(20);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(143);
  expect(await tree(f.videos)).toEqual(["a.mp4"]);
  await (await acquireLock(f.state))();
});

import { expect, test } from "bun:test";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadPlan } from "../src/config.ts";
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

async function backup(f: Fixture, env = f.env) {
  const result = await run(f, ["backup"], { env });
  expect(result.code).toBe(0);
  return result;
}
async function move(f: Fixture, from: string, to: string) {
  await mkdir(join(f.videos, to, ".."), { recursive: true });
  await rename(join(f.videos, from), join(f.videos, to));
}

test("moved, renamed, and re-foldered files are moved remotely without uploads", async () => {
  const f = await fixture();
  await put(join(f.videos, "OBS/2026-12-15 20-46-14.mp4"), "fara");
  await put(join(f.videos, "OBS/one.mp4"), "first");
  await put(join(f.videos, "OBS/two #2 [x] {y} (17:08.2).mp4"), "second");
  await put(join(f.videos, "old/deep/three.mp4"), "third!!");
  await put(join(f.videos, "OBS/stays.mp4"), "stays put");
  await backup(f);
  await move(f, "OBS/2026-12-15 20-46-14.mp4", "meetings/2026-12-15 fara.mp4");
  await move(f, "OBS/one.mp4", "britzone/one.mp4");
  await move(
    f,
    "OBS/two #2 [x] {y} (17:08.2).mp4",
    "britzone/two #2 [x] {y} (17:08.2).mp4",
  );
  await rename(join(f.videos, "old"), join(f.videos, "new"));
  const result = await backup(f);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(
    "Moved in backup: Videos/OBS/one.mp4 -> Videos/britzone/one.mp4",
  );
  expect(result.stdout).toContain("transfers=0");
  expect(await tree(f.stored)).toEqual(await tree(f.videos));
  expect(
    await readFile(join(f.stored, "meetings/2026-12-15 fara.mp4"), "utf8"),
  ).toBe("fara");
});

test("downloading a deleted file again does not take its backup out of its folder", async () => {
  const f = await fixture();
  await put(join(f.videos, "meetings/a.mp4"), "video");
  await backup(f);
  await rm(join(f.videos, "meetings/a.mp4"));
  await backup(f);
  await put(join(f.videos, "editing/a.mp4"), "video");
  const result = await backup(f);
  expect(result.stdout).not.toContain("Moved in backup");
  expect(await tree(f.stored)).toEqual(["editing/a.mp4", "meetings/a.mp4"]);
});

test("copies, edits, and reused paths are never treated as moves", async () => {
  const f = await fixture();
  await put(join(f.videos, "OBS/copied.mp4"), "copied");
  await put(join(f.videos, "OBS/edited.mp4"), "before");
  await put(join(f.videos, "OBS/output.mp4"), "older");
  await put(join(f.videos, "OBS/empty.mp4"), "");
  await backup(f);
  await put(join(f.videos, "x/copied.mp4"), "copied");
  await rm(join(f.videos, "OBS/edited.mp4"));
  await put(join(f.videos, "x/edited.mp4"), "after!");
  await move(f, "OBS/output.mp4", "x/output.mp4");
  await put(join(f.videos, "OBS/output.mp4"), "newer content");
  await move(f, "OBS/empty.mp4", "x/empty.mp4");
  const result = await backup(f);
  expect(result.stdout).not.toContain("Moved in backup");
  expect(await tree(f.stored)).toEqual([
    "OBS/copied.mp4",
    "OBS/edited.mp4",
    "OBS/empty.mp4",
    "OBS/output.mp4",
    "x/copied.mp4",
    "x/edited.mp4",
    "x/empty.mp4",
    "x/output.mp4",
  ]);
  expect(await readFile(join(f.stored, "x/output.mp4"), "utf8")).toBe("older");
  expect(await readFile(join(f.stored, "OBS/edited.mp4"), "utf8")).toBe(
    "before",
  );
});

test("identical files each keep one copy and prefer the matching name", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "same");
  await put(join(f.videos, "b.mp4"), "same");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  await move(f, "b.mp4", "x/b.mp4");
  const result = await backup(f);
  expect(result.stdout).toContain("Videos/b.mp4 -> Videos/x/b.mp4");
  expect(await tree(f.stored)).toEqual(["x/a.mp4", "x/b.mp4"]);
});

test("dry run previews moves without changing the remote or the record", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "video");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  const record = join(f.state, "known-files.json");
  const before = await readFile(record, "utf8");
  const result = await run(f, ["backup", "--dry-run"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "Would move in backup: Videos/a.mp4 -> Videos/x/a.mp4",
  );
  expect(await tree(f.stored)).toEqual(["a.mp4"]);
  expect(await readFile(record, "utf8")).toBe(before);
  await backup(f);
  expect(await tree(f.stored)).toEqual(["x/a.mp4"]);
});

test("a move is still recognized after a run that failed offline", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "video");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  const offline = await wrapRclone(
    f,
    `if (args[0] === "move" || args[0] === "copy") process.exit(5);`,
  );
  const failed = await run(f, ["backup"], { env: offline });
  expect(failed.code).toBe(5);
  expect(failed.stderr).toContain("could not move Videos/a.mp4");
  const result = await backup(f);
  expect(result.stdout).toContain("Moved in backup");
  expect(await tree(f.stored)).toEqual(["x/a.mp4"]);
});

test("when moving fails, the file is still backed up", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "video");
  await put(join(f.videos, "b.mp4"), "other video");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  await move(f, "b.mp4", "y/b.mp4");
  const result = await backup(
    f,
    await wrapRclone(
      f,
      `if (args[0] === "move" && args[2].endsWith("/x")) process.exit(1);`,
    ),
  );
  expect(result.stderr).toContain("could not move Videos/a.mp4");
  expect(await tree(f.stored)).toEqual(["a.mp4", "x/a.mp4", "y/b.mp4"]);
});

test("a listing failure or damaged record only costs an upload", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "video");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  const env = await wrapRclone(
    f,
    `if (args[0] === "lsjson" && args.includes("--hash-type")) process.exit(1);`,
  );
  expect((await backup(f, env)).stderr).toContain("could not follow moves");
  await writeFile(join(f.state, "known-files.json"), "{broken");
  await move(f, "x/a.mp4", "y/a.mp4");
  expect((await backup(f)).stdout).toContain("No record of an earlier backup");
  expect(await tree(f.stored)).toEqual(["a.mp4", "x/a.mp4", "y/a.mp4"]);
});

test("excluding a file does not release its backup, and unlisted folders are untouched", async () => {
  const f = await fixture({ paths: ["Videos", "Documents"] });
  await put(join(f.videos, "private/a.mp4"), "video");
  await put(join(f.home, "Documents/b.txt"), "text");
  await backup(f);
  await writeFile(
    f.config,
    Bun.TOML.stringify({
      destination: f.remote,
      paths: ["Videos", "Documents"],
      follow_moves: ["Videos"],
      exclude: ["/Videos/private/**"],
    }),
  );
  await put(join(f.videos, "copy.mp4"), "video");
  await mkdir(join(f.home, "Documents/x"));
  await rename(
    join(f.home, "Documents/b.txt"),
    join(f.home, "Documents/x/b.txt"),
  );
  const result = await backup(f);
  expect(result.stdout).not.toContain("Moved in backup");
  expect(await tree(f.remote)).toEqual([
    "Documents/b.txt",
    "Documents/x/b.txt",
    "Videos/copy.mp4",
    "Videos/private/a.mp4",
  ]);
});

test("cancelling while following moves stops before copying", async () => {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "video");
  await backup(f);
  await move(f, "a.mp4", "x/a.mp4");
  const marker = join(f.root, "moving");
  const env = await wrapRclone(
    f,
    `if (args[0] === "move") { await Bun.write(${JSON.stringify(marker)}, ""); await Bun.sleep(30_000); }`,
  );
  const child = Bun.spawn(
    [process.execPath, cli, "backup", "--config", f.config],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  while (!(await exists(marker))) await Bun.sleep(20);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(143);
  expect(await new Response(child.stderr).text()).toContain(
    "before copying started",
  );
  await backup(f);
  expect(await tree(f.stored)).toEqual(["x/a.mp4"]);
});

test("follow_moves accepts only backed-up folders", async () => {
  const f = await fixture();
  await put(join(f.videos, "OBS/a.mp4"), "video");
  await put(join(f.home, "Documents/a.txt"), "text");
  const attempt = async (follow_moves: string[]) => {
    await writeFile(
      f.config,
      Bun.TOML.stringify({
        destination: f.remote,
        paths: ["Videos"],
        follow_moves,
      }),
    );
    return (await loadPlan(f.config, f.home, f.state)).followMoves;
  };
  expect(await attempt(["Videos/OBS", "Videos", "Videos/"])).toEqual([
    "Videos",
  ]);
  expect(await attempt(["Videos/OBS"])).toEqual(["Videos/OBS"]);
  for (const bad of ["Documents", ".", "Videos/OBS/a.mp4", "../x", "Videos/*"])
    await expect(attempt([bad])).rejects.toThrow();
});

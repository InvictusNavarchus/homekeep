import { expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { cli, fixture, put, run, tree } from "./support.ts";

async function withVideos() {
  const f = await fixture();
  await put(join(f.videos, "a.mp4"), "one");
  await put(join(f.videos, "b.mp4"), "two");
  return f;
}

test("--dry-run does not consume the argument after it", async () => {
  const f = await withVideos();
  expect((await run(f, ["backup"])).code).toBe(0);
  for (const args of [
    ["free", "--dry-run", "Videos/a.mp4", "Videos/b.mp4"],
    ["--dry-run", "free", "Videos/a.mp4", "Videos/b.mp4"],
  ]) {
    const result = await run(f, args, { input: "y\n" });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Dry run completed; 2 file(s)");
  }
  expect(await tree(f.videos)).toEqual(["a.mp4", "b.mp4"]);
  await put(join(f.home, "extra"), "preview");
  const preview = await run(f, ["backup", "--dry-run", "extra"]);
  expect(preview.code).toBe(0);
  expect(preview.stdout + preview.stderr).toContain("Selections: extra;");
  expect(await tree(f.remote)).toEqual(["Videos/a.mp4", "Videos/b.mp4"]);
});

test("plan and backup replace selections for one run and keep home-relative paths", async () => {
  const f = await fixture({
    exclude: ["**/skip/**"],
    expect_audio: ["Videos/meetings"],
  });
  const cwd = join(f.home, "Other folder");
  await put(join(cwd, "notes"), "text");
  await put(join(cwd, "skip/private"), "excluded");
  await put(join(f.videos, "one"), "one");
  await put(join(f.videos, "two"), "two");
  const plan = await run(f, ["plan", "."], { cwd });
  expect(plan.code).toBe(0);
  expect(plan.stdout).toContain(`Other folder -> ${f.remote}/Other folder`);
  expect(plan.stdout).not.toContain("Videos");
  expect(
    (await run(f, ["backup", ".", join(f.videos, "one")], { cwd })).code,
  ).toBe(0);
  expect(await tree(f.remote)).toEqual(["Other folder/notes", "Videos/one"]);
  expect((await run(f, ["backup"])).code).toBe(0);
  expect(await tree(f.stored)).toEqual(["one", "two"]);
});

test("only complete tracked selections update move history", async () => {
  const f = await withVideos();
  const record = Bun.file(join(f.state, "known-files.json"));
  expect((await run(f, ["backup", f.videos])).code).toBe(0);
  const before = await record.text();
  await put(join(f.videos, "meetings/new"), "new");
  expect((await run(f, ["backup", "./meetings"], { cwd: f.videos })).code).toBe(
    0,
  );
  expect(await record.text()).toBe(before);
  expect(await tree(f.stored)).toEqual(["a.mp4", "b.mp4", "meetings/new"]);
});

test("invalid targets abort the whole backup before copying", async () => {
  const f = await withVideos();
  await symlink(f.videos, join(f.home, "link"));
  for (const path of [
    "",
    f.remote,
    "../remote",
    "link/a.mp4",
    "missing",
    "bad\nname",
  ]) {
    expect((await run(f, ["backup", "Videos", path])).code).toBe(1);
  }
  expect(await tree(f.remote)).toEqual([]);
});

test("--dry-run with a value is rejected instead of running for real", async () => {
  const f = await withVideos();
  for (const value of ["0", "false", "yes"]) {
    const result = await run(f, ["backup", `--dry-run=${value}`]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--dry-run does not take a value");
  }
  expect(await tree(f.stored)).toEqual([]);
});

test("arguments after -- are used or rejected, never dropped", async () => {
  const f = await withVideos();
  const extra = await run(f, ["backup", "--", "--dry-run"]);
  expect(extra.code).toBe(1);
  expect(extra.stderr).toContain(join(f.home, "--dry-run"));
  expect(await tree(f.stored)).toEqual([]);

  await put(join(f.videos, "-w.mp4"), "dash");
  expect((await run(f, ["backup"])).code).toBe(0);
  const freed = await run(f, ["free", "a.mp4", "--", "-w.mp4"], {
    input: "y\n",
    cwd: f.videos,
  });
  expect(freed.code).toBe(0);
  expect(await tree(f.videos)).toEqual(["b.mp4"]);
});

test("--version is rejected with a command and works alone", async () => {
  const f = await withVideos();
  for (const flag of ["-v", "--version"]) {
    const result = await run(f, ["backup", flag]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--version cannot be used with a command");
    expect((await run(f, [flag])).code).toBe(0);
  }
  expect(await tree(f.stored)).toEqual([]);
});

test("options without a command fail, while --help succeeds", async () => {
  const f = await withVideos();
  for (const args of [[], ["--bogus"], ["--bogus", "backup"]]) {
    const result = await run(f, args);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No command given");
  }
  for (const args of [["--help"], ["backup", "--help"]])
    expect((await run(f, args)).code).toBe(0);
  const bare = Bun.spawnSync([process.execPath, cli], { env: f.env });
  expect(bare.exitCode).toBe(0);
  expect(bare.stdout.toString()).toContain("Usage:");
});

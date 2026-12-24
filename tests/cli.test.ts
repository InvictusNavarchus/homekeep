import { expect, test } from "bun:test";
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
  const extra = await run(f, ["backup", "--dry-run", "extra"]);
  expect(extra.code).toBe(1);
  expect(extra.stderr).toContain("Unused args: `extra`");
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
  expect(extra.stderr).toContain("Unused args: `--dry-run`");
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

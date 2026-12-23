import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadPlan } from "../src/config.ts";
import { acquireLock } from "../src/lock.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const cli = resolve(import.meta.dir, "../src/cli.ts");

async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}
const exists = (path: string) => Bun.file(path).exists();

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "homekeep-archive-"));
  roots.push(root);
  const home = join(root, "home");
  const f = {
    root,
    home,
    state: join(home, ".local/state/homekeep"),
    outbox: join(home, "Videos/to-archive"),
    backup: join(root, "remote/backup"),
    archive: join(root, "remote/archive"),
    config: join(root, "config.toml"),
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local/state"),
      RCLONE_CONFIG: join(root, "rclone.conf"),
    } as NodeJS.ProcessEnv,
  };
  for (const path of [f.outbox, f.backup, f.archive])
    await mkdir(path, { recursive: true });
  await writeFile(
    f.config,
    Bun.TOML.stringify({
      destination: f.backup,
      paths: ["Videos"],
      archive: { source: "Videos/to-archive", destination: f.archive },
    }),
  );
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function run(
  f: Fixture,
  args: string[],
  input = "",
  env: NodeJS.ProcessEnv = f.env,
) {
  const child = Bun.spawn(
    [process.execPath, cli, ...args, "--config", f.config],
    { env, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

// Runs real rclone, with `script` able to act before or instead of it.
async function wrapRclone(f: Fixture, script: string) {
  const bin = join(f.root, "bin");
  await mkdir(bin, { recursive: true });
  const path = join(bin, "rclone");
  await writeFile(
    path,
    `#!${process.execPath}\nconst args = process.argv.slice(2);\n${script}\nconst child = Bun.spawn([${JSON.stringify(Bun.which("rclone"))}, ...args], { stdio: ["inherit", "inherit", "inherit"] });\nprocess.exitCode = await child.exited;\n`,
  );
  await chmod(path, 0o755);
  return { ...f.env, PATH: `${bin}:${process.env.PATH}` };
}

test("renamed and moved files are matched by content, moved remotely, and deleted locally", async () => {
  const f = await fixture();
  await put(join(f.home, "Videos/OBS/keep.mp4"), "still recording here");
  await put(join(f.backup, "Videos/OBS/2026-12-22 19-16-35.mp4"), "meeting");
  await put(join(f.backup, "Videos/OBS/keep.mp4"), "still recording here");
  const name = "meetings/2026-12-22 19-16-35 #1 [x] {y} (17:08.2).mp4";
  await put(join(f.outbox, name), "meeting");
  const env = await wrapRclone(
    f,
    `if (args[0] === "copyto") { console.error("must not upload"); process.exit(1); }`,
  );
  const result = await run(f, ["archive"], "y\n", env);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("matched in backup -> move");
  expect(await readFile(join(f.archive, name), "utf8")).toBe("meeting");
  expect(await exists(join(f.outbox, name))).toBe(false);
  expect(
    await exists(join(f.backup, "Videos/OBS/2026-12-22 19-16-35.mp4")),
  ).toBe(false);
  expect(await exists(join(f.home, "Videos/OBS/keep.mp4"))).toBe(true);
  expect(await exists(join(f.backup, "Videos/OBS/keep.mp4"))).toBe(true);
  expect(await readdir(join(f.outbox))).toEqual(["meetings"]);
  // The next backup must not bring the archived file back.
  expect((await run(f, ["backup"])).stdout).toContain("transfers=0");
});

test("files missing from the backup are uploaded straight to the archive", async () => {
  const f = await fixture();
  await put(join(f.backup, "Videos/other.mp4"), "samesize");
  await put(join(f.outbox, "new/edited.mp4"), "newbytes");
  const result = await run(f, ["archive"], "yes\n");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("not in backup -> upload");
  expect(await readFile(join(f.archive, "new/edited.mp4"), "utf8")).toBe(
    "newbytes",
  );
  expect(await exists(join(f.outbox, "new/edited.mp4"))).toBe(false);
  expect(await exists(join(f.backup, "Videos/other.mp4"))).toBe(true);
});

test("dry run, a refusal, and closed input change nothing", async () => {
  const f = await fixture();
  await put(join(f.backup, "Videos/a.mp4"), "video");
  await put(join(f.outbox, "a.mp4"), "video");
  for (const [args, input, code] of [
    [["archive", "--dry-run"], "y\n", 0],
    [["archive"], "n\n", 1],
    [["archive"], "\n", 1],
    [["archive"], "", 1],
  ] as const) {
    const result = await run(f, [...args], input);
    expect(result.code).toBe(code);
    expect(result.stdout).toContain("a.mp4 (5 B): matched in backup -> move");
    expect(await exists(join(f.outbox, "a.mp4"))).toBe(true);
    expect(await exists(join(f.backup, "Videos/a.mp4"))).toBe(true);
    expect(await readdir(f.archive)).toEqual([]);
  }
});

test("an occupied archive name is skipped without affecting other files", async () => {
  const f = await fixture();
  await put(join(f.archive, "same-size.mp4"), "old1");
  await put(join(f.archive, "other-size.mp4"), "old");
  await put(join(f.outbox, "same-size.mp4"), "new1");
  await put(join(f.outbox, "other-size.mp4"), "longer");
  await put(join(f.outbox, "fine.mp4"), "fine");
  const result = await run(f, ["archive"], "y\n");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("same-size.mp4 (4 B): SKIPPED");
  expect(result.stderr).toContain("other-size.mp4 (6 B): SKIPPED");
  expect(await readFile(join(f.archive, "same-size.mp4"), "utf8")).toBe("old1");
  expect(await readFile(join(f.archive, "other-size.mp4"), "utf8")).toBe("old");
  expect((await readdir(f.outbox)).sort()).toEqual([
    "other-size.mp4",
    "same-size.mp4",
  ]);
  expect(await exists(join(f.archive, "fine.mp4"))).toBe(true);
});

test("a name taken after the preview is neither overwritten nor trusted", async () => {
  const f = await fixture();
  await put(join(f.backup, "Videos/a.mp4"), "mine");
  await put(join(f.outbox, "a.mp4"), "mine");
  const env = await wrapRclone(
    f,
    `if (args[0] === "moveto") await Bun.write(${JSON.stringify(join(f.archive, "a.mp4"))}, "else");`,
  );
  const result = await run(f, ["archive"], "y\n", env);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("does not match this file");
  expect(await readFile(join(f.archive, "a.mp4"), "utf8")).toBe("else");
  expect(await exists(join(f.outbox, "a.mp4"))).toBe(true);
  expect(await exists(join(f.backup, "Videos/a.mp4"))).toBe(true);
});

test("local files survive a failed move, a missing result, and a late edit", async () => {
  for (const [script, reason] of [
    [`if (args[0] === "moveto") process.exit(5);`, "rclone exit 5"],
    [`if (args[0] === "moveto") process.exit(0);`, "not found in the archive"],
    [
      `if (args[0] === "moveto") await Bun.write(process.env.HOME + "/Videos/to-archive/a.mp4", "edit!");`,
      "changed since it was checked",
    ],
  ] as const) {
    const f = await fixture();
    await put(join(f.backup, "Videos/a.mp4"), "video");
    await put(join(f.outbox, "a.mp4"), "video");
    const result = await run(
      f,
      ["archive"],
      "y\n",
      await wrapRclone(f, script),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Kept local file a.mp4: `);
    expect(result.stderr).toContain(reason);
    expect(await exists(join(f.outbox, "a.mp4"))).toBe(true);
  }
});

test("a rerun finishes files already moved by an interrupted run", async () => {
  const f = await fixture();
  await put(join(f.archive, "talks/a.mp4"), "video");
  await put(join(f.outbox, "talks/a.mp4"), "video");
  const result = await run(f, ["archive"], "y\n");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("already in archive -> verify");
  expect(await exists(join(f.archive, "talks/a.mp4"))).toBe(true);
  expect(await exists(join(f.outbox, "talks/a.mp4"))).toBe(false);
});

test("the backup of a file still on this machine is copied, not taken away", async () => {
  const f = await fixture();
  await put(join(f.home, "Videos/OBS/a.mp4"), "video");
  await put(join(f.outbox, "copy.mp4"), "video");
  await run(f, ["backup"]);
  const result = await run(f, ["archive"], "y\n");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("original still on this machine -> copy");
  expect(await exists(join(f.archive, "copy.mp4"))).toBe(true);
  expect(await exists(join(f.backup, "Videos/OBS/a.mp4"))).toBe(true);
  expect(await exists(join(f.home, "Videos/OBS/a.mp4"))).toBe(true);
});

test("identical backups and dropped timestamps are reported", async () => {
  const f = await fixture();
  await put(join(f.backup, "Videos/OBS/2026-12-15 20-46-14.mp4"), "fara");
  await put(join(f.backup, "Videos/OBS/transcribed/fara.mp4"), "fara");
  await put(join(f.outbox, "fara.mp4"), "fara");
  const one = await run(f, ["archive", "--dry-run"]);
  expect(one.stderr).toContain('the new name drops "2026-12-15 20-46-14"');
  expect(one.stderr).toContain(
    "an identical copy stays in the backup: Videos/OBS/transcribed/fara.mp4",
  );
  // Archiving both leaves nothing behind, so there is nothing to report.
  await put(join(f.outbox, "2026-12-15 20-46-14 fara.mp4"), "fara");
  const both = await run(f, ["archive"], "y\n");
  expect(both.code).toBe(0);
  expect(both.stderr).not.toContain("identical copy");
  expect((await readdir(f.archive)).length).toBe(2);
  expect(await readdir(join(f.backup, "Videos/OBS"))).toEqual(["transcribed"]);
});

test("hidden files and symlinks are left alone; an absent folder is not an error", async () => {
  const f = await fixture();
  await put(join(f.outbox, ".directory"), "metadata");
  await put(join(f.home, "Videos/real.mp4"), "video");
  await symlink(join(f.home, "Videos/real.mp4"), join(f.outbox, "link.mp4"));
  const result = await run(f, ["archive"], "y\n");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Nothing to archive");
  expect(result.stderr).toContain("link.mp4");
  expect((await readdir(f.outbox)).sort()).toEqual([".directory", "link.mp4"]);
  await rm(f.outbox, { recursive: true });
  expect((await run(f, ["archive"])).code).toBe(0);
});

test("backups skip the archive source and share its lock", async () => {
  const f = await fixture();
  await put(join(f.outbox, "waiting.mp4"), "video");
  await put(join(f.home, "Videos/OBS/a.mp4"), "video");
  expect((await run(f, ["backup"])).code).toBe(0);
  expect(await readdir(join(f.backup, "Videos"))).toEqual(["OBS"]);
  const release = await acquireLock(f.state);
  try {
    expect((await run(f, ["archive"], "y\n")).code).toBe(75);
  } finally {
    await release();
  }
  expect(await exists(join(f.outbox, "waiting.mp4"))).toBe(true);
});

test("cancelling a transfer keeps the local file and releases the lock", async () => {
  const f = await fixture();
  await put(join(f.outbox, "a.mp4"), "video");
  const env = await wrapRclone(
    f,
    `if (args[0] === "copyto") { console.log("uploading"); await Bun.sleep(30_000); }`,
  );
  const child = Bun.spawn(
    [process.execPath, cli, "archive", "--config", f.config],
    { env, stdin: Buffer.from("y\n"), stdout: "pipe", stderr: "pipe" },
  );
  const stderr = new Response(child.stderr).text();
  let output = "";
  for await (const chunk of child.stdout) {
    output += new TextDecoder().decode(chunk);
    if (output.includes("rclone: uploading")) child.kill("SIGTERM");
  }
  expect(await child.exited).toBe(143);
  expect(await stderr).toContain("Cancelled (SIGTERM)");
  expect(await exists(join(f.outbox, "a.mp4"))).toBe(true);
  await (
    await acquireLock(f.state)
  )();
});

test("archive locations that could lose or re-upload files are rejected", async () => {
  const f = await fixture();
  const attempt = async (
    archive: { source: string; destination: string },
    destination = "drive:backup/laptop",
    paths = ["Videos"],
  ) => {
    await writeFile(
      f.config,
      Bun.TOML.stringify({ destination, paths, archive }),
    );
    return loadPlan(f.config, f.home, f.state);
  };
  const source = "Videos/to-archive";
  expect(
    (await attempt({ source, destination: "drive:video-archive" })).archive,
  ).toEqual({ source, destination: "drive:video-archive" });
  for (const [destination, message] of [
    ["other:video-archive", "same remote"],
    ["drive:backup/laptop/archive", "overlap"],
    ["drive:/backup//laptop/", "overlap"],
    ["drive:backup", "overlap"],
    ["drive:", "overlap"],
    ["drive:x/../backup/laptop", "must not contain .."],
    ["relative/path", "named rclone"],
  ] as const)
    await expect(attempt({ source, destination })).rejects.toThrow(message);
  await symlink(join(f.home, "Videos"), join(f.home, "linked"));
  for (const [bad, message] of [
    [".", "below home"],
    ["../out", "Unsupported"],
    ["Videos/*", "Unsupported"],
    ["linked/to-archive", "symlink"],
    [".local", "state"],
    ["Videos", "selected path"],
  ] as const)
    await expect(
      attempt({ source: bad, destination: "drive:video-archive" }),
    ).rejects.toThrow(message);
});

test("archiving without configuration explains what is missing", async () => {
  const f = await fixture();
  await writeFile(
    f.config,
    Bun.TOML.stringify({ destination: f.backup, paths: ["Videos"] }),
  );
  const result = await run(f, ["archive"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("[archive]");
});

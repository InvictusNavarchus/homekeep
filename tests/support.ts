import { afterEach } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
export const cli = resolve(import.meta.dir, "../src/cli.ts");

export async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}
export const exists = (path: string) => Bun.file(path).exists();

// Every file below a folder, for asserting on exact contents.
export async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort();
}

export async function fixture(config: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "homekeep-videos-"));
  roots.push(root);
  const home = join(root, "home");
  const f = {
    root,
    home,
    state: join(home, ".local/state/homekeep"),
    videos: join(home, "Videos"),
    remote: join(root, "remote"),
    stored: join(root, "remote/Videos"),
    config: join(root, "config.toml"),
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local/state"),
      RCLONE_CONFIG: join(root, "rclone.conf"),
    } as NodeJS.ProcessEnv,
  };
  await mkdir(f.videos, { recursive: true });
  await mkdir(f.stored, { recursive: true });
  await writeFile(
    f.config,
    Bun.TOML.stringify({
      destination: f.remote,
      paths: ["Videos"],
      follow_moves: ["Videos"],
      ...config,
    }),
  );
  return f;
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function run(
  f: Fixture,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
) {
  const child = Bun.spawn(
    [process.execPath, cli, "--config", f.config, ...args],
    {
      env: options.env ?? f.env,
      cwd: options.cwd ?? f.home,
      stdin: Buffer.from(options.input ?? ""),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

// Runs real rclone, with `script` able to act before or instead of it.
export async function wrapRclone(f: Fixture, script: string) {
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

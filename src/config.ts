import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { z } from "zod";

const line = z
  .string()
  .min(1)
  .refine(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Config strings must exclude control characters.
    (value) => !/[\x00-\x1f\x7f]/.test(value),
    "must not contain control characters",
  );
const destination = line.refine(
  (value) =>
    value.trim() === value && !value.startsWith(":") && !value.startsWith("-"),
  "use a named remote or an absolute local path",
);
export const configSchema = z.strictObject({
  destination,
  paths: z.array(line).min(1),
  exclude: z.array(line).default([]),
  follow_moves: z.array(line).default([]),
  expect_audio: z.array(line).default([]),
  rclone: z
    .strictObject({
      transfers: z.number().int().positive().default(4),
      checkers: z.number().int().positive().default(8),
      stats_seconds: z.number().int().positive().default(30),
    })
    .prefault({}),
  logging: z
    .strictObject({
      enabled: z.boolean().default(true),
      retention_days: z.number().int().positive().default(30),
    })
    .prefault({}),
});
export type Config = z.infer<typeof configSchema>;
export type Selection = { path: string; directory: boolean };
export type Plan = {
  config: Config;
  home: string;
  state: string;
  selections: Selection[];
  // Home-relative folders, none inside another.
  followMoves: string[];
  // Home-relative folders, which may not exist.
  expectAudio: string[];
};

export function locations() {
  const home = homedir();
  for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME"]) {
    const value = process.env[key];
    if (value && !isAbsolute(value))
      throw new Error(`${key} must be an absolute path`);
  }
  return {
    home,
    config: join(
      process.env.XDG_CONFIG_HOME || join(home, ".config"),
      "homekeep/config.toml",
    ),
    state: join(
      process.env.XDG_STATE_HOME || join(home, ".local/state"),
      "homekeep",
    ),
  };
}

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

// Resolve existing ancestors without creating anything during `plan`.
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // An existing dangling symlink is not a missing directory we can append.
    const entry = await lstat(path).catch(
      (statError: NodeJS.ErrnoException) => {
        if (statError.code !== "ENOENT") throw statError;
        return undefined;
      },
    );
    if (entry) throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

// Restrict destinations to explicit locations, avoiding accidental cwd-relative copies
// and inline backend credentials in diagnostic output.
async function checkDestination(value: string, name: string, home: string) {
  if (!isAbsolute(value)) {
    // rclone v1.75.2 fs/fspath configNameRe; commas remain disallowed so
    // inline backend parameters cannot enter through a named destination.
    if (
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters in remote paths.
      !/^[\w\p{L}\p{N}.+@]+(?:[ -]+[\w\p{L}\p{N}.+@-]+)*:[^\x00-\x1f]*$/u.test(
        value,
      )
    )
      throw new Error(
        `${name} must be a named rclone remote:path or an absolute local path`,
      );
    return;
  }
  // Requiring an existing local destination also catches mistyped drive paths.
  const path = await realpath(value);
  if (inside(home, path) || inside(path, home))
    throw new Error(
      `local ${name} must be outside the home directory and must not contain it`,
    );
  if (!(await lstat(path)).isDirectory())
    throw new Error(`local ${name} must be a directory`);
}

// Reject rclone glob metacharacters rather than silently broadening literal selections.
function checkLiteral(path: string) {
  if (
    path.trim() !== path ||
    isAbsolute(path) ||
    path.split("/").includes("..") ||
    /[?*[\]{}\\]/.test(path)
  )
    throw new Error(`Unsupported home-relative literal path: ${path}`);
}

async function resolveLocal(path: string, home: string): Promise<Selection> {
  checkLiteral(path);
  const absolute = resolve(home, path);
  const canonical = await realpath(absolute);
  if (!inside(home, canonical))
    throw new Error(`Selected path escapes home: ${path}`);
  // rclone does not follow symlinks, including a symlink in a selected parent path.
  if (canonical !== absolute)
    throw new Error(`Selected path traverses a symlink: ${path}`);
  const stat = await lstat(absolute);
  if (!stat.isFile() && !stat.isDirectory())
    throw new Error(`Unsupported source type: ${path}`);
  return { path: relative(home, absolute), directory: stat.isDirectory() };
}

export async function loadPlan(
  configPath: string,
  home: string,
  state: string,
  targets: string[] = [],
): Promise<Plan> {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(await readFile(configPath, "utf8"));
  } catch {
    throw new Error(`Cannot read or parse TOML configuration: ${configPath}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
        .join("\n"),
    );
  }
  const config = parsed.data;
  home = await realpath(home);
  state = await canonicalPath(resolve(state));
  await checkDestination(config.destination, "destination", home);
  if (targets.length) {
    config.paths = targets.map((target) => {
      if (!target) throw new Error("Paths must not be empty");
      const absolute = resolve(target);
      if (!inside(home, absolute))
        throw new Error(`Selected path escapes home: ${target}`);
      const path = relative(home, absolute) || ".";
      if (!line.safeParse(path).success)
        throw new Error("Selected path contains control characters");
      return path;
    });
  }
  const selections: Selection[] = [];
  for (const path of new Set(config.paths))
    selections.push(await resolveLocal(path, home));
  const covers = (path: string) =>
    selections.some(
      (item) =>
        item.directory && inside(resolve(home, item.path), resolve(home, path)),
    );
  // A partial listing would replace the shared record for all tracked folders.
  const trackMoves = !targets.length || config.follow_moves.every(covers);
  const followed: string[] = [];
  for (const path of trackMoves ? config.follow_moves : []) {
    const folder = await resolveLocal(path, home);
    if (!folder.directory || !covers(folder.path))
      throw new Error(`follow_moves must name a backed-up folder: ${path}`);
    followed.push(folder.path);
  }
  const followMoves = [...new Set(followed)].filter(
    (path) =>
      !followed.some(
        (other) =>
          other !== path && inside(resolve(home, other), resolve(home, path)),
      ),
  );
  // These only affect a warning, so a folder that was emptied and removed must
  // not stop backups.
  const expectAudio = config.expect_audio
    .filter((path) => !targets.length || covers(path))
    .map((path) => {
      checkLiteral(path);
      const absolute = resolve(home, path);
      if (!covers(path))
        throw new Error(
          `expect_audio must be inside a selected folder: ${path}`,
        );
      return relative(home, absolute);
    });
  return { config, home, state, selections, followMoves, expectAudio };
}

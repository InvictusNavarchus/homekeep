import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { inside, type Plan } from "./config.ts";
import { type Hashed, hashFile, identity } from "./files.ts";
import { acquireLock } from "./lock.ts";
import { RunLog } from "./log.ts";
import { forgetFiles } from "./moves.ts";
import { type Entry, list } from "./rclone.ts";

// Paths are home-relative, which is also their location at the destination.
type LocalFile = { path: string; absolute: string; size: number };
type Verified = LocalFile & { hashed: Hashed };
type Kept = { path: string; reason: string };

const keptShown = 20;
const video = /\.(mp4|mkv|mov|webm)$/i;

function formatSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${unit ? bytes.toFixed(1) : bytes} ${units[unit]}`;
}

async function resolveTargets(plan: Plan, paths: string[]): Promise<string[]> {
  const targets: string[] = [];
  for (const path of paths) {
    // resolve("") is the current directory, so an unset shell variable would select it.
    if (!path) throw new Error("Paths must not be empty");
    const absolute = resolve(path);
    if ((await lstat(absolute)).isSymbolicLink())
      throw new Error(`Symlinks are not backed up: ${path}`);
    const canonical = await realpath(absolute);
    if (
      !plan.selections.some((item) =>
        item.directory
          ? inside(join(plan.home, item.path), canonical)
          : join(plan.home, item.path) === canonical,
      )
    )
      throw new Error(`Not part of the backup: ${path}`);
    targets.push(canonical);
  }
  return targets;
}

async function scan(plan: Plan, targets: string[]) {
  const files = new Map<string, LocalFile>();
  const kept = new Map<string, Kept>();
  const required = new Set(
    plan.selections.filter((item) => !item.directory).map((item) => item.path),
  );
  const visit = async (absolute: string) => {
    const path = relative(plan.home, absolute);
    const stat = await lstat(absolute);
    if (stat.isDirectory()) {
      for (const name of (await readdir(absolute)).sort())
        await visit(join(absolute, name));
    } else if (!stat.isFile())
      kept.set(path, { path, reason: "links and special files are kept" });
    else if (required.has(path))
      kept.set(path, { path, reason: "named in the configured paths" });
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Control characters cannot be represented in rclone's line-based file list.
    else if (/[\x00-\x1f\x7f]/.test(path))
      kept.set(path, { path, reason: "unsupported characters in its name" });
    else files.set(path, { path, absolute, size: stat.size });
  };
  for (const target of targets) await visit(target);
  return { files: [...files.values()], kept: [...kept.values()] };
}

// More than one entry means the remote holds duplicates; all of them must match.
async function stored(plan: Plan, files: LocalFile[], signal: AbortSignal) {
  const entries = new Map<string, Entry[]>();
  if (!files.length) return entries;
  for (const entry of await list(plan.config.destination, signal, {
    only: files.map((file) => file.path),
  }))
    entries.set(entry.Path, [...(entries.get(entry.Path) ?? []), entry]);
  return entries;
}

const matches = (entries: Entry[] | undefined, size: number, md5: string) =>
  !!entries?.length &&
  entries.every((entry) => entry.Size === size && entry.Hashes?.md5 === md5);

async function verify(plan: Plan, files: LocalFile[], signal: AbortSignal) {
  const backups = await stored(plan, files, signal);
  const ready: Verified[] = [];
  const kept: Kept[] = [];
  for (const file of files) {
    const entries = backups.get(file.path);
    const keep = (reason: string) => kept.push({ path: file.path, reason });
    if (!entries) {
      keep("not backed up at this path yet; run a backup first");
      continue;
    }
    if (entries.some((entry) => entry.Size !== file.size)) {
      keep("its backup is different; run a backup first");
      continue;
    }
    if (entries.some((entry) => !entry.Hashes?.md5)) {
      keep("the destination has no checksum for it");
      continue;
    }
    try {
      const hashed = await hashFile(file.absolute, signal);
      if (matches(entries, file.size, hashed.md5))
        ready.push({ ...file, hashed });
      else keep("its backup is different; run a backup first");
    } catch (error) {
      signal.throwIfAborted();
      keep(error instanceof Error ? error.message : "it could not be read");
    }
  }
  return { ready, kept };
}

function describe(ready: Verified[], kept: Kept[], log: RunLog) {
  for (const file of ready)
    log.write(`  ${file.path} (${formatSize(file.size)}): backed up -> delete`);
  for (const file of kept.slice(0, keptShown))
    log.write(`  ${file.path}: KEPT, ${file.reason}`, "stderr");
  if (kept.length > keptShown)
    log.write(`  ... and ${kept.length - keptShown} more kept`, "stderr");
}

// Videos in the configured folders whose audio was not extracted beside them.
async function withoutAudio(plan: Plan, files: LocalFile[]) {
  const missing: LocalFile[] = [];
  for (const file of files) {
    if (
      !video.test(file.path) ||
      !plan.expectAudio.some((folder) =>
        inside(join(plan.home, folder), file.absolute),
      )
    )
      continue;
    const audio = `${file.absolute.slice(0, -extname(file.absolute).length)}.m4a`;
    const stat = await lstat(audio).catch(() => undefined);
    if (!stat?.isFile() || !stat.size) missing.push(file);
  }
  return missing;
}

// Anything except an explicit yes, including closed input, declines.
async function confirm(
  question: string,
  signal: AbortSignal,
): Promise<boolean> {
  process.stdout.write(`${question} [y/N] `);
  // terminal: false leaves Ctrl+C to the process signal handlers.
  const input = createInterface({ input: process.stdin, terminal: false });
  try {
    return await new Promise<boolean>((resolve) => {
      input.once("line", (line) => resolve(/^y(es)?$/i.test(line.trim())));
      input.once("close", () => resolve(false));
      signal.addEventListener("abort", () => resolve(false), { once: true });
    });
  } finally {
    input.close();
    process.stdin.destroy();
  }
}

export async function free(
  plan: Plan,
  paths: string[],
  dryRun: boolean,
): Promise<number> {
  const targets = await resolveTargets(plan, paths);
  // Held through the prompt: a backup in between could replace what was checked.
  const release = await acquireLock(plan.state);
  const log = new RunLog(plan.state, plan.config.logging.enabled);
  const controller = new AbortController();
  const { signal } = controller;
  let received: "SIGINT" | "SIGTERM" | undefined;
  const stop = (name: "SIGINT" | "SIGTERM") => {
    received ??= name;
    controller.abort();
  };
  const interrupt = () => stop("SIGINT");
  const terminate = () => stop("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const deleted: string[] = [];
  const cancelled = () => {
    log.write(
      `Cancelled (${received}); ${deleted.length} file(s) were deleted locally, the rest are kept.`,
      "stderr",
    );
    return received === "SIGINT" ? 130 : 143;
  };
  try {
    if (log.path) log.write(`Log: ${log.path}`);
    const found = await scan(plan, targets);
    // Shown before the slow check, so there is no wait to learn about it.
    const silent = await withoutAudio(plan, found.files);
    if (silent.length) {
      log.write(
        `WARNING: no .m4a audio beside ${silent.length} video(s):`,
        "stderr",
      );
      for (const file of silent) log.write(`  ${file.path}`, "stderr");
      log.write(
        "Extract it first if you want to keep the audio on this machine.",
        "stderr",
      );
    }
    const total = found.files.reduce((sum, file) => sum + file.size, 0);
    log.write(
      `Checking ${found.files.length} file(s), ${formatSize(total)}, against ${plan.config.destination}`,
    );
    const checked = await verify(plan, found.files, signal);
    if (received) return cancelled();
    const { ready } = checked;
    const kept = [...found.kept, ...checked.kept];
    describe(ready, kept, log);
    // The list above may have scrolled away, or audio been extracted since.
    const unextracted = (await withoutAudio(plan, ready)).length;
    if (unextracted)
      log.write(
        `WARNING: ${unextracted} of the videos to delete still have no .m4a audio, as listed at the start.`,
        "stderr",
      );
    const size = formatSize(ready.reduce((sum, file) => sum + file.size, 0));
    if (dryRun) {
      log.write(
        `Dry run completed; ${ready.length} file(s), ${size}, would be deleted from this machine; kept=${kept.length}`,
      );
      return 0;
    }
    if (!ready.length) {
      log.write("Nothing to delete.");
      return kept.length ? 1 : 0;
    }
    const agreed = await confirm(
      `Permanently delete ${ready.length} file(s) (${size}) from this machine? The backup will be the only copy.`,
      signal,
    );
    if (received) return cancelled();
    if (!agreed) {
      log.write("Declined; nothing was changed.");
      return 1;
    }
    // The question may have been open for hours, and the remote is editable elsewhere.
    const backups = await stored(plan, ready, signal);
    for (const file of ready) {
      if (received) return cancelled();
      try {
        if (!matches(backups.get(file.path), file.size, file.hashed.md5))
          throw new Error("its backup changed since it was checked");
        if ((await identity(file.absolute)) !== file.hashed.identity)
          throw new Error("it changed since it was checked");
        await unlink(file.absolute);
        deleted.push(file.path);
        log.write(`Deleted locally: ${file.path}`);
      } catch (error) {
        log.write(
          `Kept ${file.path}: ${error instanceof Error ? error.message : "unexpected error"}`,
          "stderr",
        );
      }
    }
    const failed = ready.length - deleted.length;
    log.write(
      `Free finished; deleted=${deleted.length}; kept=${kept.length + failed}`,
      failed ? "stderr" : "stdout",
    );
    return kept.length || failed ? 1 : 0;
  } catch (error) {
    if (received) return cancelled();
    log.write(
      `Free failed: ${error instanceof Error ? error.message : "unexpected error"}`,
      "stderr",
    );
    return 1;
  } finally {
    if (deleted.length)
      await forgetFiles(plan, deleted).catch(() =>
        log.write("Warning: could not update the known files.", "stderr"),
      );
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    log.close();
    await release();
  }
}

import { createReadStream } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { inside, type Plan } from "./config.ts";
import { acquireLock } from "./lock.ts";
import { RunLog } from "./log.ts";
import { relayOutput } from "./output.ts";

// Hashes is absent when a backend has no stored checksum for a file.
const entrySchema = z.object({
  Path: z.string(),
  Size: z.number(),
  Hashes: z.object({ md5: z.string().optional() }).nullish(),
});
type Entry = z.infer<typeof entrySchema>;
type LocalFile = { path: string; absolute: string; size: number };
type Hashed = { md5: string; identity: string };
type Item = LocalFile & { hashed?: Hashed; warnings: string[] } & (
    | { action: "move" | "copy"; from: string }
    | { action: "upload" }
    | { action: "archived" }
    | { action: "conflict"; reason: string }
  );

const dateInName = /\d{4}-?\d{2}-?\d{2}(?:[ _T-]\d{2}[-.:]?\d{2}[-.:]?\d{2})?/;

export function remoteJoin(root: string, path: string): string {
  return root.endsWith(":") || root.endsWith("/")
    ? `${root}${path}`
    : `${root}/${path}`;
}

function formatSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${unit ? bytes.toFixed(1) : bytes} ${units[unit]}`;
}

async function identity(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

async function hashFile(path: string, signal: AbortSignal): Promise<Hashed> {
  const before = await identity(path);
  const hasher = new Bun.CryptoHasher("md5");
  for await (const chunk of createReadStream(path, { signal }))
    hasher.update(chunk);
  if ((await identity(path)) !== before)
    throw new Error("file changed while it was being read");
  return { md5: hasher.digest("hex"), identity: before };
}

async function scan(root: string) {
  const files: LocalFile[] = [];
  const skipped: string[] = [];
  const visit = async (directory: string) => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const path = relative(root, absolute);
      // Hidden files are file-manager metadata.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Control characters cannot be represented in rclone's line-based file list.
      if (entry.name.startsWith(".") || /[\x00-\x1f\x7f]/.test(entry.name))
        skipped.push(path);
      else if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile())
        files.push({ path, absolute, size: (await lstat(absolute)).size });
      else skipped.push(path);
    }
  };
  await visit(root);
  return { files, skipped };
}

async function list(
  root: string,
  signal: AbortSignal,
  only?: string[],
): Promise<Entry[]> {
  signal.throwIfAborted();
  const child = Bun.spawn(
    [
      "rclone",
      "lsjson",
      root,
      "--recursive",
      "--files-only",
      "--hash-type",
      "md5",
      "--no-mimetype",
      ...(only ? ["--files-from-raw", "-"] : []),
    ],
    {
      stdin: only ? new TextEncoder().encode(`${only.join("\n")}\n`) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal,
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal.throwIfAborted();
  // rclone's documented "directory not found": nothing has been stored there yet.
  if (code === 3) return [];
  if (code !== 0)
    throw new Error(
      `Cannot list ${root} (rclone exit ${code}): ${stderr.trim()}`,
    );
  return z.array(entrySchema).parse(JSON.parse(stdout));
}

const matches = (entry: Entry, file: LocalFile, hashed: Hashed) =>
  entry.Size === file.size && entry.Hashes?.md5 === hashed.md5;

async function prepare(
  plan: Plan,
  target: NonNullable<Plan["archive"]>,
  files: LocalFile[],
  signal: AbortSignal,
): Promise<Item[]> {
  // Only this part of the backup can hold copies of files sorted from beside
  // the source, so unrelated backed-up folders are not listed.
  const scope = dirname(target.source) === "." ? "" : dirname(target.source);
  const [backups, existing] = await Promise.all([
    list(
      scope
        ? remoteJoin(plan.config.destination, scope)
        : plan.config.destination,
      signal,
    ),
    list(
      target.destination,
      signal,
      files.map((file) => file.path),
    ),
  ]);
  const claimed = new Set<Entry>();
  const items: Item[] = [];
  const isLocal = async (entry: Entry) => {
    const path = join(plan.home, scope, entry.Path);
    // Backed up before archiving was configured; the local file is leaving too.
    if (inside(join(plan.home, target.source), path)) return false;
    return lstat(path).then(
      () => true,
      () => false,
    );
  };
  for (const file of files) {
    const occupied = existing.filter((entry) => entry.Path === file.path);
    const sameSize = backups.filter((entry) => entry.Size === file.size);
    const base = { ...file, warnings: [] as string[] };
    if (
      !sameSize.length &&
      !occupied.some((entry) => entry.Size === file.size)
    ) {
      items.push(
        occupied.length
          ? {
              ...base,
              action: "conflict",
              reason: "a different file already has this name in the archive",
            }
          : { ...base, action: "upload" },
      );
      continue;
    }
    const hashed = await hashFile(file.absolute, signal);
    if (occupied.length) {
      items.push(
        occupied.every((entry) => matches(entry, file, hashed))
          ? { ...base, hashed, action: "archived" }
          : {
              ...base,
              action: "conflict",
              reason: "a different file already has this name in the archive",
            },
      );
      continue;
    }
    const free: Entry[] = [];
    const inUse: Entry[] = [];
    for (const entry of sameSize) {
      if (claimed.has(entry) || !matches(entry, file, hashed)) continue;
      ((await isLocal(entry)) ? inUse : free).push(entry);
    }
    const match = free[0] ?? inUse[0];
    if (!match) {
      items.push({ ...base, hashed, action: "upload" });
      continue;
    }
    const date = dateInName.exec(basename(match.Path))?.[0];
    if (date && !basename(file.path).includes(date))
      base.warnings.push(
        `the new name drops "${date}" (was ${basename(match.Path)})`,
      );
    if (free[0]) claimed.add(free[0]);
    // A copy whose original path still exists locally backs up that file. Moving
    // it would make the next backup upload the same bytes again.
    items.push({
      ...base,
      hashed,
      action: free[0] ? "move" : "copy",
      from: remoteJoin(
        plan.config.destination,
        scope ? `${scope}/${match.Path}` : match.Path,
      ),
    });
  }
  // Runs after every file has claimed its copy, so only real leftovers are reported.
  for (const item of items) {
    if (!item.hashed) continue;
    for (const entry of backups) {
      if (claimed.has(entry) || !matches(entry, item, item.hashed)) continue;
      if (!(await isLocal(entry)))
        item.warnings.push(
          `an identical copy stays in the backup: ${scope ? `${scope}/` : ""}${entry.Path}`,
        );
    }
  }
  return items;
}

const labels = {
  move: "matched in backup -> move",
  copy: "matched in backup, original still on this machine -> copy",
  upload: "not in backup -> upload",
  archived: "already in archive -> verify",
} as const;

function describe(items: Item[], log: RunLog) {
  for (const item of items) {
    log.write(
      `  ${item.path} (${formatSize(item.size)}): ${item.action === "conflict" ? `SKIPPED, ${item.reason}` : labels[item.action]}`,
      item.action === "conflict" ? "stderr" : "stdout",
    );
    for (const warning of item.warnings)
      log.write(`    Warning: ${warning}`, "stderr");
  }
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

async function transfer(
  item: Exclude<Item, { action: "archived" | "conflict" }>,
  destination: string,
  plan: Plan,
  log: RunLog,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const child = Bun.spawn(
    [
      "rclone",
      item.action === "move" ? "moveto" : "copyto",
      item.action === "upload" ? item.absolute : item.from,
      destination,
      // Never replace an archived file, even one created since the preview.
      // rclone still exits 0 when this skips, so callers must verify.
      "--ignore-existing",
      "--stats",
      `${plan.config.rclone.stats_seconds}s`,
      "--log-level",
      "INFO",
      "--use-json-log",
      "--color",
      "NEVER",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal },
  );
  const [, code] = await Promise.all([relayOutput(child, log), child.exited]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(`rclone exit ${code}`);
}

async function archiveItem(
  item: Exclude<Item, { action: "conflict" }>,
  plan: Plan,
  root: string,
  log: RunLog,
  signal: AbortSignal,
) {
  const hashed = item.hashed ?? (await hashFile(item.absolute, signal));
  if (item.action !== "archived")
    await transfer(item, remoteJoin(root, item.path), plan, log, signal);
  const stored = await list(root, signal, [item.path]);
  if (!stored.length) throw new Error("not found in the archive");
  if (!stored.every((entry) => matches(entry, item, hashed)))
    throw new Error("the archived copy does not match this file");
  if ((await identity(item.absolute)) !== hashed.identity)
    throw new Error("the local file changed since it was checked");
  await unlink(item.absolute);
}

export async function archive(plan: Plan, dryRun: boolean): Promise<number> {
  const target = plan.archive;
  if (!target)
    throw new Error(
      "Archiving is not configured; add an [archive] table with source and destination.",
    );
  // Held through the prompt: a backup in between would invalidate the preview.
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
  const cancelled = () => {
    log.write(
      `Cancelled (${received}). Files not reported as archived are still on this machine; run archive again to continue.`,
      "stderr",
    );
    return received === "SIGINT" ? 130 : 143;
  };
  try {
    if (log.path) log.write(`Log: ${log.path}`);
    const root = join(plan.home, target.source);
    const { files, skipped } = await scan(root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || error.path !== root) throw error;
        return { files: [], skipped: [] };
      },
    );
    for (const path of skipped)
      log.write(
        `Ignoring hidden, linked, or unsupported entry: ${path}`,
        "stderr",
      );
    if (!files.length) {
      log.write(`Nothing to archive in ${root}`);
      return 0;
    }
    log.write(
      `Checking ${files.length} file(s) in ${root} against ${target.destination}`,
    );
    const items = await prepare(plan, target, files, signal);
    if (received) return cancelled();
    describe(items, log);
    const ready = items.filter((item) => item.action !== "conflict");
    const conflicts = items.length - ready.length;
    const size = formatSize(ready.reduce((sum, item) => sum + item.size, 0));
    if (dryRun) {
      log.write(
        `Dry run completed; ${ready.length} file(s), ${size}, would be archived and deleted from this machine; skipped=${conflicts}`,
      );
      return 0;
    }
    if (!ready.length) {
      log.write("Nothing can be archived until the names above change.");
      return 1;
    }
    const agreed = await confirm(
      `Archive ${ready.length} file(s) and permanently delete the local copies (${size})?`,
      signal,
    );
    if (received) return cancelled();
    if (!agreed) {
      log.write("Declined; nothing was changed.");
      return 1;
    }
    let done = 0;
    for (const item of ready) {
      try {
        await archiveItem(item, plan, target.destination, log, signal);
        done++;
        log.write(`Archived and deleted locally: ${item.path}`);
      } catch (error) {
        if (received) return cancelled();
        log.write(
          `Kept local file ${item.path}: ${error instanceof Error ? error.message : "unexpected error"}`,
          "stderr",
        );
      }
    }
    const failed = ready.length - done;
    log.write(
      `Archive finished; archived=${done}; failed=${failed}; skipped=${conflicts}`,
      failed || conflicts ? "stderr" : "stdout",
    );
    return failed || conflicts ? 1 : 0;
  } catch (error) {
    if (received) return cancelled();
    log.write(
      `Archive failed: ${error instanceof Error ? error.message : "unexpected error"}`,
      "stderr",
    );
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    log.close();
    await release();
  }
}

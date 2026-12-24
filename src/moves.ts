import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Plan } from "./config.ts";
import { hashFile } from "./files.ts";
import type { RunLog } from "./log.ts";
import { type Entry, filters, list, remoteJoin, runRclone } from "./rclone.ts";

type Move = { from: string; to: string };

// Files that were on this machine at the last backup. A file missing from the
// remote path but present elsewhere is only a move if its old path was here:
// otherwise downloading a deleted file again would drag its backup along.
const recordSchema = z.object({
  destination: z.string(),
  files: z.array(z.string()),
});
const recordPath = (plan: Plan) => join(plan.state, "known-files.json");

async function readRecord(plan: Plan): Promise<string[] | undefined> {
  try {
    const record = recordSchema.parse(
      JSON.parse(await readFile(recordPath(plan), "utf8")),
    );
    return record.destination === plan.config.destination
      ? record.files
      : undefined;
  } catch {
    // Missing or unreadable: moves are uploaded again, which is always safe.
    return undefined;
  }
}

export async function writeRecord(plan: Plan, files: Iterable<string>) {
  const path = recordPath(plan);
  const temporary = `${path}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({
      destination: plan.config.destination,
      files: [...new Set(files)],
    }),
    { mode: 0o600 },
  );
  await rename(temporary, path);
}

// Deleting a backed-up file is not a move, even if it returns before the next backup.
export async function forgetFiles(plan: Plan, files: string[]) {
  const known = await readRecord(plan);
  const deleted = new Set(files);
  if (known)
    await writeRecord(
      plan,
      known.filter((path) => !deleted.has(path)),
    );
}

const isGone = (path: string) =>
  lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" || error.code === "ENOTDIR",
  );

async function match(
  plan: Plan,
  sources: Entry[],
  targets: Entry[],
  signal: AbortSignal,
): Promise<Move[]> {
  const claimed = new Set<Entry>();
  const moves: Move[] = [];
  for (const target of targets) {
    const sameSize = sources.filter(
      (source) => !claimed.has(source) && source.Size === target.Size,
    );
    if (!sameSize.length) continue;
    const hashed = await hashFile(join(plan.home, target.Path), signal).catch(
      () => undefined,
    );
    signal.throwIfAborted();
    // Still being written, or removed since the listing: leave it to the copy.
    if (!hashed) continue;
    const { md5 } = hashed;
    const same = sameSize.filter((source) => source.Hashes?.md5 === md5);
    const source =
      same.find((item) => basename(item.Path) === basename(target.Path)) ??
      same[0];
    if (!source) continue;
    claimed.add(source);
    moves.push({ from: source.Path, to: target.Path });
  }
  return moves;
}

// Google Drive permits duplicate folder names, so concurrent processes creating
// the same folder could split it. Files that keep their name are moved together
// by one rclone process; renames run one after another.
function batches(moves: Move[]): Move[][] {
  const groups = new Map<string, Move[]>();
  for (const move of moves) {
    const key =
      basename(move.from) === basename(move.to)
        ? `${dirname(move.from)}\0${dirname(move.to)}`
        : `${move.from}\0${move.to}\0`;
    groups.set(key, [...(groups.get(key) ?? []), move]);
  }
  return [...groups.values()];
}

async function apply(plan: Plan, batch: Move[], signal: AbortSignal) {
  const [first] = batch;
  if (!first) return;
  const root = plan.config.destination;
  const renamed = basename(first.from) !== basename(first.to);
  const { code, stderr } = await runRclone(
    renamed
      ? [
          "moveto",
          remoteJoin(root, first.from),
          remoteJoin(root, first.to),
          "--ignore-existing",
        ]
      : [
          "move",
          remoteJoin(root, dirname(first.from)),
          remoteJoin(root, dirname(first.to)),
          "--files-from-raw",
          "-",
          "--ignore-existing",
        ],
    signal,
    renamed
      ? undefined
      : `${batch.map((move) => basename(move.from)).join("\n")}\n`,
  );
  if (code !== 0) throw new Error(`rclone exit ${code}: ${stderr.trim()}`);
}

// Repeat local moves at the destination so the copy that follows finds each file
// already in place. Returns the current local files, to record after the copy.
export async function followMoves(
  plan: Plan,
  temporary: string,
  dryRun: boolean,
  log: RunLog,
  signal: AbortSignal,
): Promise<string[]> {
  const filterPath = join(temporary, "move-filters");
  await writeFile(
    filterPath,
    filters({
      ...plan,
      selections: plan.followMoves.map((path) => ({ path, directory: true })),
    }),
    { mode: 0o600 },
  );
  const local = await list(plan.home, signal, { filterPath, hash: false });
  const current = new Set(local.map((entry) => entry.Path));
  const known = await readRecord(plan);
  if (!known) {
    log.write(
      "No record of an earlier backup; moves are followed from the next backup on.",
    );
    if (!dryRun) await writeRecord(plan, current);
    return [...current];
  }
  const gone = new Set<string>();
  // Files can also leave the listing by being excluded while still present.
  for (const path of known)
    if (!current.has(path) && (await isGone(join(plan.home, path))))
      gone.add(path);
  if (gone.size) {
    const remote = new Map<string, Entry[]>();
    for (const folder of plan.followMoves)
      for (const entry of await list(
        remoteJoin(plan.config.destination, folder),
        signal,
      )) {
        const path = folder ? `${folder}/${entry.Path}` : entry.Path;
        remote.set(path, [
          ...(remote.get(path) ?? []),
          { ...entry, Path: path },
        ]);
      }
    // Empty files all match each other, and duplicates at one path are ambiguous.
    const sources = [...remote.values()]
      .filter((entries) => entries.length === 1)
      .flat()
      .filter((entry) => gone.has(entry.Path) && entry.Size > 0);
    const targets = local.filter(
      (entry) =>
        !remote.has(entry.Path) &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Control characters cannot be represented in rclone's line-based file list.
        !/[\x00-\x1f\x7f]/.test(entry.Path),
    );
    const moves = await match(plan, sources, targets, signal);
    for (const batch of batches(moves)) {
      try {
        if (!dryRun) await apply(plan, batch, signal);
      } catch (error) {
        signal.throwIfAborted();
        for (const move of batch)
          log.write(
            `Warning: could not move ${move.from} in backup; ${move.to} is uploaded instead and the old copy may stay.`,
            "stderr",
          );
        log.write(
          error instanceof Error ? error.message : "unexpected error",
          "stderr",
        );
        continue;
      }
      for (const move of batch)
        log.write(
          `${dryRun ? "Would move" : "Moved"} in backup: ${move.from} -> ${move.to}`,
        );
    }
    if (dryRun && moves.length)
      log.write(
        "The preview below still lists moved files as copies; a real run does not upload them.",
      );
  }
  // Until a backup succeeds, keep old paths so an interrupted run can still
  // recognize its moves, and add new ones that it may have uploaded.
  if (!dryRun) await writeRecord(plan, [...known, ...current]);
  return [...current];
}

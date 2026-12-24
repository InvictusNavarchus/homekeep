import { relative } from "node:path";
import { z } from "zod";
import { inside, type Plan } from "./config.ts";

export function filters(plan: Plan): string {
  const rules: string[] = [];
  if (inside(plan.home, plan.state)) {
    const state = relative(plan.home, plan.state);
    if (!state || /[?*[\]{}\\\r\n]/.test(state))
      throw new Error("State path cannot safely be excluded from home");
    rules.push(`- /${state}/**`);
  }
  // Files here are leaving this machine; backing them up again would recreate
  // the copies that offloading moves away.
  if (plan.offload) rules.push(`- /${plan.offload.source}/**`);
  rules.push(...plan.config.exclude.map((pattern) => `- ${pattern}`));
  for (const item of plan.selections) {
    if (!item.path) rules.push("+ /**");
    else rules.push(`+ /${item.path}${item.directory ? "/**" : ""}`);
  }
  rules.push("- **");
  return `${rules.join("\n")}\n`;
}

export function copyArgs(
  plan: Plan,
  filterPath: string,
  dryRun: boolean,
): string[] {
  return [
    "copy",
    plan.home,
    plan.config.destination,
    "--filter-from",
    filterPath,
    "--transfers",
    String(plan.config.rclone.transfers),
    "--checkers",
    String(plan.config.rclone.checkers),
    "--stats",
    `${plan.config.rclone.stats_seconds}s`,
    "--log-level",
    "INFO",
    "--use-json-log",
    "--color",
    "NEVER",
    ...(dryRun ? ["--dry-run"] : []),
  ];
}

// Hashes is absent when a backend has no stored checksum for a file.
const entrySchema = z.object({
  Path: z.string(),
  Size: z.number(),
  Hashes: z.object({ md5: z.string().optional() }).nullish(),
});
export type Entry = z.infer<typeof entrySchema>;

export function remoteJoin(root: string, path: string): string {
  if (!path || path === ".") return root;
  return root.endsWith(":") || root.endsWith("/")
    ? `${root}${path}`
    : `${root}/${path}`;
}

// For short commands whose output is a result rather than progress to relay.
export async function runRclone(
  args: string[],
  signal: AbortSignal,
  input?: string,
) {
  signal.throwIfAborted();
  const child = Bun.spawn(["rclone", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    signal.throwIfAborted();
    return { stdout, stderr, code };
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(killTimer);
  }
}

// List files with their stored checksums, optionally limited to exact paths.
export async function list(
  root: string,
  signal: AbortSignal,
  options: { only?: string[]; filterPath?: string; hash?: boolean } = {},
): Promise<Entry[]> {
  const { code, stdout, stderr } = await runRclone(
    [
      "lsjson",
      root,
      "--recursive",
      "--files-only",
      "--no-mimetype",
      ...(options.hash === false ? [] : ["--hash-type", "md5"]),
      ...(options.only ? ["--files-from-raw", "-"] : []),
      ...(options.filterPath ? ["--filter-from", options.filterPath] : []),
    ],
    signal,
    options.only && `${options.only.join("\n")}\n`,
  );
  // rclone's documented "directory not found": nothing has been stored there yet.
  if (code === 3) return [];
  if (code !== 0)
    throw new Error(
      `Cannot list ${root} (rclone exit ${code}): ${stderr.trim()}`,
    );
  return z.array(entrySchema).parse(JSON.parse(stdout));
}

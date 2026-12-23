import { z } from "zod";
import type { RunLog } from "./log.ts";

const eventSchema = z.object({
  msg: z.string(),
  level: z.string().optional(),
  object: z.string().optional(),
  stats: z
    .object({ transfers: z.number(), checks: z.number(), bytes: z.number() })
    .optional(),
});
type Stats = z.infer<typeof eventSchema>["stats"];

async function consume(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf("\n");
    while (end !== -1) {
      onLine(pending.slice(0, end));
      pending = pending.slice(end + 1);
      end = pending.indexOf("\n");
    }
    // A malformed child must not cause unbounded buffering.
    if (pending.length > 65_536) {
      onLine(pending);
      pending = "";
    }
  }
  pending += decoder.decode();
  if (pending) onLine(pending);
}

// Forward rclone's JSON log events to the run log; resolves to its last statistics.
export async function relayOutput(
  proc: {
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
  },
  log: RunLog,
): Promise<Stats> {
  let stats: Stats;
  const output = (line: string, source: "stdout" | "stderr") => {
    if (!line) return;
    try {
      const event = eventSchema.safeParse(JSON.parse(line));
      if (event.success) {
        if (event.data.stats) stats = event.data.stats;
        const level = event.data.level?.toLowerCase();
        // NOTICE includes dry-run previews; it is not an error severity.
        const stream = ["debug", "info", "notice"].includes(level ?? "")
          ? "stdout"
          : [
                "warning",
                "warn",
                "error",
                "critical",
                "alert",
                "emergency",
              ].includes(level ?? "")
            ? "stderr"
            : source;
        log.write(
          `rclone: ${event.data.object ? `${event.data.object}: ` : ""}${event.data.msg}`,
          stream,
        );
        return;
      }
    } catch {
      /* Non-JSON startup errors are still useful diagnostics. */
    }
    log.write(`rclone: ${line}`, source);
  };
  await Promise.all([
    consume(proc.stdout, (line) => output(line, "stdout")),
    consume(proc.stderr, (line) => output(line, "stderr")),
  ]);
  return stats;
}

#!/usr/bin/env bun
import { cac } from "cac";
import { version } from "../package.json";
import { backup } from "./backup.ts";
import { configSchema, loadPlan, locations } from "./config.ts";
import { free } from "./free.ts";
import { AlreadyRunning } from "./lock.ts";
import { filters } from "./rclone.ts";
import { installService } from "./service.ts";

type CommandOptions = {
  config?: string;
  dryRun?: boolean;
  transfers?: unknown;
  checkers?: unknown;
  statsSeconds?: unknown;
};

async function commandPlan(options: CommandOptions, targets: string[] = []) {
  const paths = locations();
  const plan = await loadPlan(
    options.config ?? paths.config,
    paths.home,
    paths.state,
    targets,
  );
  const overrides: Partial<typeof plan.config.rclone> = {};
  for (const [flag, key, value] of [
    ["transfers", "transfers", options.transfers],
    ["checkers", "checkers", options.checkers],
    ["stats-seconds", "stats_seconds", options.statsSeconds],
  ] as const) {
    if (value === undefined) continue;
    const number =
      typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : typeof value === "number"
          ? value
          : NaN;
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error(`--${flag} must be a positive integer`);
    overrides[key] = number;
  }
  plan.config.rclone = configSchema.shape.rclone.parse({
    ...plan.config.rclone,
    ...overrides,
  });
  return plan;
}

const cli = cac("homekeep");
cli.option(
  "--config <path>",
  "Configuration file (default: XDG config directory)",
);
cli
  .command(
    "plan [...paths]",
    "Show mappings and filters for given or configured paths",
  )
  .option("--transfers <number>", "Override simultaneous file transfers")
  .option("--checkers <number>", "Override parallel file checks")
  .option("--stats-seconds <number>", "Override statistics interval in seconds")
  .action(async (paths: string[], options: CommandOptions) => {
    const plan = await commandPlan(options, paths);
    console.log(
      `Source: ${plan.home}\nDestination: ${plan.config.destination}\nState: ${plan.state}`,
    );
    console.log(
      `Transfers: ${plan.config.rclone.transfers}\nCheckers: ${plan.config.rclone.checkers}\nStatistics interval: ${plan.config.rclone.stats_seconds}s\nFile logging: ${plan.config.logging.enabled}; retention: ${plan.config.logging.retention_days} days`,
    );
    for (const selection of plan.selections)
      console.log(
        `${selection.path || "."} -> ${plan.config.destination.replace(/\/$/, "")}/${selection.path}`,
      );
    if (plan.followMoves.length)
      console.log(
        `Following moves in: ${plan.followMoves.map((path) => path || ".").join(", ")}`,
      );
    if (plan.expectAudio.length)
      console.log(
        `Expecting audio in: ${plan.expectAudio.map((path) => path || ".").join(", ")}`,
      );
    console.log(`\nFilters:\n${filters(plan)}`);
  });
cli
  .command("backup [...paths]", "Copy given paths or the configured selection")
  .option("--transfers <number>", "Override simultaneous file transfers")
  .option("--checkers <number>", "Override parallel file checks")
  .option("--stats-seconds <number>", "Override statistics interval in seconds")
  .option("--dry-run", "Preview changes without copying")
  .action(async (paths: string[], options: CommandOptions) => {
    const plan = await commandPlan(options, paths);
    process.exitCode = await backup(plan, options.dryRun ?? false);
  });
cli
  .command(
    "free <...paths>",
    "Delete local files whose backups are verified to be identical",
  )
  .option("--dry-run", "Show what would be deleted without changing anything")
  .action(async (paths: string[], options: CommandOptions) => {
    const plan = await commandPlan(options);
    process.exitCode = await free(plan, paths, options.dryRun ?? false);
  });
cli
  .command(
    "service <action>",
    "Install or update the systemd user service and timer",
  )
  .option(
    "--time <HH:MM>",
    "Daily local time (new install: 06:00; update: preserve)",
  )
  .option("--enable", "Enable and start the timer after installation")
  .action(
    async (
      action: string,
      options: CommandOptions & { time?: unknown; enable?: boolean },
    ) => {
      if (action !== "install")
        throw new Error("Supported service action: install");
      await installService(options);
    },
  );
cli.help();
cli.version(version);
// cac 7.1.1 tells its parser that "dryRun" is a boolean, but not "dry-run", so
// a bare --dry-run would take the next argument, such as a path, as its value.
const end = process.argv.indexOf("--");
const argv = process.argv.map((arg, index) =>
  arg === "--dry-run" && (end < 0 || index < end) ? "--dryRun=true" : arg,
);
try {
  cli.parse(argv, { run: false });
  const { dryRun } = cli.options;
  if (cli.matchedCommand && dryRun !== undefined && typeof dryRun !== "boolean")
    throw new Error("--dry-run does not take a value");
  // cac sets arguments after "--" aside without passing them on or checking them.
  cli.args = [...cli.args, ...cli.options["--"]];
  // cac accepts this global option with every command, but then ignores it.
  if (cli.matchedCommand && cli.options.version)
    throw new Error("--version cannot be used with a command");
  // cac's own error does not say that nothing happened, which matters here.
  if (cli.matchedCommandName === "free" && !cli.args.length)
    throw new Error(
      "No paths given; nothing was deleted. Name the files or folders to free, for example:\n  homekeep free --dry-run ~/Videos/meetings",
    );
  if (!cli.matchedCommand && !cli.options.help && !cli.options.version) {
    if (cli.args.length) throw new Error(`Unknown command: ${cli.args[0]}`);
    // cac checks options only once a command matches.
    if (argv.length > 2)
      throw new Error("No command given; see homekeep --help");
    cli.outputHelp();
  } else await cli.runMatchedCommand();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unexpected failure");
  process.exitCode = error instanceof AlreadyRunning ? 75 : 1;
}

# homekeep

Back up selected home-directory files with their folder structure intact.

Homekeep uses `rclone copy` to copy new and changed files to a cloud remote or a mounted drive. Deleting a local file leaves its backup in place. Editing a file and backing it up again can replace the previous copy at that path. Homekeep keeps no version history.

## Install and run your first backup

### 1. Install from the checkout

On Linux, install Bun 1.4.4 or newer, rclone, and util-linux `flock`. Homekeep has been tested with Bun 1.4.4 and rclone 1.75.2 on Fedora 44. From the project checkout, run:

```sh
bun install --frozen-lockfile
bun link
```

Keep the checkout and its dependencies in place. If your shell cannot find `homekeep`, check that Bun's global bin directory is on your PATH.

### 2. Choose a file and a destination

Start with one existing file, such as `~/Documents/notes.txt`. Pick where to store it:

- **Cloud storage.** Run `rclone config` to connect your account and give it a remote name. The example below uses a remote named `my-drive` and a backup folder called `backups/laptop`. [rclone setup guide](https://rclone.org/docs/#configure)
- **Mounted drive.** Use the absolute path of an existing directory on the mounted drive, such as `/mnt/backup/laptop`. The directory must be outside your home directory.

Run `mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/homekeep"`. In that directory, create `config.toml` with the two settings below. If you already have a config, edit it to select the files you intend to back up.

```toml
destination = "my-drive:backups/laptop"
paths = ["Documents/notes.txt"]
```

Replace the example values with yours throughout the walkthrough. Paths start at your home directory. To include the whole Documents folder, use `paths = ["Documents"]`.

### 3. Preview and run the backup

Check that Homekeep can read your config and find your selected files locally:

```sh
homekeep plan
```

Preview the transfer. This asks rclone what it would copy and leaves destination files unchanged:

```sh
homekeep backup --dry-run
```

When the files and destination look right, run:

```sh
homekeep backup
```

Look for **`Backup succeeded`** in the final output. By default, Homekeep also prints the run's log path at startup.

### 4. Find and recover your file

In this example, `~/Documents/notes.txt` is now at `my-drive:backups/laptop/Documents/notes.txt`. List the backed-up folder and look for `notes.txt`:

```sh
rclone lsf "my-drive:backups/laptop/Documents"
```

To try a restore, copy the file into a fresh temporary directory and open it there. For a mounted drive, substitute the absolute backup path in both rclone commands.

```sh
restore_dir=$(mktemp -d)
rclone copyto "my-drive:backups/laptop/Documents/notes.txt" "$restore_dir/notes.txt"
printf 'Recovered file: %s\n' "$restore_dir/notes.txt"
```

## Optional scheduling

After a successful manual backup, you can schedule a daily run under your Linux account. To install and activate a 06:00 local-time systemd timer, run:

```sh
homekeep service install --time 06:00 --enable
```

**Check the next run** with:

```sh
systemctl --user list-timers homekeep.timer
```

**Check the last run** with:

```sh
systemctl --user status homekeep.service
```

A completed service normally shows as inactive. Check its exit status and log for the backup result. To follow live output, use `journalctl --user -u homekeep.service -f`.

The timer can catch up a missed run when it becomes active, including immediately after enabling it. It can run on battery. It does not wake a sleeping laptop or guarantee a run while you're logged out. Rclone retries transfers within a run. After a failed run, retry manually or wait for the next scheduled backup.

**Pause future runs** with:

```sh
systemctl --user disable --now homekeep.timer
```

An active backup continues. To cancel it too, run `systemctl --user stop homekeep.service`. For custom paths, timer updates, and removal, see [Managing the installation](#managing-the-installation).

## Configuration

For more than the two required settings, use this example or copy the [example config](config.example.toml). Keep credentials in rclone's config.

```toml
destination = "my-drive:rclone-backup/my-device"
paths = ["Documents", "logseq/graphs", "backup-phone"]
exclude = ["**/node_modules/**", "**/__pycache__/**"]
follow_moves = []
expect_audio = []

[rclone]
transfers = 4
checkers = 8
stats_seconds = 30

[logging]
enabled = true
retention_days = 30
```

`destination` and a nonempty `paths` list are required; other fields default to the values above, except `exclude` defaults to an empty list. Unknown keys are rejected, including in nested tables. Numbers must be positive integers.

### Choosing paths and exclusions

Each selected path is literal and relative to your home directory. The destination represents that same root: `~/logseq/graphs/note.md` becomes `my-drive:rclone-backup/my-device/logseq/graphs/note.md`. Duplicate or overlapping selections do not transfer files twice. Select `.` to include the whole home directory, subject to exclusions.

Selections must exist before starting. Absolute paths, `..` components, glob metacharacters (`? * [ ] { }`), backslashes, surrounding whitespace, and control characters in selected paths are rejected. Symlinks and selected paths traversing symlinks are rejected; symlinks encountered inside selected directories are skipped by rclone. Empty directories are not copied. Live files are copied as rclone reads them; Homekeep does not take a filesystem or database snapshot.

Exclusions use [rclone patterns](https://rclone.org/filtering/) relative to home, not shell expansion or Git ignore syntax. Exclusions win over selections. For example, `/Documents/private/**` excludes that subtree and `**/node_modules/**` excludes dependency trees at any depth. Homekeep's state directory is always excluded when it is beneath home. `plan` displays the generated rules; `--dry-run` previews rclone's actual work.

### Destinations and config locations

Named destinations accept rclone remote names including spaces, Unicode letters/numbers, `+`, and `@`, such as `My Drive:backup`. Inline backend parameters remain unsupported.

For a local destination, give the absolute path to an existing directory. Your home directory and the backup directory must be separate trees.

The config defaults to `$XDG_CONFIG_HOME/homekeep/config.toml`, or `~/.config/homekeep/config.toml` when unset or empty. State defaults to `$XDG_STATE_HOME/homekeep`, or `~/.local/state/homekeep`. XDG overrides must be absolute paths. Paths in TOML do not expand environment variables or `~`.

## Commands

Use `homekeep plan --config /absolute/path/to/config.toml` or `homekeep backup --config /absolute/path/to/config.toml` to use another config. Run either command with `--help` for its options.

### Back up specific files or folders once

Pass one or more paths to `plan` or `backup` to replace the configured selection for that run. Paths can include files and folders outside the configured list, anywhere under your home directory.

```sh
homekeep plan ~/Videos
homekeep backup ~/Videos --dry-run
homekeep backup ~/Videos
homekeep backup .
homekeep backup ./meetings ~/Music
```

Relative arguments start in your current directory. On the command line, `.` selects that directory. In the config, `paths = ["."]` selects your entire home directory. Homekeep keeps the home-relative layout at the destination and applies the usual exclusions and symlink restrictions.

Move tracking runs only when the selection covers every folder in `follow_moves`. A narrower backup copies renamed files and leaves the previous copies and move history in place.

With no path arguments, Homekeep uses the configured selection as usual. Scheduled runs and the paths eligible for `free` stay unchanged.

### Tune a single run

```sh
homekeep plan --transfers 10 --checkers 8
homekeep backup --transfers 10 --checkers 8 --stats-seconds 1
```

These options set parallel file transfers, parallel file checks, and seconds between progress reports. Command-line values override your TOML settings for this invocation. The defaults are 4 transfers, 8 checkers, and 30 seconds. Use positive integers. The config must still be valid, even for settings you override.

### Interrupt and resume

Press Ctrl-C to stop a backup. On the next run, rclone skips completed uploads and restarts unfinished files from the beginning. Homekeep waits for rclone to stop before releasing the lock. If rclone ignores cancellation for ten seconds, Homekeep kills it.

### Exit codes for scripts

| Code      | Meaning                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| 0         | Success                                                                                                                  |
| 1         | Startup, configuration, or argument error. For `free`, also a declined confirmation or files that could not be verified. |
| 75        | Another run holds the lock                                                                                               |
| 130 / 143 | Cancelled by SIGINT / SIGTERM                                                                                            |

If rclone fails, Homekeep returns rclone's exit code.

## Following moves

By default, renaming a file uploads it under its new name and leaves the old copy at the destination. If you often reorganize large files, select their folder in `paths` and enable move tracking for it:

```toml
follow_moves = ["Videos"]
```

Each folder must be inside a selected path. Before copying, `backup` looks for files whose old path disappeared since the last successful backup and finds them at their new path by size and MD5 checksum. Google Drive stores these checksums, so nothing is downloaded, and the remote is only listed when a file has disappeared. `backup --dry-run` shows the moves; rclone's own preview after it still lists those files as copies.

- The first backup after enabling this only records which files exist. Moves are followed from the next one on.
- Deleting a local file never changes its backup. If you later put the same file back somewhere else, after a backup has run in between, it is uploaded as a new file and the existing backup stays in its folder.
- Files edited as well as moved, empty files, and moves into or out of the listed folders are copied as usual.
- If following a move fails, the backup continues, uploads the file, and may leave the old copy behind.
- Emptied folders can remain at the destination.

The record of known files is `known-files.json` in the state directory. Without it, moves are uploaded again until the next backup recreates it.

## Freeing local space

Deleting a local file leaves its backup in place. Use `free` to check that a file has an identical backup before removing the local copy.

```sh
homekeep free --dry-run ~/Videos/meetings
homekeep free ~/Videos/meetings
```

Give it one or more files or folders inside the selected paths. Relative paths start from the current directory. For each file, Homekeep compares the size and MD5 checksum stored at the destination with the local file, without downloading anything.

It lists every file it would delete and asks once. After a `y` or `yes`, it reads the stored checksums again, skips anything that has changed, and **permanently deletes the local files. The backup is then your only copy.** Any other answer, including closed input, declines and exits 1. There is no option to skip the question.

Files that are missing from the backup, differ from it, or have no stored checksum are kept and reported, and the command exits 1. Symlinks, special files, and folders are also kept. After moving files, run a backup before freeing them so their backups are at the new paths.

A new local file at the same path as a deleted one replaces its backup, so avoid reusing generic names such as `output.mp4`. Files deleted locally can be rearranged at the destination at any time.

The lock is held while the question is open, so a scheduled backup starting then exits 75.

### Check for missing audio before freeing recordings

For recordings where you keep only the audio locally, list their folders:

```toml
expect_audio = ["Videos/meetings"]
```

`free` then starts by listing every video you gave it there (`.mp4`, `.mkv`, `.mov`, `.webm`) that has no non-empty `.m4a` with the same name beside it. The list appears before the slower comparison with the backup, so you can cancel right away, and a reminder with the count precedes the question. This is only a warning: you can still answer `y`, and the audio's contents are not checked. The folders must be inside a selected folder but do not have to exist.

## Logs and state

Look for the log path printed at the start of a backup, dry run, or `free` command. By default, logs live in `~/.local/state/homekeep/logs/`. Open the log for the run you want and check the final status. An interrupted log alone cannot confirm success. A dry run reports planned transfers.

Each run log contains the selected paths, rclone messages, progress, and final status. A `free` log lists deleted files. `plan` only checks local settings and paths and creates no state or log.

### Log retention and privacy

Logs can contain private filenames and destination paths. Homekeep creates state and log directories with mode 0700 and log and filter files with mode 0600. Existing parent permissions stay in place.

A backup or dry run removes recognized logs older than `retention_days`. Set `enabled = false` under `[logging]` to disable file logging and retention. Progress still goes to the terminal. A logging failure produces a warning and the transfer continues.

### Locks and interrupted runs

Backup and `free` share a lock in the state directory. Leave `backup.lock` in place. The kernel releases the lock when its holder exits. After a crash, confirm that Homekeep and rclone have stopped before removing a leftover temporary `run-*` directory or starting another backup. Systemd stops the whole process group for scheduled runs.

### Output for scripts

Progress and success messages go to stdout. Warnings, errors, and cancellations go to stderr. Homekeep routes rclone's structured messages by severity and preserves the original stream for unrecognized output. Both streams go into the same plain-text run log, named `homekeep-<UTC timestamp>-<UUID>.log`.

## Managing the installation

### Install or update scheduled runs

Run `homekeep service install` to install or update the units without changing whether the timer is active. When ready, use `systemctl --user enable --now homekeep.timer` to activate it.

New timers default to 06:00 local time. Updating without `--time` preserves the timer file. Supplying `--time HH:MM` replaces it with the standard daily schedule. The installer regenerates the service file each time. Use systemd drop-ins for customizations you want to keep.

The installer uses the current Bun executable and checkout and locates rclone and flock on PATH. It captures XDG config and state locations and `RCLONE_CONFIG` when set. If you use a custom Homekeep config, pass `--config /absolute/path/to/config.toml` on every install. Set transfer tuning in TOML. The service runs under your account and does not load your interactive shell configuration.

Units go in `$XDG_CONFIG_HOME/systemd/user` (normally `~/.config/systemd/user`). Installation needs no root access and preserves the account's lingering setting. If lingering is enabled, the timer can run while you're logged out. The installer verifies units before replacing them and rejects non-regular unit files, including symlinks. If reload or activation fails, inspect the reported error and retry. The installed files remain available.

For manual installation, adapt the executable paths in the [example service](systemd/homekeep.service) and [timer](systemd/homekeep.timer). If you manage the units with chezmoi, capture them after each install or update.

### Update or move the checkout

`bun link` exposes this checkout directly. Source edits affect later CLI and timer runs. After dependency changes, run `bun install --frozen-lockfile`. Use a separate development checkout if this one runs scheduled backups.

After moving the checkout or changing Bun installations, run these commands from the current checkout using the intended Bun installation. Repeat any custom `--config` option on the second command.

```sh
bun link
homekeep service install
```

### Remove the installation

To remove scheduling, first disable the timer:

```sh
systemctl --user disable --now homekeep.timer
systemctl --user status homekeep.service
```

Let an active backup finish before removing units; disabling the timer does not
cancel it. If cancellation is intended, use `systemctl --user stop homekeep.service`
and confirm the process has stopped. Once no backup is running, remove the base
units from the same XDG configuration location used for installation:

```sh
rm -- "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/homekeep.service" \
      "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/homekeep.timer"
systemctl --user daemon-reload
```

Inspect any `homekeep.service.d` or `homekeep.timer.d` directories separately;
these commands retain your customizations. From the linked checkout, `bun unlink`
removes the globally linked command. Scheduling removal alone leaves it usable.
Configuration, rclone credentials, logs, backup data, and account-wide lingering
are retained. No built-in service-uninstall command or data purge is provided.

## Development

From the checkout, use `bun run start plan` to run the CLI directly. From another directory, use `bun /absolute/path/to/homekeep/src/cli.ts plan`.

Project checks:

```sh
bun run check .
bun run format .
bun run check:fix .
bun run typecheck
bun run test
```

Biome checks formatting, lint rules, and import order. Use `bun run lint .` for lint diagnostics alone. The `format` and `check:fix` scripts apply changes to files.

Lefthook installs the pre-commit hook when dependencies are installed in a Git checkout. The hook runs type checking, formats and organizes imports in staged files, stages the resulting fixes, and checks for remaining lint errors. Run `bunx lefthook install` to reinstall the hook if needed.

Tests require rclone and flock. They use temporary home directories, local destinations, and controlled subprocesses; they do not access Google Drive. Type checking is separate from Bun's TypeScript execution.

The initial implementation follows [the design](docs/design.md).

# Assistant access (moderate)

Goal: the Personal Assistant can do everything James can do with the newsletter from JLauncher (and the
PC), headless, through one tool: `node assistant.js <action>` (Windows node; from WSL `node.exe`).

## Decisions
- Runs and stops go through the bridge's Firebase requests (same as the phone), so the bridge stays the
  only thing that runs the newsletter and the phone sees progress. The tool warns when the bridge hasn't
  been heard from for over 10 minutes (heartbeat is every 5).
- Settings are written to the profile files directly with the bridge's own `applySettings` (with a .bak);
  the bridge republishes changed files to the phone within 10 s. Only the settings the phone may change
  (`cleanSettings`), never email or Reddit login.
- Schedules are written to Firebase `schedule/<profile>` exactly as the phone writes them.
- Issues are read from the Drive folder; deleting uses the bridge's `deleteIssues` (only issue file
  names, contents file too) and republishes the list.
- Output is plain text; `--json` gives JSON for the PA where useful.
- Needs James's yes: `delete` (removes issues). Runs email only his own Kindle, so no yes.
- Never output: email/GMX password, email and Kindle addresses, Reddit cookie and OAuth secrets, the
  Firebase URL and pairing key. Log lines are scrubbed with the bridge's `scrub` plus the URL and key.

## Actions
- `help`
- `status` — bridge last seen, current or last run (profile, state, stage, %, subreddit, message, issue)
- `run daily|weekly [--no-send]`
- `run custom <sub,...> [--posts N] [--comments N] [--sort S] [--timeframe T] [--no-send]`
- `stop`
- `settings [daily|weekly|shared]`
- `set <daily|weekly|shared> <key>=<value> ...` — keys: posts, comments, sort, timeframe, title,
  randomize, and the other phone settings by their names (e.g. commentStyle, sourceMode)
- `subs <daily|weekly> add|remove <name> ...`
- `schedule` — show; `schedule <daily|weekly> off | daily HH:MM | weekly <mon..sun> HH:MM`
- `schedule <daily|weekly> once "YYYY-MM-DD HH:MM" [--no-send]`, `schedule <p> cancel <id>`
- `issues`, `issue <file>` (its subreddits and stories), `delete <file> ...` (needs yes)
- `log [n]` — the bridge's last log lines, scrubbed

## Tasks
- spec — Opus (orchestrator) — done
- spec review — Neon
- tool + tests — Opus
- AGENTS.md `## Assistant` — Opus
- text pass — Neon

## Progress

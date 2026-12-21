# Reddit Newsletter

Makes an EPUB newsletter from subreddits and emails it to James's Kindle. Runs on the PC (Windows,
not WSL). Two profiles: `daily` (`user-config.daily.json`) and `weekly` (`user-config.json`), over
`user-config.shared.json` (email, Reddit login, images, the book's look). All three are gitignored and
hold secrets. `jlauncher-bridge.js` (a scheduled task at sign-in) lets JLauncher on the phone run,
stop, schedule and configure it through Firebase, and copies issues to
`G:\My Drive\JLauncher\Newsletter`. Tests: `npm test`.

## Assistant

Command (Windows node; from WSL use `node.exe` with the same Windows path):

    node C:\Users\james\Reddit-Newsletter\assistant.js <action> [arguments] [--json]

`help` lists every action with its arguments and allowed values. Runs, stops and schedules go through
the bridge the same way the phone's requests do, so the bridge must be running (`status` shows when it
was last heard from; the tool warns when it's over 10 minutes). `--json` works on every action.

| Action | What it does |
|---|---|
| `status` | The bridge's last heartbeat and the current or last run (profile, state, %, issue, error) |
| `run daily\|weekly [--no-send]` | Makes that newsletter and emails it to the Kindle (`--no-send`: makes it without emailing) |
| `run custom <sub,...> [--posts N] [--comments N] [--sort S] [--timeframe T] [--title T] [--no-send]` | A one-off newsletter from the given subreddits, like the phone's Custom run |
| `stop` | Stops the current run |
| `settings [daily\|weekly\|shared]` | Shows settings (never email or Reddit login) |
| `set <daily\|weekly\|shared> key=value ...` | Changes settings; unknown keys and bad values are refused |
| `subs <daily\|weekly> [add\|remove <name>... \| set <name> key=value...]` | Lists, adds, removes subreddits, or sets one subreddit's own settings (`default` clears one) |
| `schedule` / `schedule <daily\|weekly> off \| daily HH:MM \| weekly <day> HH:MM \| once "YYYY-MM-DD HH:MM" [--no-send] \| cancel <id>` | Shows or changes when each newsletter runs by itself |
| `issues` / `issue <file>` | Lists the issues on Google Drive / one issue's subreddits and stories |
| `delete <file>...` | Deletes issues (and their contents files) from Google Drive |
| `log [N] [--run]` | The bridge's last N log lines (default 20), or with `--run` the last run's log |

Needs James's yes first: `delete`. Everything else only touches his own newsletter (runs email only his
own Kindle) and needs no yes.

Never output: the email password, the email and Kindle addresses, the Reddit cookie, OAuth secrets or
login, the Firebase database URL or the pairing key. The tool scrubs these from everything it prints;
don't read the `user-config*.json` files or `%LOCALAPPDATA%\JLauncher\newsletter-bridge.json` to get
around it.

Not covered: the setup wizard (`npm run setup`), which asks questions at the keyboard and holds the
email password, and `send_only.js`, a test script that re-emails the newest local issue.

When an update adds or changes something James can do (on the phone or on the PC), add or change the
matching action in `assistant.js`, its test in `test/assistant.test.js`, and this section.

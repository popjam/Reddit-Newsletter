#!/usr/bin/env node
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import {
    Bridge, CUSTOM, DEFAULT_KEYS, ENUMS, KEYS, SHARED, applySettings, cleanSettings, cleanSubreddit,
    contentsName, publicSettings, scrub, sortIssues,
} from './jlauncher-bridge.js';
import { readJson } from './config-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PROFILES = ['daily', 'weekly'];
const STALE_MS = 10 * 60_000;
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const ALIASES = { posts: 'postsPerSubreddit', comments: 'commentsPerPost', randomize: 'randomizeSubredditOrder' };

const HELP = `Reddit newsletter assistant tool

Usage: node assistant.js <action> [arguments] [--json]

Runs, stops and schedules go through the bridge on this PC, the same way the phone's requests do.

  help                                   This list
  status                                 The bridge and the current or last run
  run daily|weekly [--no-send]           Make that newsletter and email it to the Kindle
                                         (--no-send: make it without emailing)
  run custom <sub,sub,...> [--posts N] [--comments N] [--sort S] [--timeframe T] [--title T] [--no-send]
                                         A one-off newsletter from the subreddits given
  stop                                   Stop the current run
  settings [daily|weekly|shared]         Show settings (all three when none is given)
  set daily|weekly|shared <key>=<value> ...
                                         Change settings. daily/weekly: posts, comments, sort, timeframe,
                                         title, randomize, ${Object.keys(DEFAULT_KEYS).filter(k => !Object.values(ALIASES).includes(k) && !['sort', 'timeframe'].includes(k)).join(', ')}.
                                         shared: ${Object.keys(KEYS.shared.reddit).concat(Object.keys(KEYS.shared.epub)).join(', ')}
  subs daily|weekly                      List the subreddits
  subs daily|weekly add <name> ...       Add subreddits at the end
  subs daily|weekly remove <name> ...    Remove subreddits
  subs daily|weekly set <name> <key>=<value> ...
                                         Settings for one subreddit (posts, comments, sort...); value
                                         "default" goes back to the newsletter's own
  schedule                               Show when each newsletter runs by itself
  schedule daily|weekly off              Stop it running by itself
  schedule daily|weekly daily HH:MM      Run it every day at HH:MM
  schedule daily|weekly weekly <mon..sun> HH:MM
                                         Run it once a week
  schedule daily|weekly once "YYYY-MM-DD HH:MM" [--no-send]
                                         Run it once at that time
  schedule daily|weekly cancel <id>      Cancel a one-off run
  issues                                 The issues on Google Drive, newest first
  issue <file>                           One issue's subreddits and stories
  delete <file> ...                      Delete issues from Google Drive (needs James's yes)
  log [N] [--run]                        The bridge's last N log lines (default 20); --run shows
                                         the last run's log instead

Choices: sort ${ENUMS.sort.join('|')}; timeframe ${ENUMS.timeframe.join('|')};
commentStyle ${ENUMS.commentStyle.join('|')}; sourceMode ${ENUMS.sourceMode.join('|')};
imageOptimizationPreset ${ENUMS.imageOptimizationPreset.join('|')}; articleImages ${ENUMS.articleImages.join('|')}
`;

export class UsageError extends Error {}

function fail(message) { throw new UsageError(message); }

export function loadSettings() {
    const other = process.env.JLAUNCHER_BRIDGE_SETTINGS;
    const local = other ? path.dirname(path.resolve(other)) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'), 'JLauncher');
    const file = other ? path.resolve(other) : path.join(local, 'newsletter-bridge.json');
    if (!fs.existsSync(file)) fail(`Bridge settings file not found: ${file}.`);
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!settings.url || !settings.key) fail(`The bridge's settings file needs "url" and "key".`);
    return { ...settings, localFolder: local };
}

function profileArg(value, allowed) {
    if (!allowed.includes(value)) fail(`Expected ${allowed.join(', ')}${value ? `, not "${value}"` : ''}.`);
    return value;
}

function parseValue(raw) {
    if (raw === 'true' || raw === 'on' || raw === 'yes') return true;
    if (raw === 'false' || raw === 'off' || raw === 'no') return false;
    return raw;
}

function parsePairs(pairs) {
    if (!pairs.length) fail('No settings given. Pass at least one key=value.');
    return pairs.map(p => {
        const i = p.indexOf('=');
        if (i < 1) fail(`"${p}" is not key=value.`);
        const key = p.slice(0, i).trim();
        return [ALIASES[key] ?? key, parseValue(p.slice(i + 1).trim())];
    });
}

/** The settings object a set of key=value pairs makes, for a profile or "shared" */
export function settingsFromPairs(pairs, kind) {
    const keys = KEYS[kind];
    const out = { reddit: {}, epub: {} };
    for (const [key, value] of pairs) {
        if (key in keys.reddit) out.reddit[key] = value;
        else if (key in keys.epub) out.epub[key] = value;
        else if (kind === 'profile' && key in DEFAULT_KEYS) (out.reddit.defaults ??= {})[key] = value;
        else fail(`Unknown setting "${key}" for ${kind === 'shared' ? 'shared' : 'daily/weekly'}. Run "help" to see valid keys.`);
    }
    const clean = cleanSettings(out, kind);
    for (const [key, value] of pairs) {
        const got = clean.reddit[key] ?? clean.epub[key] ?? clean.reddit.defaults?.[key];
        if (got === undefined) fail(`"${value}" is not a valid value for ${key}.${hint(key)}`);
    }
    return out;
}

function hint(key) {
    const type = DEFAULT_KEYS[key] ?? KEYS.profile.reddit[key] ?? KEYS.shared.reddit[key] ?? KEYS.shared.epub[key] ?? KEYS.profile.epub[key];
    if (ENUMS[type]) return ` Use: ${ENUMS[type].join(', ')}.`;
    if (type === 'bool') return ' Use: true or false.';
    if (type === 'int') return ' Use a whole number from 0 to 1000.';
    return '';
}

function fmtTime(ms) {
    if (!ms) return '-';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ago(ms) {
    if (!ms) return 'never';
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 90) return `${s}s ago`;
    if (s < 5400) return `${Math.round(s / 60)} min ago`;
    if (s < 172800) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} days ago`;
}

function subLabel(entry) {
    if (typeof entry === 'string') return entry;
    const { name, ...rest } = entry;
    return `${name} (${Object.entries(rest).map(([k, v]) => `${k}=${v}`).join(', ')})`;
}

export class Assistant {
    constructor(settings, out = s => process.stdout.write(s + '\n')) {
        this.settings = settings;
        this.bridge = new Bridge(settings);
        this.bridge.log = () => {};
        this.out = out;
        this.json = false;
    }

    say(text, data) {
        this.out(this.safe(this.json && data !== undefined ? JSON.stringify(data, null, 2) : text));
    }

    safe(text) {
        const extra = [this.settings.url, this.settings.key].filter(s => typeof s === 'string' && s.length >= 4);
        let secrets = extra;
        for (const p of [...PROFILES, SHARED]) {
            try { secrets = secrets.concat(this.bridge.secrets(p)); } catch { /* unreadable file */ }
        }
        let outText = scrub(text, secrets);
        for (const p of [...PROFILES, SHARED]) {
            try {
                const config = this.readProfile(p) ?? {};
                const e = config.email ?? {};
                const r = config.reddit ?? {};
                for (const a of [e.gmx?.email, e.gmail?.email, e.gmail?.user, e.kindle?.email, r.htmlAuth?.cookie,
                    r.oauth2?.clientId, r.oauth2?.username, r.oauth2?.clientSecret, r.oauth2?.password]) {
                    if (typeof a === 'string' && a.length >= 4) outText = outText.split(a).join('***');
                }
            } catch { /* unreadable file */ }
        }
        return outText;
    }

    profilePath(profile) {
        if (profile === SHARED && this.settings.sharedFile) return this.settings.sharedFile;
        return this.bridge.profilePath(profile);
    }

    readProfile(profile) {
        const file = this.profilePath(profile);
        return file ? readJson(file) : null;
    }

    writeProfile(profile, config) {
        const file = this.profilePath(profile);
        if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
        fs.writeFileSync(file, JSON.stringify(config, null, 2));
    }

    get(p) { return this.bridge.request('GET', p); }

    async post(p, body) {
        const res = await fetch(this.bridge.endpoint(p), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`Saving ${p} failed: HTTP ${res.status}`);
        return (await res.json()).name;
    }

    async bridgeWarning() {
        const seen = (await this.get('bridge'))?.seen;
        if (!seen || Date.now() - seen > STALE_MS) {
            return `Warning: ${seen ? `the bridge was last heard from ${ago(seen)}` : 'the bridge has never reported in'}; this waits until it is running (run requests expire after 1 hour).`;
        }
        return null;
    }

    // Actions

    async status() {
        const [bridge, status] = await Promise.all([this.get('bridge'), this.get('status')]);
        const s = status ?? {};
        const lines = [`Bridge: ${bridge?.seen ? `last heard from ${ago(bridge.seen)}${Date.now() - bridge.seen > STALE_MS ? ' (not running?)' : ''}` : 'never seen (not running?)'}`];
        if (!s.state) lines.push('No run yet.');
        else {
            const running = s.state === 'running';
            lines.push(`${running ? 'Current' : 'Last'} run: ${s.profile ?? '?'}, ${s.state}${running ? `, ${s.percent ?? 0}% (${s.stage ?? 'starting'}${s.subreddit ? `: r/${s.subreddit} ${s.index ?? ''}/${s.total ?? ''}` : ''})` : ''}`);
            lines.push(`Started ${fmtTime(s.startedAt)}${s.finishedAt ? `, finished ${fmtTime(s.finishedAt)}` : ''}${s.scheduled ? ', scheduled' : ''}${s.emailed === false ? ', not emailed' : ''}`);
            if (s.message) lines.push(`Message: ${s.message}`);
            if (s.issue) lines.push(`Issue: ${s.issue}`);
            if (s.waitingForDrive) lines.push('The issue is waiting for Google Drive to start.');
        }
        const pub = { bridgeSeen: bridge?.seen ?? null, run: s.state ? { ...s, requestId: undefined } : null };
        this.say(lines.join('\n'), pub);
    }

    async run(args, flags) {
        const profile = profileArg(args[0], [...PROFILES, CUSTOM]);
        const req = { type: 'run', profile, at: Date.now() };
        if (flags['no-send']) req.send = false;
        if (profile === CUSTOM) {
            const subs = (args[1] ?? '').split(',').map(s => s.trim().replace(/^r\//, '')).filter(Boolean);
            if (!subs.length) fail('No subreddits given. Pass a comma-separated list, e.g.: run custom worldnews,science');
            const pairs = [];
            for (const k of ['posts', 'comments', 'sort', 'timeframe', 'title']) if (flags[k] !== undefined) pairs.push([ALIASES[k] ?? k, flags[k]]);
            const settings = pairs.length ? settingsFromPairs(pairs, 'profile') : { reddit: {}, epub: {} };
            settings.reddit.subreddits = subs;
            const bad = subs.filter(s => !cleanSubreddit(s));
            if (bad.length) fail(`Not a subreddit name: ${bad.join(', ')}.`);
            req.settings = settings;
        }
        const status = await this.get('status');
        if (status?.state === 'running') fail(`A ${status.profile} run is already running (${status.percent ?? 0}%). Run "stop" first or wait.`);
        const id = await this.post('requests', req);
        const warn = await this.bridgeWarning();
        this.say([`Asked the bridge to make the ${profile} newsletter${req.send === false ? ' without emailing it' : ''}. Check progress with: status`, warn].filter(Boolean).join('\n'),
            { requested: true, id, profile, send: req.send !== false, warning: warn });
    }

    async stop() {
        const status = await this.get('status');
        if (status?.state !== 'running') return this.say('No run is in progress.', { requested: false });
        await this.post('requests', { type: 'stop', at: Date.now() });
        const warn = await this.bridgeWarning();
        this.say([`Asked the bridge to stop the ${status.profile} run.`, warn].filter(Boolean).join('\n'), { requested: true, warning: warn });
    }

    showSettings(profile) {
        const kind = profile === SHARED ? 'shared' : 'profile';
        const s = publicSettings(this.readProfile(profile), kind);
        const lines = [`${profile}:`];
        const { defaults, subreddits, ...reddit } = s.reddit;
        for (const [k, v] of Object.entries({ ...reddit, ...s.epub })) lines.push(`  ${k}: ${v}`);
        if (defaults) for (const [k, v] of Object.entries(defaults)) lines.push(`  ${k}: ${v}`);
        if (subreddits) lines.push(`  subreddits (${subreddits.length}): ${subreddits.map(subLabel).join(', ')}`);
        return { text: lines.join('\n'), data: s };
    }

    settingsAction(args) {
        const list = args[0] ? [profileArg(args[0], [...PROFILES, SHARED])] : [...PROFILES, SHARED];
        const shown = list.filter(p => p === SHARED || fs.existsSync(this.profilePath(p))).map(p => ({ p, ...this.showSettings(p) }));
        this.say(shown.map(s => s.text).join('\n\n'), Object.fromEntries(shown.map(s => [s.p, s.data])));
    }

    set(args) {
        const profile = profileArg(args[0], [...PROFILES, SHARED]);
        const kind = profile === SHARED ? 'shared' : 'profile';
        const user = this.readProfile(profile) ?? (kind === 'shared' ? {} : fail(`There is no ${profile} settings file.`));
        const pairs = parsePairs(args.slice(1));
        const change = settingsFromPairs(pairs, kind);
        this.writeProfile(profile, applySettings(user, change, kind));
        this.say(`Changed ${profile}: ${pairs.map(([k, v]) => `${k}=${v}`).join(', ')}`, { profile, changed: Object.fromEntries(pairs) });
    }

    subs(args) {
        const profile = profileArg(args[0], PROFILES);
        const user = this.readProfile(profile) ?? fail(`There is no ${profile} settings file.`);
        const current = publicSettings(user).reddit.subreddits;
        const verb = args[1];
        const names = args.slice(2).map(n => n.replace(/^r\//, ''));
        const same = (entry, name) => (typeof entry === 'string' ? entry : entry.name).toLowerCase() === name.toLowerCase();
        if (!verb) {
            return this.say(`${profile} subreddits (${current.length}):\n${current.map(s => `  ${subLabel(s)}`).join('\n')}`, current);
        }
        let next;
        let done;
        if (verb === 'add') {
            if (!names.length) fail(`No subreddits given. Use: subs ${profile} add <name> ...`);
            const bad = names.filter(n => !cleanSubreddit(n));
            if (bad.length) fail(`Not a subreddit name: ${bad.join(', ')}.`);
            const fresh = names.filter(n => !current.some(e => same(e, n)));
            next = [...current, ...fresh];
            done = fresh.length ? `Added ${fresh.join(', ')} to ${profile}.` : `${profile} already has ${names.join(', ')}.`;
        } else if (verb === 'remove') {
            if (!names.length) fail(`No subreddits given. Use: subs ${profile} remove <name> ...`);
            const missing = names.filter(n => !current.some(e => same(e, n)));
            if (missing.length) fail(`Not in ${profile}: ${missing.join(', ')}. Run "subs ${profile}" to list them.`);
            next = current.filter(e => !names.some(n => same(e, n)));
            if (!next.length) fail('A newsletter needs at least one subreddit.');
            done = `Removed ${names.join(', ')} from ${profile}.`;
        } else if (verb === 'set') {
            const name = names[0];
            const i = current.findIndex(e => name && same(e, name));
            if (!name) fail(`No subreddit given. Use: subs ${profile} set <name> <key>=<value> ...`);
            if (i < 0) fail(`Not in ${profile}: ${name}. Run "subs ${profile}" to list them.`);
            const pairs = parsePairs(args.slice(3));
            const entry = typeof current[i] === 'string' ? { name: current[i] } : { ...current[i] };
            for (const [k, v] of pairs) {
                if (!(k in DEFAULT_KEYS)) fail(`Unknown subreddit setting "${k}". Run "help" to see valid keys.`);
                if (v === 'default') delete entry[k];
                else {
                    if (cleanSubreddit({ name: 'xx', [k]: v })?.[k] === undefined) fail(`"${v}" is not a valid value for ${k}.${hint(k)} Or "default" to clear it.`);
                    entry[k] = v;
                }
            }
            next = current.slice();
            next[i] = cleanSubreddit(entry);
            done = `${profile}: ${subLabel(next[i])}`;
        } else fail(`Unknown subs action "${verb}": use add, remove or set.`);
        this.writeProfile(profile, applySettings(user, { reddit: { subreddits: next } }, 'profile'));
        this.say(done, { profile, subreddits: next });
    }

    async schedule(args, flags) {
        if (!args.length) {
            const all = (await this.get('schedule')) ?? {};
            const lines = [];
            for (const p of PROFILES) {
                const s = all[p] ?? {};
                const repeat = s.repeat === 'daily' ? `every day at ${s.time}`
                    : s.repeat === 'weekly' ? `every ${WEEKDAYS[(Number(s.weekday) || 1) - 1]} at ${s.time}` : 'off';
                lines.push(`${p}: ${repeat}`);
                for (const [id, v] of Object.entries(s.once ?? {})) {
                    const at = typeof v === 'number' ? v : v?.at;
                    lines.push(`  once ${fmtTime(at)}${v?.send === false ? ' (not emailed)' : ''}  id ${id}`);
                }
            }
            return this.say(lines.join('\n'), all);
        }
        const profile = profileArg(args[0], PROFILES);
        const what = args[1];
        const base = `schedule/${profile}`;
        const current = (await this.get(base)) ?? {};
        const keep = { time: current.time ?? '07:00', weekday: current.weekday ?? 1 };
        const time = t => (/^([01]?\d|2[0-3]):[0-5]\d$/.test(t ?? '') ? t.padStart(5, '0') : fail(`${t ? `"${t}" is not a valid time` : 'No time given'}. Use 24-hour HH:MM, e.g. 07:30.`));
        let msg;
        if (what === 'off') {
            await this.bridge.request('PATCH', base, { repeat: 'off', ...keep, updatedAt: Date.now() });
            msg = `${profile} no longer runs by itself.`;
        } else if (what === 'daily') {
            const t = time(args[2]);
            await this.bridge.request('PATCH', base, { repeat: 'daily', time: t, weekday: keep.weekday, updatedAt: Date.now() });
            msg = `${profile} now runs every day at ${t}.`;
        } else if (what === 'weekly') {
            const day = WEEKDAYS.indexOf((args[2] ?? '').slice(0, 3).toLowerCase());
            if (day < 0) fail(`${args[2] ? `"${args[2]}" is not a weekday` : 'No weekday given'}. Use mon..sun.`);
            const t = time(args[3]);
            await this.bridge.request('PATCH', base, { repeat: 'weekly', weekday: day + 1, time: t, updatedAt: Date.now() });
            msg = `${profile} now runs every ${WEEKDAYS[day]} at ${t}.`;
        } else if (what === 'once') {
            const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec((args.slice(2).join(' ') || '').trim());
            if (!m) fail('Invalid or missing time. Use "YYYY-MM-DD HH:MM".');
            const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
            if (!(at > Date.now())) fail('That time is in the past. Give a future "YYYY-MM-DD HH:MM".');
            const id = await this.post(`${base}/once`, flags['no-send'] ? { at, send: false } : { at, send: true });
            msg = `${profile} will run once at ${fmtTime(at)}${flags['no-send'] ? ' without emailing it' : ''} (id ${id}).`;
        } else if (what === 'cancel') {
            const id = args[2];
            if (!id || !current.once?.[id]) fail(`${id ? `${profile} has no one-off run "${id}"` : 'No run id given'}. Run "schedule" to see the ids.`);
            await this.bridge.request('DELETE', `${base}/once/${id}`);
            msg = `Cancelled the ${profile} run for ${fmtTime(typeof current.once[id] === 'number' ? current.once[id] : current.once[id].at)}.`;
        } else fail(`${what ? `Unknown schedule action "${what}". ` : 'No schedule action given. '}Use: schedule <daily|weekly> off | daily HH:MM | weekly <day> HH:MM | once "YYYY-MM-DD HH:MM" [--no-send] | cancel <id>`);
        const warn = await this.bridgeWarning();
        this.say([msg, warn].filter(Boolean).join('\n'), { done: msg, warning: warn });
    }

    listIssues() {
        const drive = this.bridge.drive;
        if (!fs.existsSync(drive)) return null;
        const files = fs.readdirSync(drive).map(name => {
            try { return { name, size: fs.statSync(path.join(drive, name)).size }; } catch { return null; }
        }).filter(Boolean);
        return sortIssues(files, { daily: Infinity, weekly: Infinity, [CUSTOM]: Infinity }).kept;
    }

    async issues() {
        let issues = this.listIssues();
        let note = '';
        if (!issues) {
            issues = (await this.get('issues')) ?? [];
            note = 'Google Drive is not running here; this is the last list the bridge saved.\n';
        }
        const lines = issues.map(i => `${i.date}  ${i.profile.padEnd(7)} ${(i.size / 1e6).toFixed(1).padStart(5)} MB  ${i.file}`);
        this.say(note + (lines.length ? lines.join('\n') : 'No issues.'), issues);
    }

    issue(args) {
        const file = args[0] ?? fail('No issue file given. Run "issues" to list them.');
        if (path.basename(file) !== file || !file.endsWith('.epub')) fail(`"${file}" is not an issue file. Give a .epub file name from "issues", without a folder.`);
        const contents = path.join(this.bridge.drive, contentsName(file));
        if (!fs.existsSync(path.join(this.bridge.drive, file))) fail(`Issue not found on Google Drive: ${file}. Run "issues" to list them.`);
        if (!fs.existsSync(contents)) fail(`${file} has no contents file.`);
        const data = JSON.parse(fs.readFileSync(contents, 'utf8'));
        const subs = data.subreddits ?? [];
        const lines = [];
        for (const s of subs) {
            lines.push(`r/${s.name ?? s.subreddit ?? '?'}`);
            for (const st of s.stories ?? s.posts ?? []) {
                lines.push(`  ${st.title}${st.score !== undefined ? `  (${st.score} points, ${st.comments ?? 0} comments)` : ''}`);
            }
        }
        this.say(lines.join('\n') || 'No stories.', data);
    }

    async delete(args) {
        if (!args.length) fail('No issue files given. Run "issues" to list them.');
        const issues = this.listIssues() ?? fail('Google Drive is not running here, so issues cannot be deleted now.');
        const missing = args.filter(f => !issues.some(i => i.file === f));
        if (missing.length) fail(`Issue not found: ${missing.join(', ')}. Run "issues" to list them.`);
        await this.bridge.deleteIssues(args);
        this.say(`Deleted ${args.join(', ')}.`, { deleted: args });
    }

    log(args, flags) {
        const n = Math.max(1, Math.min(500, Number(args[0]) || 20));
        const file = flags.run ? path.join(__dirname, 'newsletter-log.txt') : path.join(this.settings.localFolder, 'newsletter-bridge.log');
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-n) : [];
        this.say(lines.length ? lines.join('\n') : 'The log is empty.', lines);
    }

    async dispatch(argv) {
        const args = [];
        const flags = {};
        for (let i = 0; i < argv.length; i++) {
            const a = argv[i];
            if (a.startsWith('--')) {
                const key = a.slice(2);
                if (['json', 'no-send', 'run'].includes(key)) flags[key] = true;
                else if (i + 1 < argv.length) flags[key] = argv[++i];
                else fail(`${a} needs a value.`);
            } else args.push(a);
        }
        this.json = !!flags.json;
        const [action, ...rest] = args;
        switch (action) {
            case 'status': return this.status();
            case 'run': return this.run(rest, flags);
            case 'stop': return this.stop();
            case 'settings': return this.settingsAction(rest);
            case 'set': return this.set(rest);
            case 'subs': return this.subs(rest);
            case 'schedule': return this.schedule(rest, flags);
            case 'issues': return this.issues();
            case 'issue': return this.issue(rest);
            case 'delete': return this.delete(rest);
            case 'log': return this.log(rest, flags);
            default: fail(`${action ? `Unknown action "${action}"` : 'No action given'}. Run: node assistant.js help`);
        }
    }
}

export async function main(argv) {
    if (!argv.length || ['help', '--help', '-h'].includes(argv[0])) {
        process.stdout.write(HELP);
        return 0;
    }
    let assistant = null;
    try {
        assistant = new Assistant(loadSettings());
        await assistant.dispatch(argv);
        return 0;
    } catch (e) {
        const msg = assistant ? assistant.safe(e.message) : e.message;
        process.stderr.write(`${e instanceof UsageError ? '' : 'Error: '}${msg}\n`);
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.chdir(__dirname);
    main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

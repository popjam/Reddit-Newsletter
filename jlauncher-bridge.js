#!/usr/bin/env node
/**
 * JLauncher bridge: lets JLauncher on the phone start the daily or weekly newsletter on this PC,
 * follow its progress, change its settings and read the finished issues.
 *
 * Both sides use the same Firebase Realtime Database as JLauncher's lockdown sync, through its plain
 * web API, under the phone's pairing key (inside /lockdown, which the database's rules allow):
 *   .../newsletter/requests/<id>   what the phone asks for, each done once and then removed:
 *                                  {type: "run", profile} | {type: "stop"} | {type: "settings", profile, settings}
 *                                  | {type: "run", profile: "custom", settings, send}: a one-off run with settings
 *                                    picked on the phone (checked like a profile's; never secrets), made from a
 *                                    temporary profile file; its issues are custom_<date>.epub, the last 7 kept
 *   .../newsletter/status          the current or last run: state, profile, stage, percent, epub...
 *   .../newsletter/profiles/<p>    each profile's settings, without email or Reddit credentials; "shared"
 *                                  holds what both share (user-config.shared.json), and can't be run
 *   .../newsletter/issues          the issues on Google Drive, newest first
 *   .../newsletter/bridge          when this PC was last heard from
 *   .../newsletter/schedule/<p>    when to run a profile by itself (the phone writes it):
 *                                  {repeat: "off"|"daily"|"weekly", weekday: 1-7 (Monday 1), time: "HH:MM",
 *                                   updatedAt, once: {<id>: at | {at, send}}}; each one-off is removed once
 *                                  run or skipped. A run the PC slept through starts when it wakes within
 *                                  2 hours, else it's skipped.
 *   .../newsletter/scheduleState/<p>  {lastRepeat}: the last repeat time dealt with, so it runs once
 * where ... is /lockdown/<key>.
 *
 * Requests: {type: "delete", files: [...]} also deletes issues (and their contents files) from Drive.
 * A run request or one-off with send: false makes the book without emailing it (for tests).
 *
 * Finished issues are copied to Google Drive (G:\My Drive\JLauncher\Newsletter by default), where
 * the phone reads them, each with a contents file beside it (<issue>.json: its subreddits and stories,
 * with scores, comment counts and each story's page in the book) for the phone's lists.
 *
 * Settings: %LOCALAPPDATA%\JLauncher\newsletter-bridge.json, {"url": "...", "key": "..."} at least, or the
 * file JLAUNCHER_BRIDGE_SETTINGS names (its folder then holds the log and progress files too). Optional:
 * "driveFolder", "profiles" ({daily: file, weekly: file}), "keep", and "email": false to never email.
 * Started at sign-in by the scheduled task install-jlauncher-bridge.ps1 adds.
 *
 *   node jlauncher-bridge.js            run until stopped
 *   node jlauncher-bridge.js --once     check for requests once, publish settings and issues, and exit
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { defaultConfig } from './config.js';
import { SHARED_FILE, deepMerge, readJson, resolve, splitShared } from './config-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = 1;

const POLL_MS = 10_000;
const PROGRESS_MS = 2_000;
const HEARTBEAT_MS = 5 * 60_000;
const REQUEST_MAX_AGE_MS = 60 * 60_000;
/** How late a scheduled run may still start, when the PC was asleep at its time */
export const CATCH_UP_MS = 2 * 60 * 60_000;

// --- Settings the phone can see and change ---

export const ENUMS = {
    sourceMode: ['html', 'rss', 'json', 'auto'],
    imageOptimizationPreset: ['default', 'aggressive', 'extreme'],
    sort: ['hot', 'new', 'top', 'rising', 'controversial'],
    timeframe: ['hour', 'day', 'week', 'month', 'year', 'all'],
    commentStyle: ['threaded', 'nested', 'html'],
    articleImages: ['all', 'top', 'none'],
};

/** The settings both newsletters share, in user-config.shared.json */
export const SHARED = 'shared';

/** A one-off run with settings sent from the phone (the phone's Custom run); never a profile file of its own */
export const CUSTOM = 'custom';

/** The per-subreddit settings, with their types; a subreddit can override any of them */
export const DEFAULT_KEYS = {
    postsPerSubreddit: 'int',
    commentsPerPost: 'int',
    includeInternalLinks: 'bool',
    includeVideoContent: 'bool',
    skipImageAndGalleryPosts: 'bool',
    skipUnfetchableArticles: 'bool',
    skipAutoModerator: 'bool',
    allowImagePostsIfCantFindOtherPosts: 'bool',
    commentStyle: 'commentStyle',
    showNestedCommentGuideLines: 'bool',
    maxCommentDepth: 'int',
    minCommentLength: 'int',
    sort: 'sort',
    timeframe: 'timeframe',
};

/** The reddit and epub settings outside the per-subreddit ones: a profile's own, and the shared ones */
export const KEYS = {
    profile: {
        reddit: { randomizeSubredditOrder: 'bool' },
        epub: { title: 'string' },
    },
    shared: {
        reddit: {
            sourceMode: 'sourceMode',
            downloadImages: 'bool',
            imageOptimizationPreset: 'imageOptimizationPreset',
            galleryFirstImageOnly: 'bool',
            articleImages: 'articleImages',
        },
        epub: { simplifiedTOC: 'bool', hierarchicalTOC: 'bool', generateDatedCover: 'bool' },
    },
};

function cleanValue(type, value) {
    switch (type) {
        case 'bool':
            return typeof value === 'boolean' ? value : undefined;
        case 'int': {
            const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
            return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : undefined;
        }
        case 'string':
            return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
        default:
            return ENUMS[type]?.includes(value) ? value : undefined;
    }
}

function cleanObject(keys, source) {
    const out = {};
    if (!source || typeof source !== 'object') return out;
    for (const [key, type] of Object.entries(keys)) {
        const value = cleanValue(type, source[key]);
        if (value !== undefined) out[key] = value;
    }
    return out;
}

/** A subreddit entry as the program reads it: a plain name, or {name, ...overrides} */
export function cleanSubreddit(entry) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9_]{2,40}$/.test(name.trim())) return null;
    if (typeof entry === 'string') return name.trim();
    const overrides = cleanObject(DEFAULT_KEYS, entry);
    return Object.keys(overrides).length ? { name: name.trim(), ...overrides } : name.trim();
}

/** Firebase gives arrays back as objects when they have gaps */
function asList(value) {
    if (Array.isArray(value)) return value.filter(v => v !== null && v !== undefined);
    if (value && typeof value === 'object') {
        return Object.keys(value).filter(k => /^\d+$/.test(k)).sort((a, b) => a - b).map(k => value[k]);
    }
    return [];
}

/**
 * Only the settings the phone may change, checked, from whatever it sent: for a profile ([kind]
 * "profile") its subreddits, posts, comments and title; for "shared", what both newsletters share
 */
export function cleanSettings(settings, kind = 'profile') {
    const reddit = settings?.reddit ?? {};
    const keys = KEYS[kind];
    const out = { reddit: cleanObject(keys.reddit, reddit), epub: cleanObject(keys.epub, settings?.epub) };
    if (kind === 'profile') {
        out.reddit.defaults = cleanObject(DEFAULT_KEYS, reddit.defaults);
        if ('subreddits' in reddit) out.reddit.subreddits = asList(reddit.subreddits).map(cleanSubreddit).filter(Boolean);
    }
    return out;
}

/** What a profile's file (or the shared file, for [kind] "shared") holds, over the program's defaults, for the phone */
export function publicSettings(userConfig, kind = 'profile') {
    const reddit = userConfig?.reddit ?? {};
    const epub = userConfig?.epub ?? {};
    const keys = KEYS[kind];
    const pick = (k, base, over) => cleanObject(k, { ...base, ...over });
    const out = {
        reddit: pick(keys.reddit, defaultConfig.reddit, reddit),
        epub: pick(keys.epub, defaultConfig.epub, epub),
    };
    if (kind === 'profile') {
        out.reddit.defaults = pick(DEFAULT_KEYS, defaultConfig.reddit.defaults, reddit.defaults);
        out.reddit.subreddits = asList(reddit.subreddits ?? defaultConfig.reddit.subreddits).map(cleanSubreddit).filter(Boolean);
    }
    return out;
}

/** The file with the phone's changes in it; email, credentials and anything else are kept */
export function applySettings(userConfig, settings, kind = 'profile') {
    const clean = cleanSettings(settings, kind);
    const next = JSON.parse(JSON.stringify(userConfig ?? {}));
    next.reddit = { ...(next.reddit ?? {}) };
    const { defaults, subreddits, ...rest } = clean.reddit;
    Object.assign(next.reddit, rest);
    if (defaults) next.reddit.defaults = { ...(next.reddit.defaults ?? {}), ...defaults };
    if (subreddits && subreddits.length) next.reddit.subreddits = subreddits;
    next.epub = { ...(next.epub ?? {}), ...clean.epub };
    return next;
}

/**
 * The shared file made from the profiles' files, when there isn't one yet: what they share moves into
 * it, the later profile's (the weekly's) winning where they differ. A profile keeps a shared setting only
 * where its value differs from what's shared, so nothing it sets its own way is lost.
 * Returns { shared, profiles } (each profile's file as it should now be).
 */
export function moveToShared(profiles) {
    const shared = {};
    for (const config of Object.values(profiles)) deepMerge(shared, splitShared(config).shared);
    const out = {};
    for (const [name, config] of Object.entries(profiles)) {
        const { shared: own, own: rest } = splitShared(config);
        // Put back what differs from the shared value
        for (const [section, values] of Object.entries(own)) {
            for (const [key, value] of Object.entries(values)) {
                if (JSON.stringify(value) !== JSON.stringify(shared[section]?.[key])) (rest[section] ??= {})[key] = value;
            }
        }
        out[name] = rest;
    }
    return { shared, profiles: out };
}

/**
 * The Custom run's profile file from the settings the phone sent: only what a profile may set, checked
 * as for a profile (so no email, Reddit login or other secret can come from the phone), over nothing;
 * the run reads the shared file and the program's defaults under it as any run does. Null when it names
 * no usable subreddit.
 */
export function customProfile(settings) {
    const clean = cleanSettings(settings, 'profile');
    if (!clean.reddit.subreddits?.length) return null;
    return applySettings({}, settings, 'profile');
}

// --- Progress ---

/** How far along a run is, 0-100, from what the program last wrote */
export function percentOf(progress) {
    if (!progress) return 0;
    switch (progress.stage) {
        case 'subreddits':
            return progress.total > 0 ? Math.min(90, Math.floor((progress.index / progress.total) * 90)) : 0;
        case 'book': return 92;
        case 'send': return 96;
        case 'done': return 100;
        default: return 0;
    }
}

// --- Scheduled runs ---

/** "HH:MM" as [hours, minutes], or null */
function parseTime(time) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(typeof time === 'string' ? time.trim() : '');
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h <= 23 && min <= 59 ? [h, min] : null;
}

/**
 * The latest time at or before [now] (a Date, local time) that the repeat in [schedule] falls on, as
 * epoch ms, or null when it's off or unreadable. Weekday 1 is Monday, 7 Sunday.
 */
export function lastRepeat(schedule, now) {
    const repeat = schedule?.repeat;
    if (repeat !== 'daily' && repeat !== 'weekly') return null;
    const time = parseTime(schedule.time);
    if (!time) return null;
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), time[0], time[1], 0, 0);
    if (repeat === 'daily') {
        if (at > now) at.setDate(at.getDate() - 1);
        return at.getTime();
    }
    const weekday = Number(schedule.weekday);
    if (!(weekday >= 1 && weekday <= 7)) return null;
    // JavaScript's days run from Sunday 0
    const target = weekday % 7;
    let back = (at.getDay() - target + 7) % 7;
    at.setDate(at.getDate() - back);
    if (at > now) at.setDate(at.getDate() - 7);
    return at.getTime();
}

/** A one-off's time and whether it emails the book: from `at` or `{at, send}` */
function onceEntry(value) {
    if (typeof value === 'number') return { at: value, send: true };
    if (value && typeof value === 'object' && typeof value.at === 'number') return { at: value.at, send: value.send !== false };
    return null;
}

/**
 * What [schedule] (one profile's) asks for at [now] (epoch ms), given [state] ({lastRepeat}):
 *   run:  null, or {kind: "repeat"|"once", at, send, id?} - the run due now (the earliest due);
 *   drop: one-off ids to remove (due and run, too late to catch up, or unreadable);
 *   lastRepeat: the repeat time now dealt with (run or skipped), to keep in the state.
 * A time is due from when it comes until CATCH_UP_MS after; later than that it's skipped. A repeat is
 * never run for a time before the schedule was last changed (updatedAt) or already dealt with.
 */
export function scheduleDue(schedule, state, now) {
    const out = { run: null, drop: [], lastRepeat: state?.lastRepeat ?? null };
    if (!schedule || typeof schedule !== 'object') return out;
    const due = [];
    for (const [id, value] of Object.entries(schedule.once ?? {})) {
        const entry = onceEntry(value);
        if (!entry) { out.drop.push(id); continue; }
        if (entry.at > now) continue;
        if (now - entry.at > CATCH_UP_MS) out.drop.push(id);
        else due.push({ kind: 'once', id, at: entry.at, send: entry.send });
    }
    const last = lastRepeat(schedule, new Date(now));
    if (last !== null && last > (state?.lastRepeat ?? 0) && last > (Number(schedule.updatedAt) || 0)) {
        if (now - last <= CATCH_UP_MS) due.push({ kind: 'repeat', at: last, send: true });
        else out.lastRepeat = last;
    }
    due.sort((a, b) => a.at - b.at);
    out.run = due[0] ?? null;
    if (out.run?.kind === 'once') out.drop.push(out.run.id);
    if (out.run?.kind === 'repeat') out.lastRepeat = out.run.at;
    // A repeat and a one-off due together are one run
    if (out.run) for (const d of due.slice(1)) {
        if (d.kind === 'once') out.drop.push(d.id);
        else out.lastRepeat = d.at;
    }
    return out;
}

// --- An issue's contents, for the phone's lists ---

/** The contents file's name for an issue's file: "daily_2026-11-23_21-40.json" */
export function contentsName(issueFile) {
    return issueFile.replace(/\.epub$/, '.json');
}

// --- Issues on Drive ---

const ISSUE_RE = /^(daily|weekly|[a-z0-9-]+)_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})\.epub$/;

/** "daily_2026-11-23_21-40.epub" from "reddit_2026-11-23_21-40.epub" */
export function issueName(profile, epub) {
    const m = /(\d{4}-\d{2}-\d{2}_\d{2}-\d{2})\.epub$/.exec(epub ?? '');
    const stamp = m ? m[1] : new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    return `${profile}_${stamp}.epub`;
}

/** The issues in a folder listing, newest first, and which ones are past what's kept */
export function sortIssues(files, keep) {
    const issues = files
        .map(f => ({ f, m: ISSUE_RE.exec(f.name) }))
        .filter(x => x.m)
        .map(({ f, m }) => ({ file: f.name, profile: m[1], date: `${m[2]} ${m[3]}:${m[4]}`, size: f.size }))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const seen = {};
    const kept = [];
    const extra = [];
    for (const issue of issues) {
        seen[issue.profile] = (seen[issue.profile] ?? 0) + 1;
        (seen[issue.profile] <= (keep[issue.profile] ?? 4) ? kept : extra).push(issue);
    }
    return { kept, extra };
}

// --- Keeping secrets out of what's sent ---

function secretsOf(userConfig) {
    const e = userConfig?.email ?? {};
    const o = userConfig?.reddit?.oauth2 ?? {};
    let cookie = '';
    try { cookie = fs.readFileSync(path.join(__dirname, '.reddit-cookie'), 'utf8').trim(); } catch { /* none */ }
    return [e.gmx?.password, e.gmail?.appPassword, o.clientSecret, o.password, cookie, process.env.REDDIT_COOKIE]
        .filter(s => typeof s === 'string' && s.length >= 4);
}

export function scrub(text, secrets) {
    let out = String(text ?? '');
    for (const s of secrets) out = out.split(s).join('***');
    return out.replace(/reddit_session=[^;\s]+/g, 'reddit_session=***').replace(/token_v2=[^;\s]+/g, 'token_v2=***');
}

// --- The bridge ---

export class Bridge {
    constructor(settings) {
        this.url = settings.url.trim().replace(/\/+$/, '');
        this.key = settings.key.trim();
        this.drive = settings.driveFolder ?? 'G:\\My Drive\\JLauncher\\Newsletter';
        this.keep = { daily: 7, weekly: 4, [CUSTOM]: 7, ...(settings.keep ?? {}) };
        this.profiles = { daily: 'user-config.daily.json', weekly: 'user-config.json', ...(settings.profiles ?? {}) };
        this.local = settings.localFolder;
        // "email": false in the settings makes every run without emailing it (a test bridge)
        this.email = settings.email !== false;
        this.child = null;
        this.run = null;
        this.pendingCopies = [];
        this.lastHeartbeat = 0;
        this.lastProfilesSent = {};
        this.scheduleState = {};
        this.lastDriveStart = 0;
    }

    /**
     * Google Drive for desktop isn't running (its drive is missing), as after a reboot when it didn't
     * start at sign-in: starts it, at most every 5 minutes, so finished issues still reach Drive.
     */
    startDrive() {
        if (process.platform !== 'win32' || Date.now() - this.lastDriveStart < 5 * 60_000) return;
        this.lastDriveStart = Date.now();
        const base = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Drive File Stream');
        let exe = null;
        try {
            const versions = fs.readdirSync(base).filter(v => /^\d+(\.\d+)*$/.test(v))
                .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
            exe = versions.map(v => path.join(base, v, 'GoogleDriveFS.exe')).find(f => fs.existsSync(f)) ?? null;
        } catch { /* not installed */ }
        if (!exe) return this.log('Google Drive is not running and GoogleDriveFS.exe was not found');
        this.log('Google Drive is not running: starting it');
        try { spawn(exe, ['--startup_mode'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) { this.log(`Starting Google Drive failed: ${e.message}`); }
    }

    log(message) {
        const line = `${new Date().toISOString()} ${message}\n`;
        process.stdout.write(line);
        try {
            const file = path.join(this.local, 'newsletter-bridge.log');
            if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) fs.renameSync(file, `${file}.old`);
            fs.appendFileSync(file, line);
        } catch { /* logging is best effort */ }
    }

    endpoint(p) { return `${this.url}/lockdown/${this.key}/newsletter/${p}.json`; }

    async request(method, p, body) {
        const res = await fetch(this.endpoint(p), {
            method,
            headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`${method} ${p}: HTTP ${res.status}`);
        return method === 'GET' ? res.json() : null;
    }

    profilePath(profile) {
        // The Custom run's file is made for each run, beside the bridge's log
        if (profile === CUSTOM) return path.join(this.local, 'newsletter-custom.json');
        const file = profile === SHARED ? SHARED_FILE : this.profiles[profile];
        return file ? resolve(file) : null;
    }

    /** Moves what the profiles share into the shared file, once */
    moveToShared() {
        if (fs.existsSync(this.profilePath(SHARED))) return;
        const files = {};
        for (const profile of Object.keys(this.profiles)) {
            const config = this.readProfile(profile);
            if (config) files[profile] = config;
        }
        if (!Object.keys(files).length) return;
        const { shared, profiles } = moveToShared(files);
        for (const [profile, config] of Object.entries(profiles)) {
            const file = this.profilePath(profile);
            fs.copyFileSync(file, `${file}.bak`);
            fs.writeFileSync(file, JSON.stringify(config, null, 2));
        }
        fs.writeFileSync(this.profilePath(SHARED), JSON.stringify(shared, null, 2));
        this.log(`Moved the shared settings into ${SHARED_FILE}`);
    }

    /** Every secret a run of [profile] could use, to keep out of what's sent */
    secrets(profile) {
        const merged = deepMerge(deepMerge({}, this.readProfile(SHARED) ?? {}), this.readProfile(profile) ?? {});
        return secretsOf(merged);
    }

    readProfile(profile) {
        const file = this.profilePath(profile);
        return file ? readJson(file) : null;
    }

    async setStatus(fields) {
        this.status = { ...(this.status ?? {}), ...fields, at: Date.now() };
        await this.request('PUT', 'status', this.status);
    }

    // Settings

    async publishProfiles(force = false) {
        for (const profile of [...Object.keys(this.profiles), SHARED]) {
            const file = this.profilePath(profile);
            const exists = file && fs.existsSync(file);
            // The shared settings go even before there's a file for them, as the defaults
            if (!exists && profile !== SHARED) continue;
            const changed = exists ? fs.statSync(file).mtimeMs : 0;
            if (!force && this.lastProfilesSent[profile] === changed) continue;
            const kind = profile === SHARED ? 'shared' : 'profile';
            const settings = publicSettings(this.readProfile(profile), kind);
            await this.request('PUT', `profiles/${profile}`, { settings, updatedAt: Date.now() });
            this.lastProfilesSent[profile] = changed;
        }
    }

    async applySettingsRequest(req) {
        const shared = req.profile === SHARED;
        const user = this.readProfile(req.profile) ?? (shared ? {} : null);
        if (!user) return this.log(`Settings for unknown profile "${req.profile}" ignored`);
        const next = applySettings(user, req.settings, shared ? 'shared' : 'profile');
        const file = this.profilePath(req.profile);
        if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
        fs.writeFileSync(file, JSON.stringify(next, null, 2));
        this.log(`Settings for ${req.profile} changed from the phone`);
        await this.publishProfiles(true);
    }

    // Runs

    /**
     * The profile file a run of [req] reads, writing the Custom run's from its settings first; with no
     * file, the reason there's nothing to run
     */
    prepareRun(req) {
        if (req.profile === CUSTOM) {
            const config = customProfile(req.settings);
            if (!config) return { file: null, message: 'No subreddits for the custom run' };
            const file = this.profilePath(CUSTOM);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(config, null, 2));
            return { file };
        }
        const file = req.profile === SHARED ? null : this.profilePath(req.profile);
        if (!file || !fs.existsSync(file)) return { file: null, message: `No settings file for ${req.profile}` };
        return { file };
    }

    async startRun(id, req) {
        if (this.child) return this.log(`Run request for ${req.profile} ignored: a run is going`);
        const { file, message } = this.prepareRun(req);
        if (!file) {
            return this.setStatus({ state: 'failed', profile: req.profile, message, finishedAt: Date.now(), requestId: id });
        }
        const progressFile = path.join(this.local, 'newsletter-progress.json');
        try { fs.rmSync(progressFile, { force: true }); } catch { /* none */ }
        const logFile = path.join(__dirname, 'newsletter-log.txt');
        try { fs.rmSync(logFile, { force: true }); } catch { /* none */ }

        const send = req.send !== false && this.email;
        this.run = { id, profile: req.profile, progressFile, logFile, startedAt: Date.now(), stopped: false, lastProgress: '', send };
        this.child = spawn(process.execPath, ['--no-deprecation', 'index.js', ...(send ? ['--send'] : [])], {
            cwd: __dirname,
            windowsHide: true,
            stdio: 'ignore',
            env: { ...process.env, REDDIT_CONFIG: file, NEWSLETTER_PROGRESS_FILE: progressFile, LOG_FILE: logFile },
        });
        this.log(`Started ${req.profile}${send ? '' : ' without emailing it'}${req.scheduled ? ' (scheduled)' : ''} (pid ${this.child.pid})`);
        this.status = {};
        await this.setStatus({ state: 'running', profile: req.profile, requestId: id, startedAt: this.run.startedAt, stage: 'starting', percent: 0,
            scheduled: req.scheduled === true, emailed: send });

        this.child.on('exit', code => { this.finishRun(code).catch(e => this.log(`Finishing the run failed: ${e.message}`)); });
        this.progressTimer = setInterval(() => this.checkProgress().catch(e => this.log(`Progress: ${e.message}`)), PROGRESS_MS);
    }

    readProgress() {
        try { return JSON.parse(fs.readFileSync(this.run.progressFile, 'utf8')); } catch { return null; }
    }

    async checkProgress() {
        if (!this.run) return;
        const raw = (() => { try { return fs.readFileSync(this.run.progressFile, 'utf8'); } catch { return ''; } })();
        if (!raw || raw === this.run.lastProgress) return;
        this.run.lastProgress = raw;
        const p = this.readProgress();
        if (!p) return;
        await this.setStatus({
            stage: p.stage,
            index: p.index ?? null,
            total: p.total ?? null,
            subreddit: p.subreddit ?? null,
            percent: percentOf(p),
            epub: p.epub ?? this.status?.epub ?? null,
        });
    }

    async stopRun() {
        if (!this.child) return;
        this.run.stopped = true;
        this.log(`Stopping pid ${this.child.pid}`);
        await new Promise(resolve => execFile('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], () => resolve()));
    }

    lastErrorLine(secrets) {
        try {
            const lines = fs.readFileSync(this.run.logFile, 'utf8').split(/\r?\n/).filter(l => /\[(ERROR|FATAL)/.test(l));
            const last = lines.at(-1);
            return last ? scrub(last.replace(/^\[[^\]]*\]\s*\[[^\]]*\]\s*/, ''), secrets).slice(0, 200) : null;
        } catch { return null; }
    }

    async finishRun(code) {
        clearInterval(this.progressTimer);
        await this.checkProgress().catch(() => {});
        const run = this.run;
        const progress = this.readProgress();
        const secrets = this.secrets(run.profile);
        this.child = null;
        this.run = null;

        const epub = progress?.epub;
        if (epub && fs.existsSync(path.join(__dirname, epub))) {
            const name = issueName(run.profile, epub);
            // The contents file first, so the phone has it by the time it sees the issue
            const contents = path.join(__dirname, contentsName(epub));
            if (fs.existsSync(contents)) this.pendingCopies.push({ from: contents, name: contentsName(name) });
            this.pendingCopies.push({ from: path.join(__dirname, epub), name });
        }
        const sent = code === 0 && progress?.stage === 'done';
        const state = run.stopped ? 'stopped' : sent ? 'sent' : 'failed';
        const message = state === 'failed' ? (this.lastErrorLine(secrets) ?? `Exited with code ${code}`) : null;
        this.log(`Run of ${run.profile} ended: ${state}${message ? ` (${message})` : ''}`);
        await this.setStatus({
            state,
            finishedAt: Date.now(),
            percent: sent ? 100 : this.status?.percent ?? 0,
            message,
            issue: this.pendingCopies.at(-1)?.name ?? null,
        });
        await this.syncIssues();
    }

    // Issues

    async syncIssues() {
        if (!fs.existsSync(path.dirname(this.drive))) {
            // Drive isn't mounted: start it, tell the phone the issue waits for it, and try again later
            this.startDrive();
            if (this.pendingCopies.length && !this.status?.waitingForDrive) await this.setStatus({ waitingForDrive: true });
            return;
        }
        fs.mkdirSync(this.drive, { recursive: true });
        const copying = this.pendingCopies.length > 0;
        while (this.pendingCopies.length) {
            const { from, name } = this.pendingCopies[0];
            if (fs.existsSync(from)) fs.copyFileSync(from, path.join(this.drive, name));
            this.log(`Copied ${name} to Drive`);
            this.pendingCopies.shift();
        }
        const files = fs.readdirSync(this.drive).map(name => {
            try { return { name, size: fs.statSync(path.join(this.drive, name)).size }; } catch { return null; }
        }).filter(Boolean);
        const { kept, extra } = sortIssues(files, this.keep);
        for (const issue of extra) {
            fs.rmSync(path.join(this.drive, issue.file), { force: true });
            fs.rmSync(path.join(this.drive, contentsName(issue.file)), { force: true });
            this.log(`Removed old issue ${issue.file}`);
        }
        if (copying && this.status?.waitingForDrive) await this.setStatus({ waitingForDrive: null });
        const listing = JSON.stringify(kept);
        if (listing !== this.lastIssues) {
            await this.request('PUT', 'issues', kept.length ? kept : null);
            this.lastIssues = listing;
        }
    }

    /** Deletes the issues [files] (only issue files) and their contents files from Drive */
    async deleteIssues(files) {
        if (!fs.existsSync(this.drive)) return;
        for (const file of asList(files)) {
            if (typeof file !== 'string' || !ISSUE_RE.test(file) || path.basename(file) !== file) continue;
            fs.rmSync(path.join(this.drive, file), { force: true });
            fs.rmSync(path.join(this.drive, contentsName(file)), { force: true });
            this.log(`Deleted ${file} from the phone`);
        }
        this.lastIssues = null;
        await this.syncIssues();
    }

    // Scheduled runs

    async checkSchedule() {
        const schedules = (await this.request('GET', 'schedule')) ?? {};
        const now = Date.now();
        for (const profile of Object.keys(this.profiles)) {
            const schedule = schedules[profile];
            if (!schedule) continue;
            const before = this.scheduleState[profile] ?? {};
            const due = scheduleDue(schedule, before, now);
            // A run going: what's due waits for it (until it's too late)
            if (due.run && this.child) continue;
            for (const id of due.drop) {
                if (id === due.run?.id) continue;
                await this.request('DELETE', `schedule/${profile}/once/${id}`);
                this.log(`Skipped the ${profile} run set for ${new Date(onceEntry(schedule.once?.[id])?.at ?? 0).toLocaleString()}: the PC was away`);
            }
            if (due.lastRepeat !== (before.lastRepeat ?? null)) {
                this.scheduleState[profile] = { ...before, lastRepeat: due.lastRepeat };
                await this.request('PUT', `scheduleState/${profile}`, this.scheduleState[profile]);
            }
            if (!due.run) continue;
            if (due.run.kind === 'once') await this.request('DELETE', `schedule/${profile}/once/${due.run.id}`);
            this.log(`Scheduled ${profile} run for ${new Date(due.run.at).toLocaleString()}`);
            await this.startRun(`schedule-${profile}-${due.run.at}`, { type: 'run', profile, send: due.run.send, scheduled: true });
        }
    }

    // Requests

    async checkRequests() {
        const requests = await this.request('GET', 'requests');
        if (!requests) return;
        for (const id of Object.keys(requests).sort()) {
            const req = requests[id];
            await this.request('DELETE', `requests/${id}`);
            if (!req || typeof req !== 'object') continue;
            const age = Date.now() - (Number(req.at) || 0);
            this.log(`Request ${id}: ${req.type}${req.profile ? ` ${req.profile}` : ''}`);
            if (req.type === 'run') {
                if (age > REQUEST_MAX_AGE_MS) {
                    await this.setStatus({ state: 'expired', profile: req.profile, requestId: id, finishedAt: Date.now(), message: null });
                } else {
                    await this.startRun(id, req);
                }
            } else if (req.type === 'stop') {
                await this.stopRun();
            } else if (req.type === 'settings') {
                await this.applySettingsRequest(req);
            } else if (req.type === 'delete') {
                await this.deleteIssues(req.files);
            }
        }
    }

    async heartbeat(force = false) {
        if (!force && Date.now() - this.lastHeartbeat < HEARTBEAT_MS) return;
        await this.request('PATCH', 'bridge', { seen: Date.now(), version: VERSION, host: os.hostname() });
        this.lastHeartbeat = Date.now();
    }

    async tick() {
        for (const step of [() => this.checkRequests(), () => this.checkSchedule(), () => this.publishProfiles(), () => this.syncIssues(), () => this.heartbeat()]) {
            try { await step(); } catch (e) { this.log(e.message); }
        }
    }

    async start(once) {
        this.log(`Bridge started${once ? ' (once)' : ''}`);
        try { this.moveToShared(); } catch (e) { this.log(`Moving the shared settings failed: ${e.message}`); }
        try {
            this.status = (await this.request('GET', 'status')) ?? {};
            this.scheduleState = (await this.request('GET', 'scheduleState')) ?? {};
            // A run that was going when this PC stopped can't be followed any more
            if (this.status.state === 'running') await this.setStatus({ state: 'failed', message: 'The PC stopped during the run', finishedAt: Date.now() });
            await this.heartbeat(true);
            await this.publishProfiles(true);
        } catch (e) { this.log(e.message); }
        await this.tick();
        if (once) return;
        setInterval(() => this.tick(), POLL_MS);
    }
}

function loadBridgeSettings() {
    const other = process.env.JLAUNCHER_BRIDGE_SETTINGS;
    const local = other ? path.dirname(path.resolve(other)) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'), 'JLauncher');
    fs.mkdirSync(local, { recursive: true });
    const file = other ? path.resolve(other) : path.join(local, 'newsletter-bridge.json');
    if (!fs.existsSync(file)) {
        console.error(`Missing ${file}. Put {"url": "<Firebase database URL>", "key": "<pairing key>"} in it.`);
        process.exit(1);
    }
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!settings.url || !settings.key) {
        console.error(`${file} needs "url" and "key".`);
        process.exit(1);
    }
    return { ...settings, localFolder: local };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const bridge = new Bridge(loadBridgeSettings());
    bridge.start(process.argv.includes('--once'));
}

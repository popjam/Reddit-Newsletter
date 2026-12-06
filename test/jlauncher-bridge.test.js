import test from 'node:test';
import assert from 'node:assert/strict';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge, cleanSettings, cleanSubreddit, publicSettings, applySettings, moveToShared, percentOf, issueName, sortIssues, scrub,
    scheduleDue, lastRepeat, contentsName, CATCH_UP_MS } from '../jlauncher-bridge.js';
import { loadUserConfig, splitShared } from '../config-loader.js';

const userConfig = {
    email: { provider: 'gmx', gmx: { email: 'me@example.com', password: 'secret-pass' }, kindle: { email: 'me@kindle.com' } },
    reddit: {
        enableOAuth2: false,
        oauth2: { clientId: 'id', clientSecret: 'oauth-secret', password: 'reddit-pass' },
        sourceMode: 'html',
        subreddits: ['worldnews', { name: 'science', postsPerSubreddit: 5 }],
        defaults: { postsPerSubreddit: 10, commentsPerPost: 0, timeframe: 'week' },
    },
    epub: { title: 'Reddit Daily Newsletter', hierarchicalTOC: true },
};

test('public settings leave out email and Reddit credentials', () => {
    const s = publicSettings(userConfig);
    const text = JSON.stringify(s);
    for (const secret of ['secret-pass', 'oauth-secret', 'reddit-pass', 'me@example.com', 'me@kindle.com']) {
        assert.ok(!text.includes(secret), secret);
    }
    assert.deepEqual(s.reddit.subreddits, ['worldnews', { name: 'science', postsPerSubreddit: 5 }]);
    assert.equal(s.reddit.defaults.timeframe, 'week');
    // Filled in from the program's defaults
    assert.equal(s.reddit.defaults.skipAutoModerator, true);
    assert.equal(s.epub.title, 'Reddit Daily Newsletter');
    // What both share isn't a profile's
    assert.equal(s.reddit.imageOptimizationPreset, undefined);
    assert.equal(s.reddit.sourceMode, undefined);
    assert.equal(s.epub.hierarchicalTOC, undefined);
});

test('shared settings are only the shared ones, without credentials', () => {
    const s = publicSettings(userConfig, 'shared');
    const text = JSON.stringify(s);
    for (const secret of ['secret-pass', 'oauth-secret', 'reddit-pass', 'me@example.com', 'me@kindle.com']) {
        assert.ok(!text.includes(secret), secret);
    }
    assert.equal(s.reddit.sourceMode, 'html');
    assert.equal(s.reddit.imageOptimizationPreset, 'default');
    assert.equal(s.reddit.galleryFirstImageOnly, false);
    assert.equal(s.reddit.articleImages, 'all');
    assert.equal(s.reddit.subreddits, undefined);
    assert.equal(s.reddit.defaults, undefined);
    assert.equal(s.epub.title, undefined);
    assert.equal(s.epub.hierarchicalTOC, true);
});

test('shared changes are checked and kept to the shared settings', () => {
    const next = applySettings({ email: { gmx: { password: 'secret-pass' } } }, {
        reddit: { galleryFirstImageOnly: true, articleImages: 'top', subreddits: ['news'], defaults: { commentsPerPost: 3 } },
        epub: { title: 'x', generateDatedCover: false },
    }, 'shared');
    assert.equal(next.email.gmx.password, 'secret-pass');
    assert.equal(next.reddit.galleryFirstImageOnly, true);
    assert.equal(next.reddit.articleImages, 'top');
    assert.equal(next.reddit.subreddits, undefined);
    assert.equal(next.reddit.defaults, undefined);
    assert.equal(next.epub.title, undefined);
    assert.equal(next.epub.generateDatedCover, false);
    assert.equal(applySettings({}, { reddit: { articleImages: 'some' } }, 'shared').reddit.articleImages, undefined);
});

test('the profiles move what they share into the shared file', () => {
    const daily = { ...structuredClone(userConfig), reddit: { ...structuredClone(userConfig.reddit), defaults: { timeframe: 'day' } } };
    const weekly = structuredClone(userConfig);
    weekly.epub.hierarchicalTOC = false;
    const { shared, profiles } = moveToShared({ daily, weekly });
    assert.equal(shared.email.gmx.password, 'secret-pass');
    assert.equal(shared.reddit.oauth2.clientSecret, 'oauth-secret');
    assert.equal(shared.reddit.sourceMode, 'html');
    // The weekly wins where they differ, and the daily keeps its own value
    assert.equal(shared.epub.hierarchicalTOC, false);
    assert.equal(profiles.daily.epub.hierarchicalTOC, true);
    assert.equal(profiles.weekly.epub.hierarchicalTOC, undefined);
    for (const p of Object.values(profiles)) {
        assert.equal(p.email, undefined);
        assert.equal(p.reddit.oauth2, undefined);
        assert.equal(p.reddit.sourceMode, undefined);
        assert.ok(p.reddit.subreddits.length);
        assert.equal(p.epub.title, 'Reddit Daily Newsletter');
    }
    assert.equal(profiles.daily.reddit.defaults.timeframe, 'day');
});

test('splitting leaves the original alone', () => {
    const { shared, own } = splitShared(userConfig);
    assert.equal(shared.reddit.sourceMode, 'html');
    assert.equal(own.reddit.sourceMode, undefined);
    assert.equal(userConfig.reddit.sourceMode, 'html');
});

test('a run reads defaults, then the shared file, then the profile', () => {
    const { config } = loadUserConfig({ profileFile: 'test/does-not-exist.json' });
    assert.equal(config.reddit.articleImages !== undefined, true);
});

test('subreddit names and overrides are checked', () => {
    assert.equal(cleanSubreddit('AskReddit'), 'AskReddit');
    assert.equal(cleanSubreddit('../etc'), null);
    assert.equal(cleanSubreddit({ name: 'all', sort: 'controversial', bogus: 1 }).bogus, undefined);
    assert.equal(cleanSubreddit({ name: 'all', sort: 'sideways' }), 'all');
    assert.deepEqual(cleanSubreddit({ name: 'tinder', timeframe: 'day', postsPerSubreddit: '10' }), { name: 'tinder', timeframe: 'day', postsPerSubreddit: 10 });
});

test('cleaning drops unknown keys and bad values', () => {
    const s = cleanSettings({
        email: { gmx: { password: 'x' } },
        reddit: { sourceMode: 'ftp', downloadImages: 'yes', enableOAuth2: true, defaults: { commentsPerPost: -1, sort: 'top' }, subreddits: { 0: 'news', 2: 'aus' } },
        epub: { title: '  Weekly  ', creator: 'x' },
    });
    assert.deepEqual(s, { reddit: { defaults: { sort: 'top' }, subreddits: ['news', 'aus'] }, epub: { title: 'Weekly' } });
    // A profile can't set what's shared
    assert.equal(cleanSettings({ reddit: { downloadImages: false } }).reddit.downloadImages, undefined);
});

test('applying keeps email and credentials and replaces what the phone changed', () => {
    const next = applySettings(userConfig, {
        reddit: { randomizeSubredditOrder: true, defaults: { commentsPerPost: 3 }, subreddits: ['aus', { name: 'all', sort: 'controversial' }] },
        epub: { title: 'Weekly' },
        email: { gmx: { password: 'hacked' } },
    });
    assert.equal(next.email.gmx.password, 'secret-pass');
    assert.equal(next.reddit.oauth2.clientSecret, 'oauth-secret');
    assert.equal(next.reddit.randomizeSubredditOrder, true);
    assert.equal(next.reddit.defaults.commentsPerPost, 3);
    assert.equal(next.reddit.defaults.timeframe, 'week');
    assert.deepEqual(next.reddit.subreddits, ['aus', { name: 'all', sort: 'controversial' }]);
    assert.equal(next.epub.title, 'Weekly');
    assert.equal(next.epub.hierarchicalTOC, true);
    // The original isn't changed
    assert.equal(userConfig.reddit.defaults.commentsPerPost, 0);
});

test('an empty subreddit list never replaces the real one', () => {
    const next = applySettings(userConfig, { reddit: { subreddits: [] } });
    assert.equal(next.reddit.subreddits.length, 2);
});

test('percent follows the stages', () => {
    assert.equal(percentOf({ stage: 'subreddits', index: 0, total: 61 }), 0);
    assert.equal(percentOf({ stage: 'subreddits', index: 12, total: 61 }), 17);
    assert.equal(percentOf({ stage: 'book' }), 92);
    assert.equal(percentOf({ stage: 'send' }), 96);
    assert.equal(percentOf({ stage: 'done' }), 100);
    assert.equal(percentOf(null), 0);
});

test('issues are named by profile and kept per profile', () => {
    assert.equal(issueName('daily', 'reddit_2026-11-23_21-40.epub'), 'daily_2026-11-23_21-40.epub');
    const files = [
        { name: 'daily_2026-11-20_07-00.epub', size: 1 },
        { name: 'daily_2026-11-23_07-00.epub', size: 2 },
        { name: 'weekly_2026-11-22_19-25.epub', size: 3 },
        { name: 'daily_2026-11-21_07-00.epub', size: 4 },
        { name: 'notes.txt', size: 5 },
    ];
    const { kept, extra } = sortIssues(files, { daily: 2, weekly: 4 });
    assert.deepEqual(kept.map(i => i.file), ['daily_2026-11-23_07-00.epub', 'weekly_2026-11-22_19-25.epub', 'daily_2026-11-21_07-00.epub']);
    assert.deepEqual(extra.map(i => i.file), ['daily_2026-11-20_07-00.epub']);
    assert.equal(kept[0].date, '2026-11-23 07:00');
});

test('secrets are scrubbed from messages', () => {
    assert.equal(scrub('login failed for secret-pass', ['secret-pass']), 'login failed for ***');
    assert.equal(scrub('cookie reddit_session=abc.def; x=1', []), 'cookie reddit_session=***; x=1');
});

// --- Scheduled runs (local time) ---

const local = (d, h, m = 0) => new Date(2026, 11, d, h, m, 0, 0).getTime(); // December 2026; Sat 5 Dec

test('a daily repeat falls on today or yesterday at its time', () => {
    const now = new Date(local(5, 10));
    assert.equal(lastRepeat({ repeat: 'daily', time: '07:30' }, now), local(5, 7, 30));
    assert.equal(lastRepeat({ repeat: 'daily', time: '21:00' }, now), local(4, 21));
    assert.equal(lastRepeat({ repeat: 'off', time: '07:00' }, now), null);
    assert.equal(lastRepeat({ repeat: 'daily', time: '7am' }, now), null);
});

test('a weekly repeat falls on its weekday', () => {
    const now = new Date(local(5, 10)); // a Saturday
    assert.equal(lastRepeat({ repeat: 'weekly', weekday: 6, time: '07:00' }, now), local(5, 7));
    assert.equal(lastRepeat({ repeat: 'weekly', weekday: 6, time: '18:00' }, now), local(5 - 7, 18));
    assert.equal(lastRepeat({ repeat: 'weekly', weekday: 1, time: '07:00' }, now), local(5 - 5, 7)); // Monday 30 Nov
    assert.equal(lastRepeat({ repeat: 'weekly', weekday: 7, time: '07:00' }, now), local(5 - 6, 7)); // Sunday 29 Nov
    assert.equal(lastRepeat({ repeat: 'weekly', weekday: 0, time: '07:00' }, now), null);
});

test('a repeat runs once at its time, not for times before it was set', () => {
    const schedule = { repeat: 'daily', time: '07:00', updatedAt: local(4, 12) };
    // Not yet today; yesterday's 07:00 was before it was set
    assert.equal(scheduleDue(schedule, {}, local(5, 6, 59)).run, null);
    const due = scheduleDue(schedule, {}, local(5, 7, 0));
    assert.deepEqual(due.run, { kind: 'repeat', at: local(5, 7), send: true });
    assert.equal(due.lastRepeat, local(5, 7));
    // Dealt with: not again
    assert.equal(scheduleDue(schedule, { lastRepeat: local(5, 7) }, local(5, 7, 1)).run, null);
    // Set after today's time: waits for tomorrow's
    assert.equal(scheduleDue({ ...schedule, updatedAt: local(5, 8) }, {}, local(5, 9)).run, null);
});

test('a run slept through starts within two hours, else it is skipped', () => {
    const schedule = { repeat: 'daily', time: '07:00', updatedAt: 0, once: { a: local(5, 8), b: local(5, 1) } };
    const woke = scheduleDue(schedule, { lastRepeat: local(4, 7) }, local(5, 8, 30));
    // The repeat (07:00) and the one-off (08:00) are both due: one run, both dealt with; 01:00 is too late
    assert.equal(woke.run.kind, 'repeat');
    assert.deepEqual(woke.drop.sort(), ['a', 'b']);
    assert.equal(woke.lastRepeat, local(5, 7));
    const late = scheduleDue({ repeat: 'daily', time: '07:00', updatedAt: 0 }, { lastRepeat: local(4, 7) }, local(5, 7) + CATCH_UP_MS + 1);
    assert.equal(late.run, null);
    assert.equal(late.lastRepeat, local(5, 7));
});

test('one-offs run at their time, without email when asked', () => {
    const schedule = { repeat: 'off', once: { x: local(5, 12), y: { at: local(5, 11), send: false }, junk: 'soon' } };
    assert.deepEqual(scheduleDue(schedule, {}, local(5, 10)).run, null);
    assert.deepEqual(scheduleDue(schedule, {}, local(5, 10)).drop, ['junk']);
    const due = scheduleDue(schedule, {}, local(5, 11, 5));
    assert.deepEqual(due.run, { kind: 'once', id: 'y', at: local(5, 11), send: false });
    assert.deepEqual(due.drop.sort(), ['junk', 'y']);
    assert.equal(scheduleDue(null, {}, local(5, 11)).run, null);
});

test('contents files sit beside their issues', () => {
    assert.equal(contentsName('daily_2026-11-23_21-40.epub'), 'daily_2026-11-23_21-40.json');
    assert.equal(contentsName(issueName('weekly', 'reddit_2026-11-23_21-40.epub')), 'weekly_2026-11-23_21-40.json');
});

test('an issue waits for Google Drive when it is not running, then is copied', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-drive-'));
    const root = path.join(tmp, 'drive');
    const bridge = new Bridge({ url: 'http://x', key: 'k', driveFolder: path.join(root, 'Newsletter'), localFolder: tmp });
    const puts = [];
    bridge.request = async (method, p, body) => { puts.push([method, p, body]); };
    bridge.log = () => {};
    let started = 0;
    bridge.startDrive = () => { started++; };
    const from = path.join(tmp, 'daily.epub');
    fs.writeFileSync(from, 'x');
    bridge.status = { state: 'sent' };
    bridge.pendingCopies.push({ from, name: 'daily_2026-12-06_09-56.epub' });
    await bridge.syncIssues();
    assert.equal(started, 1);
    assert.equal(bridge.status.waitingForDrive, true);
    fs.mkdirSync(root);
    await bridge.syncIssues();
    assert.ok(fs.existsSync(path.join(root, 'Newsletter', 'daily_2026-12-06_09-56.epub')));
    assert.equal(bridge.status.waitingForDrive, null);
    fs.rmSync(tmp, { recursive: true, force: true });
});

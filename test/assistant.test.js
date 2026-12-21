import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Assistant, settingsFromPairs } from '../assistant.js';

function fakeFirebase() {
    const db = {};
    let pushes = 0;
    const walk = (parts, create) => {
        let node = db;
        for (const p of parts.slice(0, -1)) {
            if (node[p] === undefined || typeof node[p] !== 'object') { if (!create) return [null, null]; node[p] = {}; }
            node = node[p];
        }
        return [node, parts.at(-1)];
    };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const parts = decodeURIComponent(req.url.replace(/\.json$/, '')).split('/').filter(Boolean);
            const value = body ? JSON.parse(body) : undefined;
            let out = null;
            if (req.method === 'GET') {
                const [node, k] = walk(parts, false);
                out = node?.[k] ?? null;
            } else if (req.method === 'PUT') {
                const [node, k] = walk(parts, true);
                node[k] = value;
            } else if (req.method === 'PATCH') {
                const [node, k] = walk(parts, true);
                node[k] = { ...(node[k] ?? {}), ...value };
            } else if (req.method === 'POST') {
                const [node, k] = walk(parts, true);
                const name = `-id${++pushes}`;
                (node[k] ??= {})[name] = value;
                out = { name };
            } else if (req.method === 'DELETE') {
                const [node, k] = walk(parts, false);
                if (node) delete node[k];
            }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(out));
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, db, url: `http://127.0.0.1:${server.address().port}` })));
}

const secretConfig = {
    email: { provider: 'gmx', gmx: { email: 'me@example.com', password: 'secret-pass' }, kindle: { email: 'me@kindle.com' } },
    reddit: { subreddits: ['worldnews', 'science'], defaults: { postsPerSubreddit: 10 } },
    epub: { title: 'Daily' },
};

async function setup() {
    const fb = await fakeFirebase();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-'));
    const drive = path.join(tmp, 'Drive', 'Newsletter');
    fs.mkdirSync(drive, { recursive: true });
    for (const f of ['daily_2026-12-01_10-00.epub', 'daily_2026-12-01_10-00.json', 'weekly_2026-12-02_10-00.epub']) {
        fs.writeFileSync(path.join(drive, f), f.endsWith('.json') ? JSON.stringify({ subreddits: [{ name: 'worldnews', stories: [{ title: 'A story', score: 5, comments: 2 }] }] }) : 'x');
    }
    fs.writeFileSync(path.join(tmp, 'daily.json'), JSON.stringify(secretConfig));
    fs.writeFileSync(path.join(tmp, 'weekly.json'), JSON.stringify({ reddit: { subreddits: ['news'] } }));
    fs.writeFileSync(path.join(tmp, 'newsletter-bridge.log'), `x secret-pass y ${fb.url}/lockdown/pairkey123/ me@kindle.com\n`);
    fb.db.lockdown = { pairkey123: { newsletter: { bridge: { seen: Date.now() } } } };
    const lines = [];
    const a = new Assistant({
        url: fb.url, key: 'pairkey123', localFolder: tmp, driveFolder: drive, sharedFile: path.join(tmp, 'shared.json'),
        profiles: { daily: path.join(tmp, 'daily.json'), weekly: path.join(tmp, 'weekly.json') },
    }, l => lines.push(l));
    const nl = () => fb.db.lockdown.pairkey123.newsletter;
    const read = f => JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8'));
    const done = () => fb.server.close();
    return { a, lines, nl, read, tmp, drive, done };
}

test('run, custom run and stop send the same requests the phone does', async () => {
    const t = await setup();
    try {
        await t.a.dispatch(['run', 'daily', '--no-send']);
        let reqs = Object.values(t.nl().requests);
        assert.equal(reqs[0].type, 'run');
        assert.equal(reqs[0].profile, 'daily');
        assert.equal(reqs[0].send, false);
        assert.ok(Date.now() - reqs[0].at < 5000);

        await t.a.dispatch(['run', 'custom', 'r/worldnews,science', '--posts', '3', '--sort', 'top', '--title', 'Mine']);
        reqs = Object.values(t.nl().requests);
        assert.deepEqual(reqs[1].settings.reddit.subreddits, ['worldnews', 'science']);
        assert.equal(reqs[1].settings.reddit.defaults.postsPerSubreddit, '3');
        assert.equal(reqs[1].settings.epub.title, 'Mine');
        assert.equal(reqs[1].send, undefined);

        await assert.rejects(t.a.dispatch(['run', 'custom', 'bad name!']), /Invalid subreddit name|Not a subreddit/);
        await assert.rejects(t.a.dispatch(['run', 'custom', 'news', '--sort', 'best']), /not a valid value/);
        await assert.rejects(t.a.dispatch(['run', 'monthly']), /Expected/);

        t.nl().status = { state: 'running', profile: 'weekly', percent: 40, stage: 'subreddits', subreddit: 'news', index: 2, total: 5 };
        await assert.rejects(t.a.dispatch(['run', 'daily']), /already running/);
        await t.a.dispatch(['status']);
        assert.match(t.lines.at(-1), /Current run: weekly, running, 40%/);
        await t.a.dispatch(['stop']);
        assert.ok(Object.values(t.nl().requests).some(r => r.type === 'stop'));
    } finally { t.done(); }
});

test('a bridge not heard from lately gives a warning', async () => {
    const t = await setup();
    try {
        t.nl().bridge.seen = Date.now() - 60 * 60_000;
        await t.a.dispatch(['run', 'weekly']);
        assert.match(t.lines.at(-1), /Warning: the bridge/);
    } finally { t.done(); }
});

test('set and subs change only the settings files, keeping secrets', async () => {
    const t = await setup();
    try {
        await t.a.dispatch(['set', 'daily', 'posts=7', 'sort=new', 'title=Morning', 'randomize=true']);
        let d = t.read('daily.json');
        assert.equal(d.reddit.defaults.postsPerSubreddit, 7);
        assert.equal(d.reddit.defaults.sort, 'new');
        assert.equal(d.reddit.randomizeSubredditOrder, true);
        assert.equal(d.epub.title, 'Morning');
        assert.equal(d.email.gmx.password, 'secret-pass');
        assert.ok(fs.existsSync(path.join(t.tmp, 'daily.json.bak')));

        await assert.rejects(t.a.dispatch(['set', 'daily', 'sourceMode=html']), /Unknown setting/);
        await assert.rejects(t.a.dispatch(['set', 'daily', 'sort=best']), /not a valid value/);
        await assert.rejects(t.a.dispatch(['set', 'shared', 'email=x']), /Unknown setting/);
        await t.a.dispatch(['set', 'shared', 'imageOptimizationPreset=aggressive', 'downloadImages=off']);
        assert.deepEqual(t.read('shared.json').reddit, { imageOptimizationPreset: 'aggressive', downloadImages: false });

        await t.a.dispatch(['subs', 'daily', 'add', 'r/books', 'Science']);
        assert.deepEqual(t.read('daily.json').reddit.subreddits, ['worldnews', 'science', 'books']);
        await t.a.dispatch(['subs', 'daily', 'set', 'books', 'posts=3', 'sort=top']);
        assert.deepEqual(t.read('daily.json').reddit.subreddits[2], { name: 'books', postsPerSubreddit: 3, sort: 'top' });
        await t.a.dispatch(['subs', 'daily', 'set', 'books', 'sort=default']);
        assert.deepEqual(t.read('daily.json').reddit.subreddits[2], { name: 'books', postsPerSubreddit: 3 });
        await t.a.dispatch(['subs', 'daily', 'remove', 'books', 'worldnews']);
        assert.deepEqual(t.read('daily.json').reddit.subreddits, ['science']);
        await assert.rejects(t.a.dispatch(['subs', 'daily', 'remove', 'science']), /at least one/);
        await assert.rejects(t.a.dispatch(['subs', 'daily', 'remove', 'nope']), /Not in daily: nope/);

        await t.a.dispatch(['settings']);
        const shown = t.lines.at(-1);
        assert.match(shown, /title: Morning/);
        assert.match(shown, /imageOptimizationPreset: aggressive/);
        for (const s of ['secret-pass', 'me@example.com', 'me@kindle.com']) assert.ok(!shown.includes(s));
    } finally { t.done(); }
});

test('schedule writes what the phone writes and keeps one-off runs', async () => {
    const t = await setup();
    try {
        await t.a.dispatch(['schedule', 'daily', 'weekly', 'Saturday', '7:05']);
        let s = t.nl().schedule.daily;
        assert.equal(s.repeat, 'weekly');
        assert.equal(s.weekday, 6);
        assert.equal(s.time, '07:05');
        const next = new Date(Date.now() + 86_400_000);
        const pad = n => String(n).padStart(2, '0');
        const when = `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T09:30`;
        await t.a.dispatch(['schedule', 'daily', 'once', when, '--no-send']);
        const [id, once] = Object.entries(t.nl().schedule.daily.once)[0];
        assert.equal(once.send, false);
        assert.equal(new Date(once.at).getHours(), 9);
        await t.a.dispatch(['schedule', 'daily', 'daily', '06:00']);
        s = t.nl().schedule.daily;
        assert.equal(s.repeat, 'daily');
        assert.ok(s.once[id]);
        await t.a.dispatch(['schedule']);
        assert.match(t.lines.at(-1), /daily: every day at 06:00/);
        assert.match(t.lines.at(-1), new RegExp(`id ${id}`));
        await t.a.dispatch(['schedule', 'daily', 'cancel', id]);
        assert.deepEqual(Object.keys(t.nl().schedule.daily.once ?? {}), []);
        await t.a.dispatch(['schedule', 'daily', 'off']);
        assert.equal(t.nl().schedule.daily.repeat, 'off');
        await assert.rejects(t.a.dispatch(['schedule', 'daily', 'once', '2020-01-01 10:00']), /in the past/);
        await assert.rejects(t.a.dispatch(['schedule', 'daily', 'daily', '25:00']), /not a valid time/);
    } finally { t.done(); }
});

test('issues, issue contents and delete', async () => {
    const t = await setup();
    try {
        await t.a.dispatch(['issues']);
        assert.match(t.lines.at(-1), /^2026-12-02 10:00\s+weekly/);
        await t.a.dispatch(['issue', 'daily_2026-12-01_10-00.epub']);
        assert.match(t.lines.at(-1), /r\/worldnews\n {2}A story {2}\(5 points, 2 comments\)/);
        await assert.rejects(t.a.dispatch(['issue', '../x.epub']), /is not an issue file/);
        await assert.rejects(t.a.dispatch(['delete', 'daily_2026-12-09_10-00.epub']), /Issue not found/);
        await t.a.dispatch(['delete', 'daily_2026-12-01_10-00.epub']);
        assert.deepEqual(fs.readdirSync(t.drive), ['weekly_2026-12-02_10-00.epub']);
        assert.equal(t.nl().issues.length, 1);
    } finally { t.done(); }
});

test('the log never shows secrets, the database address or the pairing key', async () => {
    const t = await setup();
    try {
        await t.a.dispatch(['log']);
        const text = t.lines.at(-1);
        for (const s of ['secret-pass', 'pairkey123', '127.0.0.1', 'me@kindle.com']) assert.ok(!text.includes(s), s);
        t.a.json = true;
        t.a.say('x', { m: 'secret-pass' });
        assert.ok(!t.lines.at(-1).includes('secret-pass'));
    } finally { t.done(); }
});

test('settingsFromPairs rejects keys for the wrong kind', () => {
    assert.throws(() => settingsFromPairs([['title', 'x']], 'shared'), /Unknown setting/);
    assert.deepEqual(settingsFromPairs([['sourceMode', 'rss']], 'shared').reddit, { sourceMode: 'rss' });
});

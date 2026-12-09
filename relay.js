#!/usr/bin/env node
'use strict';
/**
 * relay.js (tools/f40fv-relay) - robertn's releases watched from GitHub itself, every 3 minutes all day, so his new
 * cluster-render gets our build within minutes whether the owner's Mac is awake or not.
 *
 * Why (5 Dec 2026): GitHub's timer ran one of the build job's four timed runs that day, 1 h 43 min late, and his
 * cluster-render 0.8.25 reached the car with no build of ours. The Mac's watch.js then started the job within 30 s of a
 * release, but only while the Mac was awake. The owner: "we need to figure out a different solution instead of having my
 * mac awake constantly".
 *
 * It runs in a public repo of the owner's (release-relay): public, because GitHub's runners cost nothing there and an
 * environment's wait timer works there, so a look waits its 3 minutes without holding a runner. Nothing of the private
 * repo is in it: which repo, job and folder come from the secret TARGET ("owner/repo job.yml folder"), the token from the
 * secret RELAY_TOKEN (a fine-grained token of the owner's: that repo's Actions read/write and Contents read, nothing else;
 * it is sent to that repo's API calls only, this repo's own calls use the run's GITHUB_TOKEN).
 *  - look.yml: one look, then the next one started; each waits 3 minutes first (environment every-3-minutes);
 *  - guard.yml: one guard, then the next one started; each waits 30 minutes first (environment every-30-minutes): the
 *    looks started again if they stopped. The looks start the guards again if those stopped: each brings the other back;
 *  - restart.yml: GitHub's timer, every 10 minutes on paper (asked twice an hour, it ran about twice a day, 7-9 Dec
 *    2026): both started again if they stopped; a commit a month, as GitHub stops a public repo's timers after 60 days
 *    without one; and asks whether the token may still start the build: a start on a branch that is not there, which
 *    GitHub answers 403 without the permission and 422 (no such branch) with it, starting nothing either way (both
 *    tried on GitHub, 5 Dec 2026).
 * The owner's Mac, while it is on, looks every 30 minutes and starts restart.yml when no look has been made for 30.
 *
 * Stopped: no run waiting or running, but for those made longer ago than LOST_MIN, which are lost. GitHub's outage of
 * 7 Dec 2026 left a look "queued" for good, which it would not cancel either; restart.yml took it as going, and nothing
 * looked at his releases for two days. The owner, 9 Dec: "do that so it doesn't happen again".
 * A look goes by GitHub's own records, nothing is kept between looks:
 *  - his newest cluster-render, its package uploaded, with no build of ours on main: our job started for it, unless a run
 *    of it began after his release; again 10 minutes after a run that ended without the build, a third time an hour after
 *    a second; then no more (GitHub emails the owner each failed run);
 *  - his newest waze-on-cluster released after our job's last run: the job started (it tries our size lift on it);
 *  - an issue opened in this repo (GitHub emails it) when the token is refused, may not start the build or runs out
 *    within 14 days, when the looks have not run for 6 hours though started again, or when they come less than 100 s
 *    apart (the wait timer not holding them): then the looks stop, and are started again as above;
 *  - this repo's runs over a day old deleted (a look every 3 minutes would leave about 480 a day).
 *
 *   node relay.js look       one look, then the next started (what look.yml runs)
 *   node relay.js guard      the looks started again if they stopped, then the next guard (what guard.yml runs)
 *   node relay.js restart    the looks and the guards started again if they stopped (what restart.yml runs)
 * Needs GITHUB_REPOSITORY, GITHUB_TOKEN, TARGET, RELAY_TOKEN; GITHUB_API_URL as Actions sets it. Plain Node 8 and up.
 */
const http = require('http');
const https = require('https');
const url = require('url');

const E = process.env;
const API = (E.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const SELF = E.GITHUB_REPOSITORY || '';
const UP = 'robertnisipeanu/idrive-apps';
const LOOK = 'look.yml', GUARD = 'guard.yml';
const MIN_GAP_S = { 'look.yml': 100, 'guard.yml': 600 };    // runs closer than this: the wait timer is not holding them
const LOST_MIN = { 'look.yml': 30, 'guard.yml': 90, build: 180 };  // made longer ago and not over: lost (4, 31, 6 to 150 min)
const HELP_H = 6;                           // no look run for this long, though started again: an issue
const NEXT_TRIES = 13;                      // the next look, GitHub not taking it: tries, over about 9 minutes
const RETRY_MIN = [10, 60];                 // after a run that ended without the build: the next, minutes after it ended
const WARN_DAYS = 14;                       // the token's end this close: an issue
const ALIVE_DAYS = 30;                      // no commit for this long: restart.yml makes one
const KEEP_H = 24;                          // this repo's runs kept
const CHECK_REF = 'relay-permission-check'; // a branch the private repo does not have: may the token start the build?
const now = () => Number(E.RELAY_NOW || Date.now());
const PAUSE_MS = Number(E.RELAY_PAUSE_MS || 5000);
const say = (s) => console.log(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ISSUE = {
    refused: 'The relay\'s token was refused',
    noStart: 'The relay\'s token may not start the build',
    ending: 'The relay\'s token runs out soon',
    fast: 'The looks came too fast and stopped',
    stopped: 'The looks do not run',
    target: 'The relay\'s TARGET secret is not right'
};
const RENEW = 'Make a new one: github.com > Settings > Developer settings > Personal access tokens > Fine-grained ' +
    'tokens > Generate new token; only the private repo it starts the build in; Repository permissions: Actions ' +
    'Read and write, Contents Read-only. Then on the Mac: `gh secret set RELAY_TOKEN -R ' + SELF + '` and paste it. ' +
    'The looks pick it up by themselves.';

function parseTarget(s) {
    const p = String(s || '').trim().split(/\s+/);
    if (p.length !== 3 || !/^[\w.-]+\/[\w.-]+$/.test(p[0]) || !/^[\w.-]+\.ya?ml$/.test(p[1]) || !/^[\w./-]+$/.test(p[2])) return null;
    return { repo: p[0], wf: p[1], dir: p[2].replace(/^\/+|\/+$/g, '') };
}

/** one call of GitHub's API: { status, headers, body } (body parsed when JSON) */
function api(method, path, token, body) {
    return new Promise((resolve, reject) => {
        const u = new url.URL(API + path);
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const headers = { 'User-Agent': 'release-relay', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
        if (token) headers.Authorization = 'Bearer ' + token;
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
        const req = (u.protocol === 'http:' ? http : https).request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
                resolve({ status: res.statusCode, headers: res.headers, body: json });
            });
        });
        req.setTimeout(20000, () => { req.abort(); reject(new Error(method + ' ' + path.split('?')[0] + ': no answer in 20 s')); });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}
function must(r, what) {
    if (r.status >= 200 && r.status < 300) return r.body;
    const e = new Error(what + ': GitHub said ' + r.status + (r.body && r.body.message ? ' (' + r.body.message + ')' : ''));
    e.status = r.status;
    throw e;
}

const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
/** his newest release of a component whose package is up: { v, at } */
function newest(releases, name) {
    let best = null;
    (releases || []).forEach((r) => {
        const m = /^([a-z-]+)@(\d+\.\d+\.\d+)$/.exec(r.tag_name || '');
        if (!m || m[1] !== name || r.draft) return;
        const pkg = name + '@' + m[2] + '.tgz';
        if (!(r.assets || []).some((a) => a.name === pkg && a.state === 'uploaded')) return;    // not out until it is up
        if (!best || cmp(m[2], best.v) > 0) best = { v: m[2], at: Date.parse(r.published_at || r.created_at) };
    });
    return best;
}
/** "2027-12-05 20:41:12 UTC" (or +0000) as GitHub writes a token's end */
function tokenEnd(h) {
    const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)/.exec(String(h || ''));
    return m ? Date.parse(m[1] + 'T' + m[2] + 'Z') : null;
}

function relay() {
    const G = E.GITHUB_TOKEN, R = E.RELAY_TOKEN;
    const T = parseTarget(E.TARGET);
    if (T) [T.repo, T.wf, T.dir].forEach((s) => say('::add-mask::' + s));
    let issues = null;
    const self = (method, path, body) => api(method, '/repos/' + SELF + path, G, body);
    /** a call to the private repo with its token, and what it showed of the token: o.found / o.refused (reading),
     *  o.start (starting the build: true, or the status that refused it), o.tokenEnd */
    const call = async (method, path, body) => {
        const r = await api(method, '/repos/' + T.repo + path, R, body);
        const end = tokenEnd(r.headers['github-authentication-token-expiration']);
        if (end !== null) o.tokenEnd = end;
        if (/\/dispatches$/.test(path)) {
            if (r.status === 401 || r.status === 403) o.start = r.status;
            else if ((r.status >= 200 && r.status < 300) || r.status === 422) o.start = true;      // 422: allowed, the branch not there
        } else if (r.status === 401 || r.status === 403 || (r.status === 404 && !o.found)) o.refused = r.status;      // a token that cannot see a private repo gets 404
        else if (r.status >= 200 && r.status < 300) o.found = true;
        return r;
    };
    const theirs = async (method, path, body, what) => must(await call(method, path, body), what);
    async function openIssues() {
        if (!issues) issues = must(await self('GET', '/issues?state=open&per_page=100'), 'this repo\'s issues').filter((i) => !i.pull_request);
        return issues;
    }
    async function raise(title, body) {
        if ((await openIssues()).some((i) => i.title === title)) return;
        must(await self('POST', '/issues', { title, body }), 'an issue');
        say('issue opened: ' + title);
    }
    async function clear(title) {
        const open = (await openIssues()).filter((i) => i.title === title);
        for (const i of open) { must(await self('PATCH', '/issues/' + i.number, { state: 'closed' }), 'closing an issue'); say('issue closed: ' + title); }
    }
    async function start(v, why) {
        await theirs('POST', '/actions/workflows/' + T.wf + '/dispatches', { ref: 'main', inputs: v ? { version: v } : {} }, 'starting the build');
        say('started the build' + (v ? ' for cluster-render ' + v : '') + ': ' + why);
    }
    /** may the token start the build? A start on a branch that is not there: 403 no, 422 yes; nothing starts */
    async function mayStart() {
        const r = await call('POST', '/actions/workflows/' + T.wf + '/dispatches', { ref: CHECK_REF });
        say(r.status === 422 ? 'the token may start the build' : 'the token, asked to start the build on a branch that is not there: GitHub said ' + r.status);
    }
    /** the token: refused, not allowed to start the build, or ending within WARN_DAYS: an issue; well again: closed.
     *  "may not start" is closed only by a start or the check (a look that only read says nothing of it) */
    async function token() {
        if (o.refused) await raise(ISSUE.refused, 'The private repo refused the relay\'s token (' + o.refused + ') at ' + new Date(now()).toISOString() + ', so nothing is being built. ' + RENEW);
        else if (o.found) await clear(ISSUE.refused);
        if (o.start === true) await clear(ISSUE.noStart);
        else if (o.start) await raise(ISSUE.noStart, 'The private repo let the relay\'s token read but not start the build (' + o.start + ') at ' + new Date(now()).toISOString() + ', so nothing is being built. The token\'s Actions permission must be "Read and write": github.com > Settings > Developer settings > Personal access tokens > Fine-grained tokens > the token > Edit. Or: ' + RENEW);
        if (o.tokenEnd) {
            const days = (o.tokenEnd - now()) / 86400000;
            if (days < WARN_DAYS) await raise(ISSUE.ending, 'The relay\'s token runs out on ' + new Date(o.tokenEnd).toISOString().slice(0, 10) + '. ' + RENEW);
            else await clear(ISSUE.ending);
        }
    }

    async function look() {
        const rel = must(await api('GET', '/repos/' + UP + '/releases?per_page=50', G), 'his releases');
        const cr = newest(rel, 'cluster-render'), woc = newest(rel, 'waze-on-cluster');
        const names = (await theirs('GET', '/contents/' + T.dir + '?ref=main', undefined, 'our builds')).map((f) => f.name);
        const runs = (await theirs('GET', '/actions/workflows/' + T.wf + '/runs?per_page=20', undefined, 'our build runs')).workflow_runs || [];
        const said = [];
        let started = false;
        const lost = (r) => r.status !== 'completed' && now() - Date.parse(r.created_at) >= LOST_MIN.build * 60000;
        if (cr) {
            if (names.indexOf('cluster-render-' + cr.v + '.json') >= 0) said.push('cluster-render ' + cr.v + ' built');
            else {
                const since = runs.filter((r) => Date.parse(r.created_at) >= cr.at);
                const last = since[0];
                if (since.some((r) => r.status !== 'completed' && !lost(r))) said.push('cluster-render ' + cr.v + ': our build under way');
                else if (!last) { await start(cr.v, 'his cluster-render ' + cr.v + ' is out with no build of ours'); started = true; }
                else if (since.length <= RETRY_MIN.length) {
                    const due = Date.parse(last.updated_at || last.created_at) + RETRY_MIN[since.length - 1] * 60000;
                    if (now() >= due) { await start(cr.v, 'cluster-render ' + cr.v + ' still without our build after ' + since.length + (since.length === 1 ? ' run' : ' runs') + ': again'); started = true; }
                    else said.push('cluster-render ' + cr.v + ': trying again at ' + new Date(due).toISOString().slice(11, 16));
                } else said.push('cluster-render ' + cr.v + ': ' + since.length + ' runs did not build it, no more from here');
            }
        }
        if (woc) {
            const lastRun = runs.filter((r) => !lost(r)).reduce((m, r) => Math.max(m, Date.parse(r.created_at)), 0);
            if (!started && lastRun < woc.at) await start('', 'his waze-on-cluster ' + woc.v + ' is out: our size lift tried on it');
            else said.push('waze-on-cluster ' + woc.v + ' tried');
        }
        if (said.length) say('look: ' + said.join('; '));
    }
    /** a run of look.yml or guard.yml started; GitHub not taking it: again after 5, 10, 20, 40, 60, 60 ... s */
    async function next(wf, tries) {
        for (let i = 1; ; i++) {
            const r = await self('POST', '/actions/workflows/' + wf + '/dispatches', { ref: 'main' }).catch((e) => ({ status: 0, body: { message: e.message } }));
            if (r.status >= 200 && r.status < 300) return;
            if (i >= (tries || NEXT_TRIES)) must(r, 'starting ' + wf);
            await sleep(PAUSE_MS * Math.min(12, Math.pow(2, i - 1)));
        }
    }
    /** seconds since a run of it last ended (one cancelled while it queued never ran); GitHub not saying: NaN, neither near nor far */
    async function sinceLast(wf, n) {
        try {
            const prev = (must(await self('GET', '/actions/workflows/' + wf + '/runs?status=completed&per_page=' + (n || 5)), 'the last run of ' + wf).workflow_runs || [])
                .filter((r) => r.conclusion === 'success' || r.conclusion === 'failure')[0];
            return prev ? (now() - Date.parse(prev.updated_at)) / 1000 : Infinity;
        } catch (e) { say(e.message); return NaN; }
    }
    /** look.yml or guard.yml started again if it stopped: null when it is going, else { runs, lost } as they were */
    async function keep(wf, tries) {
        const runs = must(await self('GET', '/actions/workflows/' + wf + '/runs?per_page=10'), 'the runs of ' + wf).workflow_runs || [];
        const old = (r) => now() - Date.parse(r.created_at) >= LOST_MIN[wf] * 60000;
        const open = runs.filter((r) => r.status !== 'completed'), lost = open.filter(old);
        if (open.length > lost.length) return null;
        // a lost one cancelled if GitHub lets it be (it would hold up the next of its group): one it never queued it does not
        for (const r of lost) {
            for (const how of ['cancel', 'force-cancel']) {
                const a = await self('POST', '/actions/runs/' + r.id + '/' + how).catch(() => ({ status: 0 }));
                if (a.status >= 200 && a.status < 300) break;
            }
        }
        await next(wf, tries);
        return { runs, lost, old };
    }
    /** the looks kept going. None run for HELP_H hours, though one was started since: an issue, till a look runs */
    async function keepLooks() {
        if (!R) return say('no RELAY_TOKEN yet: the looks wait for it');
        const was = await keep(LOOK, 5);
        if (!was) return say('the looks are going');
        say('the looks had stopped' + (was.lost.length ? ' (' + was.lost.length + ' made and never run)' : '') + ': started again');
        const ago = await sinceLast(LOOK, 50), at = now() - ago * 1000;
        if (ago > HELP_H * 3600 && was.runs.some((r) => was.old(r) && Date.parse(r.created_at) > at)) {
            await raise(ISSUE.stopped, 'The last look that ran ended ' + (isFinite(ago) ? 'at ' + new Date(at).toISOString() : 'long ago') + '. They have been started again since, and none has run, so robertn\'s new releases wait for the build job\'s own timer (every 6 hours). Most likely GitHub itself has trouble: https://www.githubstatus.com. They are started again every half hour, and this closes by itself once one runs.');
        }
    }
    async function tidy() {
        const before = new Date(now() - KEEP_H * 3600000).toISOString().replace(/\.\d+Z$/, 'Z');
        const old = (must(await self('GET', '/actions/runs?status=completed&per_page=30&created=' + encodeURIComponent('<' + before)), 'old runs').workflow_runs || []);
        for (const r of old) await self('DELETE', '/actions/runs/' + r.id);
    }
    async function alive() {
        const c = must(await self('GET', '/commits?per_page=1'), 'this repo\'s commits')[0];
        if (c && now() - Date.parse(c.commit.committer.date) < ALIVE_DAYS * 86400000) return;
        const had = await self('GET', '/contents/.alive');
        must(await self('PUT', '/contents/.alive', Object.assign({ message: 'alive', content: Buffer.from(new Date(now()).toISOString() + '\n').toString('base64') }, had.status === 200 ? { sha: had.body.sha } : {})), 'the monthly commit');
        say('a commit, so GitHub keeps this repo\'s timer');
    }

    const o = {};
    return {
        async look() {
            if (!SELF || !G) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed (run in GitHub Actions)');
            const gap = await sinceLast(LOOK);
            if (gap < MIN_GAP_S[LOOK]) {
                await raise(ISSUE.fast, 'A look started ' + Math.round(gap) + ' s after the last one ended, so the environment every-3-minutes did not hold it (its wait timer gone?). The looks stopped; the guard starts them again within half an hour, and they stop again while it lasts.');
                process.exitCode = 1;
                return;
            }
            let failed = null;
            try {
                if (!T) { await raise(ISSUE.target, 'TARGET should be "owner/repo job.yml folder" (the private repo, its build job, the folder of its builds).'); throw new Error('TARGET is not set right'); }
                await clear(ISSUE.target);
                if (R) await look();
                else say('look: no RELAY_TOKEN yet (the looks go on, and start building once it is set)');
            } catch (e) { failed = e; }
            try { await token(); await clear(ISSUE.fast); await clear(ISSUE.stopped); } catch (e) { failed = failed || e; }
            await next(LOOK);                               // the looks go on whatever this one met
            if (R) await keep(GUARD, 1).then((was) => { if (was) say('the guard was not going: started'); }).catch((e) => say('the guard: ' + e.message));
            await tidy().catch((e) => say('tidy: ' + e.message));
            if (failed) { say('look: ' + failed.message); process.exitCode = 1; }
        },
        async guard() {
            if (!SELF || !G) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed (run in GitHub Actions)');
            const gap = await sinceLast(GUARD);
            if (gap < MIN_GAP_S[GUARD]) {                   // no next one: the looks start it again
                say('a guard ' + Math.round(gap) + ' s after the last one: the environment every-30-minutes did not hold it');
                process.exitCode = 1;
                return;
            }
            let failed = null;
            await keepLooks().catch((e) => { failed = e; });
            await next(GUARD);                              // the guards go on whatever this one met
            if (failed) throw failed;
        },
        async restart() {
            if (!SELF || !G) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are needed (run in GitHub Actions)');
            let failed = null;
            await keepLooks().catch((e) => { failed = e; });
            if (R) await keep(GUARD, 2).then((was) => say(was ? 'the guard had stopped: started again' : 'the guard is going')).catch((e) => { failed = failed || e; });
            await alive();
            if (T && R) {
                await theirs('GET', '', undefined, 'the private repo').catch(() => null);
                if (o.found) await mayStart().catch((e) => say('the check: ' + e.message));
                say(o.tokenEnd ? 'the token runs out on ' + new Date(o.tokenEnd).toISOString().slice(0, 10) : 'the token: GitHub gave no end date');
                await token();
            }
            if (failed) throw failed;
        }
    };
}

if (require.main === module) {
    const mode = process.argv[2];
    const r = relay();
    if (['look', 'guard', 'restart'].indexOf(mode) < 0) { console.error('usage: relay.js look | guard | restart'); process.exit(2); }
    r[mode]().catch((e) => { console.error(mode + ': ' + e.message); process.exitCode = 1; });
}

module.exports = { newest, tokenEnd, parseTarget, cmp };

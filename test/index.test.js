// Copyright (c) Cratis. All rights reserved.
// Licensed under the MIT license. See LICENSE file in the project root for full license information.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { run, parseVerdict } = require('../index.js');

const baseEnv = () => ({
    'INPUT_DIRECT-URL': 'https://direct.example.com/some/path',
    INPUT_ENVIRONMENT: 'production',
    GITHUB_REPOSITORY: 'acme/app',
    GITHUB_WORKFLOW_REF: 'acme/app/.github/workflows/deploy.yml@refs/heads/main',
    GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_SHA: 'abc123',
    GITHUB_REF: 'refs/heads/main',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/?x=1',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-secret'
});

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** Scripted fetch: first call is the OIDC token request, the rest answer Direct in order. */
function harness(responses, env = baseEnv()) {
    const calls = [];
    const queue = [...responses];
    const lines = [];
    const sleeps = [];
    let clock = 0;
    const fetchImpl = async (url, options) => {
        calls.push({ url: String(url), options });
        if (calls.length === 1) return json(200, { value: 'oidc-jwt' });
        const next = queue.shift();
        if (next instanceof Error) throw next;
        if (next === undefined) throw new Error('unexpected extra call');
        return next;
    };
    const options = {
        env, fetchImpl, log: l => lines.push(l),
        sleep: async ms => { sleeps.push(ms); clock += ms; },
        now: () => clock
    };
    return { calls, lines, sleeps, options };
}

const pass = { verdict: 'pass', reason: 'ok', until: null, freezeId: null, heldDeployId: null };
const wait = { verdict: 'wait', reason: 'Release freeze', until: '2030-01-01T00:00:00Z', freezeId: 'f1', heldDeployId: 'h1' };

test('pass exits 0 and sends the contract request with the OIDC token', async () => {
    const h = harness([json(200, pass)]);
    assert.equal(await run(h.options), 0);
    assert.equal(h.calls[0].url, 'https://token.actions.example/?x=1&audience=https%3A%2F%2Fdirect.example.com');
    assert.equal(h.calls[1].url, 'https://direct.example.com/api/gates/deploy-verdict');
    assert.equal(h.calls[1].options.headers.Authorization, 'Bearer oidc-jwt');
    assert.deepEqual(JSON.parse(h.calls[1].options.body), {
        environment: 'production', repository: 'acme/app', workflow: '.github/workflows/deploy.yml',
        run: 42, runAttempt: 2, commit: 'abc123', ref: 'refs/heads/main'
    });
    assert.ok(h.lines.includes('::add-mask::oidc-jwt'));
    assert.ok(!h.lines.some(l => l.includes('request-secret')));
});

test('custom audience is used', async () => {
    const env = { ...baseEnv(), INPUT_AUDIENCE: 'custom-aud' };
    const h = harness([json(200, pass)], env);
    await run(h.options);
    assert.match(h.calls[0].url, /audience=custom-aud/);
});

test('wait fails fast without sleeping, logs reason and writes summary and outputs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
    const env = { ...baseEnv(), GITHUB_STEP_SUMMARY: path.join(dir, 's.md'), GITHUB_OUTPUT: path.join(dir, 'o.txt') };
    const h = harness([json(200, wait)], env);
    assert.equal(await run(h.options), 1);
    assert.deepEqual(h.sleeps, []);
    assert.ok(h.lines.some(l => l.includes('Release freeze') && l.includes('2030-01-01')));
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Release freeze/);
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'verdict=wait\nheld-deploy-id=h1\n');
});

test('wait-minutes polls until pass', async () => {
    const env = { ...baseEnv(), 'INPUT_WAIT-MINUTES': '5' };
    const h = harness([json(200, wait), json(200, pass)], env);
    assert.equal(await run(h.options), 0);
    assert.equal(h.sleeps.length, 1);
});

test('wait-minutes gives up with failure when still held', async () => {
    const env = { ...baseEnv(), 'INPUT_WAIT-MINUTES': '1' };
    const h = harness([json(200, wait), json(200, wait), json(200, wait)], env);
    assert.equal(await run(h.options), 1);
});

test('unreachable Direct retries with bounded backoff then fails', async () => {
    const env = { ...baseEnv(), 'INPUT_MAX-WAIT-SECONDS': '60' };
    const failures = Array.from({ length: 20 }, () => new TypeError('fetch failed'));
    const h = harness(failures, env);
    assert.equal(await run(h.options), 1);
    assert.equal(h.sleeps.reduce((a, b) => a + b, 0), 60000);
    assert.ok(Math.max(...h.sleeps) <= 60000);
    assert.ok(h.lines.some(l => l.startsWith('::error::') && l.includes("Couldn't reach Direct")));
});

test('5xx then pass succeeds', async () => {
    const h = harness([json(503, {}), json(200, pass)]);
    assert.equal(await run(h.options), 0);
    assert.equal(h.sleeps.length, 1);
});

test('non-200 client errors fail immediately without retry', async () => {
    for (const status of [400, 401, 403, 404, 409, 302]) {
        const h = harness([json(status, pass)]);
        assert.equal(await run(h.options), 1, `status ${status}`);
        assert.deepEqual(h.sleeps, []);
    }
});

test('invalid or unknown responses are never a pass', async () => {
    const bad = [
        null, [], 'pass', {}, { verdict: 'PASS', reason: 'x' }, { verdict: 'skip', reason: 'x' },
        { verdict: 'pass' }, { verdict: 'pass', reason: 1 }, { verdict: 'wait', reason: 'x', until: 'nope' },
        { verdict: 'pass', reason: 'x', heldDeployId: 5 }
    ];
    for (const body of bad) {
        const h = harness([json(200, body)]);
        assert.equal(await run(h.options), 1, JSON.stringify(body));
    }
    const unreadable = { ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } };
    assert.equal(await run(harness([unreadable]).options), 1);
});

test('missing OIDC permission fails with a clear message', async () => {
    const env = baseEnv();
    delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const h = harness([], env);
    assert.equal(await run(h.options), 1);
    assert.ok(h.lines.some(l => l.includes('id-token: write')));
    assert.equal(h.calls.length, 0);
});

test('configuration errors fail', async () => {
    for (const patch of [
        { 'INPUT_DIRECT-URL': '' }, { 'INPUT_DIRECT-URL': 'http://direct.example.com' }, { 'INPUT_DIRECT-URL': 'nonsense' },
        { INPUT_ENVIRONMENT: ' ' }, { 'INPUT_MAX-WAIT-SECONDS': 'abc' }, { GITHUB_RUN_ID: 'x' }
    ]) {
        const h = harness([json(200, pass)], { ...baseEnv(), ...patch });
        assert.equal(await run(h.options), 1, JSON.stringify(patch));
        assert.equal(h.calls.length, 0);
    }
});

test('loopback http is allowed for local testing', async () => {
    const h = harness([json(200, pass)], { ...baseEnv(), 'INPUT_DIRECT-URL': 'http://localhost:5000' });
    assert.equal(await run(h.options), 0);
});

test('reason cannot inject workflow commands or extra lines', async () => {
    const h = harness([json(200, { ...wait, reason: '::set-output name=x::y\n::error::boom' })]);
    await run(h.options);
    const forged = h.lines.filter(l => l.startsWith('::') && !l.startsWith('::error::Deploy held') && !l.startsWith('::add-mask::'));
    assert.deepEqual(forged, []);
    assert.ok(h.lines.every(l => !l.includes('\n')));
});

test('parseVerdict accepts a minimal pass', () => {
    assert.equal(parseVerdict({ verdict: 'pass', reason: '' }).verdict, 'pass');
});

/** Runs the action as its own process against a local server that serves both the OIDC endpoint and Direct. */
async function runProcess(respond, script = [path.join(__dirname, '..', 'index.js')]) {
    const server = http.createServer(respond);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        const env = { ...baseEnv(), 'INPUT_DIRECT-URL': origin, 'INPUT_MAX-WAIT-SECONDS': '0', ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc` };
        const child = spawn(process.execPath, script, { env, stdio: 'ignore', timeout: 5000 });
        return await new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', (code, signal) => resolve(signal ?? code));
        });
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

const sendToken = response => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ value: 'oidc-jwt' }));

/** Sends the headers and the start of a body that never ends. */
const stall = (response, status) => { response.writeHead(status); response.write('x'); };

test('the process exits 0 on an explicit pass', async () => {
    assert.equal(await runProcess((request, response) =>
        request.url.startsWith('/oidc') ? sendToken(response) : response.writeHead(200).end(JSON.stringify(pass))), 0);
});

for (const status of [403, 503]) {
    test(`the process fails at once when Direct answers ${status} and never ends the body`, async () => {
        assert.equal(await runProcess((request, response) =>
            request.url.startsWith('/oidc') ? sendToken(response) : stall(response, status)), 1);
    });
}

test('the process fails at once when the token is refused and the body never ends', async () => {
    assert.equal(await runProcess((request, response) => stall(response, 403)), 1);
});

test('the process fails when it ends before the check settles', async () => {
    const file = path.join(__dirname, '..', 'index.js');
    const neverSettles = `globalThis.fetch = () => new Promise(() => {}); process.argv[1] = ${JSON.stringify(file)}; require('node:module').runMain();`;
    assert.equal(await runProcess((request, response) => response.end(), ['-e', neverSettles]), 1);
});

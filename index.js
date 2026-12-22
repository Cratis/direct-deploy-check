// Copyright (c) Cratis. All rights reserved.
// Licensed under the MIT license. See LICENSE file in the project root for full license information.

'use strict';

const fs = require('node:fs');

const ENDPOINT_PATH = '/api/gates/deploy-verdict';
const REQUEST_TIMEOUT_MS = 30000;
const INITIAL_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 60000;
const POLL_INTERVAL_MS = 30000;

class Failure extends Error {}

function input(env, name, fallback = '') {
    const value = env[`INPUT_${name.toUpperCase().replace(/ /g, '_')}`];
    return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function integer(value, name) {
    if (!/^\d+$/.test(value)) {
        throw new Failure(`Input '${name}' must be a non-negative whole number, got '${value}'.`);
    }
    return Number(value);
}

/** Keep a value from Direct from forging workflow commands or extra log lines. */
function clean(text) {
    return String(text).replace(/[\r\n]+/g, ' ').replace(/^(\s*)::/, '$1: :').slice(0, 1000);
}

function readConfiguration(env) {
    const rawUrl = input(env, 'direct-url');
    if (!rawUrl) throw new Failure("Input 'direct-url' is required.");
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Failure("Input 'direct-url' is not a valid URL.");
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Failure("Input 'direct-url' must use https.");
    }
    const environment = input(env, 'environment');
    if (!environment) {
        throw new Failure("Input 'environment' is required: pass the name used in the job's `environment:`.");
    }
    for (const key of ['GITHUB_REPOSITORY', 'GITHUB_WORKFLOW_REF', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_SHA', 'GITHUB_REF']) {
        if (!env[key]) throw new Failure(`Missing ${key}: run this inside a GitHub Actions job.`);
    }
    const run = integer(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID');
    const runAttempt = integer(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT');
    return {
        endpoint: `${url.origin}${ENDPOINT_PATH}`,
        audience: input(env, 'audience', url.origin),
        maxWaitMs: integer(input(env, 'max-wait-seconds', '1800'), 'max-wait-seconds') * 1000,
        waitMs: integer(input(env, 'wait-minutes', '0'), 'wait-minutes') * 60000,
        body: {
            environment,
            repository: env.GITHUB_REPOSITORY,
            // "owner/repo/.github/workflows/x.yml@ref" -> ".github/workflows/x.yml"
            workflow: env.GITHUB_WORKFLOW_REF.replace(`${env.GITHUB_REPOSITORY}/`, '').replace(/@.*$/, ''),
            run,
            runAttempt,
            commit: env.GITHUB_SHA,
            ref: env.GITHUB_REF
        }
    };
}

/** Strictly validates the 200 response. Anything unexpected is a failure, never a pass. */
function parseVerdict(payload) {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Failure('Direct returned an unexpected response (not an object).');
    }
    if (payload.verdict !== 'pass' && payload.verdict !== 'wait') {
        throw new Failure('Direct returned an unknown verdict.');
    }
    const nullableString = (value, name) => {
        if (value === null || value === undefined) return null;
        if (typeof value !== 'string') throw new Failure(`Direct returned an invalid '${name}'.`);
        return value;
    };
    if (typeof payload.reason !== 'string') throw new Failure("Direct returned an invalid 'reason'.");
    const until = nullableString(payload.until, 'until');
    if (until !== null && Number.isNaN(Date.parse(until))) throw new Failure("Direct returned an invalid 'until'.");
    return {
        verdict: payload.verdict,
        reason: payload.reason,
        until,
        freezeId: nullableString(payload.freezeId, 'freezeId'),
        heldDeployId: nullableString(payload.heldDeployId, 'heldDeployId')
    };
}

/** Drops a body nobody reads. Left open, its connection keeps the process alive after the outcome is decided. */
function discard(response) {
    response.body?.cancel().catch(() => {});
}

async function requestOidcToken(env, audience, fetchImpl) {
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!url || !bearer) {
        throw new Failure("No OIDC token available. Add 'permissions: id-token: write' to the job.");
    }
    const target = new URL(url);
    target.searchParams.set('audience', audience);
    const response = await fetchImpl(target, {
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
        discard(response);
        throw new Failure(`Could not get a GitHub OIDC token (HTTP ${response.status}).`);
    }
    const { value } = await response.json();
    if (typeof value !== 'string' || value === '') throw new Failure('GitHub returned no OIDC token.');
    return value;
}

/** One verdict request. Returns {verdict} or {retry: reason} when Direct is unreachable. */
async function askDirect(configuration, token, fetchImpl) {
    let response;
    try {
        response = await fetchImpl(configuration.endpoint, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify(configuration.body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        return { retry: `request failed (${error && error.name ? error.name : 'error'})` };
    }
    if (response.status !== 200) discard(response);
    if (response.status >= 500 || response.status === 429) return { retry: `HTTP ${response.status}` };
    if (response.status !== 200) {
        const hint = response.status === 400 ? ' The job must declare `environment:`, and the `environment` input must name that same environment.' : '';
        throw new Failure(`Direct refused the deploy check (HTTP ${response.status}).${hint} Not deploying.`);
    }
    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new Failure('Direct returned an unreadable response. Not deploying.');
    }
    return { verdict: parseVerdict(payload) };
}

function writeSummary(env, markdown) {
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function writeOutputs(env, verdict) {
    if (!env.GITHUB_OUTPUT) return;
    fs.appendFileSync(env.GITHUB_OUTPUT, `verdict=${verdict.verdict}\nheld-deploy-id=${verdict.heldDeployId ?? ''}\n`);
}

/**
 * Runs the check. Resolves to an exit code: 0 only for an explicit pass.
 * Dependencies are injectable so the behavior can be specified without network or time.
 */
async function run({
    env = process.env,
    fetchImpl = fetch,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now(),
    log = line => console.log(line)
} = {}) {
    try {
        const configuration = readConfiguration(env);
        const token = await requestOidcToken(env, configuration.audience, fetchImpl);
        log(`::add-mask::${token}`);

        const started = now();
        let backoff = INITIAL_BACKOFF_MS;
        let attempt = 0;
        for (;;) {
            attempt++;
            const result = await askDirect(configuration, token, fetchImpl);
            if (result.retry) {
                const remaining = configuration.maxWaitMs - (now() - started);
                if (remaining <= 0) {
                    throw new Failure(`Couldn't reach Direct (${result.retry}) after ${attempt} attempts. Not deploying.`);
                }
                const delay = Math.min(backoff, remaining);
                log(`Direct unreachable (${result.retry}); retrying in ${Math.round(delay / 1000)}s.`);
                await sleep(delay);
                backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
                continue;
            }

            const verdict = result.verdict;
            writeOutputs(env, verdict);
            if (verdict.verdict === 'pass') {
                log('Direct says pass: deploy may proceed.');
                return 0;
            }

            const until = verdict.until ? ` until ${clean(verdict.until)}` : '';
            log(`Deploy held${until}: ${clean(verdict.reason)}`);
            if (verdict.heldDeployId) log(`Held deploy: ${clean(verdict.heldDeployId)}`);
            if (configuration.waitMs > 0 && now() - started + POLL_INTERVAL_MS <= configuration.waitMs) {
                await sleep(POLL_INTERVAL_MS);
                continue;
            }
            writeSummary(env, [
                '### Deploy held by Cratis Direct',
                `- **Environment:** ${clean(configuration.body.environment)}`,
                `- **Reason:** ${clean(verdict.reason)}`,
                `- **Until:** ${verdict.until ? clean(verdict.until) : 'not set'}`,
                `- **Held deploy:** ${verdict.heldDeployId ? clean(verdict.heldDeployId) : 'none'}`
            ].join('\n'));
            log(`::error::Deploy held by Cratis Direct${until}: ${clean(verdict.reason)}`);
            return 1;
        }
    } catch (error) {
        if (!(error instanceof Failure)) throw error;
        log(`::error::${clean(error.message)}`);
        return 1;
    }
}

module.exports = { run, readConfiguration, parseVerdict, clean };

if (require.main === module) {
    // Failure until proven otherwise: a process that ends before the check settles must not look like a pass.
    process.exitCode = 1;
    run().then(code => { process.exitCode = code; }, error => {
        console.log(`::error::Unexpected failure: ${clean(error && error.message)}`);
        process.exitCode = 1;
    });
}

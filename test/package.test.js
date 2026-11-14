// Copyright (c) Cratis. All rights reserved.
// Licensed under the MIT license. See LICENSE file in the project root for full license information.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('action.yml runs the committed index.js on node20 with no build step', () => {
    const action = read('action.yml');
    assert.match(action, /using: node20/);
    assert.match(action, /main: index\.js/);
    assert.ok(fs.existsSync(path.join(root, 'index.js')));
});

test('action.yml declares every input and output the code reads', () => {
    const action = read('action.yml');
    const code = read('index.js');
    const inputs = [...code.matchAll(/input\(env, '([a-z-]+)'/g)].map(m => m[1]);
    assert.ok(inputs.length >= 5);
    for (const name of new Set(inputs)) assert.match(action, new RegExp(`^  ${name}:`, 'm'), `input ${name}`);
    for (const name of ['verdict', 'held-deploy-id']) assert.match(action, new RegExp(`^  ${name}:`, 'm'), `output ${name}`);
});

test('index.js is dependency free', () => {
    const code = read('index.js');
    const requires = [...code.matchAll(/require\('([^']+)'\)/g)].map(m => m[1]);
    for (const r of requires) assert.ok(r.startsWith('node:'), `non-builtin require ${r}`);
    assert.ok(!/ubuntu-|windows-|macos-/.test(code));
});

test('every file carries the license header', () => {
    for (const file of ['index.js', 'test/index.test.js', 'test/package.test.js']) {
        assert.match(read(file), /^\/\/ Copyright \(c\) Cratis\. All rights reserved\./, file);
    }
});

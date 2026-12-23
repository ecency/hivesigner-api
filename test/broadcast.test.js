import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as hive from '@ecency/sdk/hive';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The route reads the broadcaster key file at import. A throwaway key is
// enough: no request in this file reaches the chain.
const keyDir = mkdtempSync(join(tmpdir(), 'hsapi-key-'));
process.env.BROADCASTER_POSTING_WIF_FILE = join(keyDir, 'broadcaster_posting_wif');
writeFileSync(process.env.BROADCASTER_POSTING_WIF_FILE, `${hive.PrivateKey.fromSeed('hivesigner-api-test')}\n`);
process.env.BROADCASTER_USERNAME = 'broadcaster';

// alice gave myapp posting authority, and myapp gave it to the broadcaster.
const ACCOUNTS = {
  myapp: { name: 'myapp', posting: { account_auths: [['broadcaster', 1]] } },
  alice: { name: 'alice', posting: { account_auths: [['myapp', 1]] } },
};
mock.module('../helpers/client.js', {
  namedExports: { getAccount: async (name) => (ACCOUNTS[name] ? [ACCOUNTS[name]] : []) },
});
mock.module('../helpers/usage.js', {
  namedExports: { usageRecorder: (req, res, next) => next() },
});
mock.module('../helpers/apps.js', {
  namedExports: { getAppsIndex: () => null },
});

// Stands in for the signed transaction: what would be sent is kept here.
const sent = [];
class FakeTransaction {
  operations = [];

  async addOperation(name, body) { this.operations.push([name, body]); }

  sign() { this.signed = true; }

  async broadcast() {
    assert.ok(this.signed);
    sent.push(...this.operations);
    return { tx_id: 'abc' };
  }
}
mock.module('@ecency/sdk/hive', { namedExports: { ...hive, Transaction: FakeTransaction } });

const { default: router } = await import('../routes/api.js');

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  // Stands in for the token strategy: an app token for alice issued to myapp.
  app.use((req, res, next) => {
    Object.assign(req, { role: 'app', user: 'alice', proxy: 'myapp', scope: [] });
    next();
  });
  app.use('/api', router);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

async function broadcast(body) {
  const res = await fetch(`${base}/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, json: await res.json() };
}

const malformed = {
  'an operation with no body': { operations: [['vote']] },
  'a null operation': { operations: [null] },
  'an operation that is not an array': { operations: [{ vote: {} }] },
  'an operation whose name is not a string': { operations: [[1, {}]] },
  'an operation whose body is an array': { operations: [['vote', []]] },
  'operations that are not an array': { operations: 'vote' },
  'no operations at all': {},
  'an empty operations list': { operations: [] },
};

for (const [name, body] of Object.entries(malformed)) {
  test(`${name} is refused with 400`, async () => {
    const r = await broadcast(body);
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'invalid_request');
  });
}

test('the server still answers after malformed requests', async () => {
  // A well-formed vote by someone else: refused by the author check, before
  // anything is signed.
  const r = await broadcast({
    operations: [['vote', { voter: 'bob', author: 'x', permlink: 'y', weight: 10000 }]],
  });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'unauthorized_client');
});

const customJson = (accounts) => ['custom_json', { id: 'app', json: '{}', ...accounts }];

const forAlice = {
  'only the account that posts': { required_posting_auths: ['alice'] },
  'an empty required_auths too': { required_auths: [], required_posting_auths: ['alice'] },
};

for (const [name, accounts] of Object.entries(forAlice)) {
  test(`a custom_json with ${name} is sent`, async () => {
    sent.length = 0;
    const r = await broadcast({ operations: [customJson(accounts)] });
    assert.deepEqual(r, { status: 200, json: { result: { id: 'abc' } } });
    assert.deepEqual(sent, [customJson({ required_auths: [], required_posting_auths: ['alice'] })]);
  });
}

const notForAlice = {
  'another account': { required_posting_auths: ['bob'] },
  'two accounts': { required_posting_auths: ['alice', 'bob'] },
  'the same account twice': { required_posting_auths: ['alice', 'alice'] },
  'an account in required_auths': { required_auths: ['alice'], required_posting_auths: ['alice'] },
  'accounts that are not a list': { required_posting_auths: { 0: 'alice' } },
  'no account': {},
};

for (const [name, accounts] of Object.entries(notForAlice)) {
  test(`a custom_json with ${name} is refused`, async () => {
    sent.length = 0;
    const r = await broadcast({ operations: [customJson(accounts)] });
    assert.equal(r.status, 401);
    assert.equal(r.json.error, 'unauthorized_client');
    assert.deepEqual(sent, []);
  });
}

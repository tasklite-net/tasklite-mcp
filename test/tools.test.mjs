/**
 * Offline tests: the built server (dist/) against a fake API that records
 * every request. Nothing here reaches the network.
 *
 *   npm test
 */
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  registerTools,
  RLS_SCHEMA,
  BUILD_RLS_SCHEMA,
  planBuildRls,
  mergeSettings,
} from '../dist/tools.js';

const ORG = 'org-1';

/** A connected client over a server whose API calls land in `calls`. */
async function harness(respond = () => ({})) {
  const calls = [];
  let n = 0;
  const api = {
    apiUrl: 'https://api.test',
    appUrl: (p) => `https://app.test${p}`,
    defaultOrganizationId: async () => ORG,
    writableOrganizations: async () => [{ id: ORG, name: 'Test' }],
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      const answer = await respond(method, path, body, ++n);
      return answer === undefined ? {} : answer;
    },
  };
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, () => api);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { isError: Boolean(res.isError), text, json };
  };
  return { client, calls, call };
}

const RELATION_ALL = {
  enabled: true,
  mode: 'relation',
  relationColumn: 'col-trainee',
  viaColumn: 'col-coach',
  identityPhoneColumn: 'col-coach-phone',
  identityEmailColumn: 'col-coach-email',
  allowInvites: true,
};

const EXPOSED = [{ columnId: 'c1', alias: 'name' }];

// ── The schema itself ────────────────────────────────────────────────────────

test('RLS_SCHEMA: relation mode round-trips with every field', () => {
  assert.deepEqual(RLS_SCHEMA.parse(RELATION_ALL), RELATION_ALL);
});

test('RLS_SCHEMA: owner, shared and phone still round-trip', () => {
  for (const value of [
    { enabled: true },
    { enabled: false },
    { enabled: true, mode: 'owner' },
    { enabled: true, mode: 'shared' },
    { enabled: true, mode: 'phone', phoneColumn: 'col-phone' },
    { enabled: true, mode: 'phone', phoneColumn: 'col-phone', emailColumn: 'col-email' },
  ]) {
    assert.deepEqual(RLS_SCHEMA.parse(value), value);
  }
});

test('RLS_SCHEMA: an unknown key is refused by name, never stripped', () => {
  const res = RLS_SCHEMA.safeParse({ ...RELATION_ALL, futureColumn: 'x' });
  assert.equal(res.success, false);
  assert.match(JSON.stringify(res.error.issues), /futureColumn/);
  // The two keys the backend itself refuses as unenforced.
  assert.equal(RLS_SCHEMA.safeParse({ enabled: true, filterColumn: 'x' }).success, false);
  assert.equal(RLS_SCHEMA.safeParse({ enabled: true, filterByUserId: true }).success, false);
});

test('RLS_SCHEMA: an unknown mode is refused', () => {
  assert.equal(RLS_SCHEMA.safeParse({ enabled: true, mode: 'team' }).success, false);
});

test('BUILD_RLS_SCHEMA: every field round-trips and unknown keys are refused', () => {
  const { enabled: _enabled, ...byName } = RELATION_ALL;
  assert.deepEqual(BUILD_RLS_SCHEMA.parse(byName), byName);
  assert.equal(BUILD_RLS_SCHEMA.safeParse({ mode: 'relation', relationColum: 'Coach' }).success, false);
});

// ── What reaches the API ─────────────────────────────────────────────────────

test('create_app_endpoint sends relation row-level security unchanged', async () => {
  const { calls, call } = await harness();
  const res = await call('create_app_endpoint', {
    appId: 'app-1',
    boardId: 'board-1',
    slug: 'weighins',
    name: 'Weigh-ins',
    exposedColumns: EXPOSED,
    rowLevelSecurity: RELATION_ALL,
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/endpoints`);
  assert.deepEqual(calls[0].body.rowLevelSecurity, RELATION_ALL);
});

test('create_app_endpoint refuses an unknown row-level security key before any request', async () => {
  const { calls, call } = await harness();
  const res = await call('create_app_endpoint', {
    appId: 'app-1',
    boardId: 'board-1',
    slug: 'weighins',
    name: 'Weigh-ins',
    exposedColumns: EXPOSED,
    rowLevelSecurity: { ...RELATION_ALL, somethingNew: true },
  });
  assert.equal(res.isError, true);
  assert.match(res.text, /somethingNew/);
  assert.equal(calls.length, 0);
});

test('update_app_endpoint sends relation row-level security unchanged, and null', async () => {
  const { calls, call } = await harness();
  let res = await call('update_app_endpoint', {
    appId: 'app-1',
    endpointId: 'ep-1',
    rowLevelSecurity: RELATION_ALL,
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/endpoints/ep-1`);
  assert.deepEqual(calls[0].body, { rowLevelSecurity: RELATION_ALL });

  res = await call('update_app_endpoint', {
    appId: 'app-1',
    endpointId: 'ep-1',
    rowLevelSecurity: null,
  });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls[1].body, { rowLevelSecurity: null });

  res = await call('update_app_endpoint', {
    appId: 'app-1',
    endpointId: 'ep-1',
    rowLevelSecurity: { enabled: true, mode: 'relation', relationColumn: 'c', nope: 1 },
  });
  assert.equal(res.isError, true);
  assert.match(res.text, /nope/);
  assert.equal(calls.length, 2);
});

test('delete_app_endpoint calls DELETE on the endpoint', async () => {
  const { calls, call } = await harness();
  const res = await call('delete_app_endpoint', { appId: 'app-1', endpointId: 'ep-1' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls, [
    { method: 'DELETE', path: `/organizations/${ORG}/apps/app-1/endpoints/ep-1`, body: undefined },
  ]);
  assert.deepEqual(res.json, { deleted: true, endpointId: 'ep-1' });
});

// ── build_backend ────────────────────────────────────────────────────────────

const COACHING = {
  project: { name: 'Coaching' },
  boards: [
    {
      name: 'Coaches',
      columns: [
        { name: 'Phone', type: 'phone' },
        { name: 'Email', type: 'email' },
      ],
      rowLevelSecurity: { mode: 'phone', phoneColumn: 'Phone', emailColumn: 'Email' },
    },
    {
      name: 'Trainees',
      columns: [
        { name: 'Coach', type: 'relation', relatedBoard: 'Coaches', relationType: 'many_to_one' },
        { name: 'Goal', type: 'text' },
      ],
      rowLevelSecurity: {
        mode: 'relation',
        relationColumn: 'Coach',
        identityPhoneColumn: 'Phone',
        identityEmailColumn: 'Email',
        allowInvites: true,
      },
    },
    {
      name: 'Weighins',
      columns: [
        { name: 'Trainee', type: 'relation', relatedBoard: 'Trainees', relationType: 'many_to_one' },
        { name: 'Weight', type: 'number' },
      ],
      rowLevelSecurity: {
        mode: 'relation',
        relationColumn: 'Trainee',
        viaColumn: 'Coach',
        identityPhoneColumn: 'Phone',
      },
    },
    { name: 'Tips', columns: [{ name: 'Body', type: 'rich_text' }] },
  ],
  api: { rowLevelSecurity: true },
};

/** Answers build_backend's requests with ids derived from the names sent. */
function buildResponder() {
  const boardIds = new Map();
  return (method, path, body) => {
    if (method === 'GET') return {};
    if (path.endsWith('/projects')) return { id: 'proj-1' };
    if (path.endsWith('/boards')) {
      const id = `board-${body.name}`;
      boardIds.set(id, body.name);
      return { id };
    }
    if (path.endsWith('/columns')) {
      const boardId = path.split('/boards/')[1].split('/')[0];
      return { id: `col-${boardIds.get(boardId)}-${body.name}` };
    }
    if (path.endsWith('/apps')) return { id: 'app-1', slug: 'app-abc' };
    if (path.endsWith('/api-keys')) return { rawKey: 'tk_test' };
    return {};
  };
}

test('build_backend resolves per-board row-level security from column names to ids', async () => {
  const { calls, call } = await harness(buildResponder());
  const res = await call('build_backend', COACHING);
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.built, true, res.text);

  const sent = Object.fromEntries(
    calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/endpoints'))
      .map((c) => [c.body.name, c.body.rowLevelSecurity]),
  );
  assert.deepEqual(sent.Coaches, {
    enabled: true,
    mode: 'phone',
    phoneColumn: 'col-Coaches-Phone',
    emailColumn: 'col-Coaches-Email',
  });
  assert.deepEqual(sent.Trainees, {
    enabled: true,
    mode: 'relation',
    relationColumn: 'col-Trainees-Coach',
    identityPhoneColumn: 'col-Coaches-Phone',
    identityEmailColumn: 'col-Coaches-Email',
    allowInvites: true,
  });
  assert.deepEqual(sent.Weighins, {
    enabled: true,
    mode: 'relation',
    relationColumn: 'col-Weighins-Trainee',
    viaColumn: 'col-Trainees-Coach',
    identityPhoneColumn: 'col-Coaches-Phone',
  });
  // A board with no rowLevelSecurity of its own keeps the api-wide default.
  assert.deepEqual(sent.Tips, { enabled: true });
});

test('build_backend without per-board security behaves as before', async () => {
  const plain = {
    project: { name: 'Shop' },
    boards: [{ name: 'Orders', columns: [{ name: 'Note', type: 'text' }] }],
  };
  let h = await harness(buildResponder());
  await h.call('build_backend', { ...plain, api: { rowLevelSecurity: true } });
  let ep = h.calls.find((c) => c.path.endsWith('/endpoints'));
  assert.deepEqual(ep.body.rowLevelSecurity, { enabled: true });

  h = await harness(buildResponder());
  await h.call('build_backend', { ...plain, api: {} });
  ep = h.calls.find((c) => c.path.endsWith('/endpoints'));
  assert.equal('rowLevelSecurity' in ep.body, false);
});

test('build_backend refuses a bad row-level security spec before creating anything', async () => {
  const { calls, call } = await harness(buildResponder());
  const bad = structuredClone(COACHING);
  bad.boards[1].rowLevelSecurity.relationColumn = 'Goal';
  bad.boards[2].rowLevelSecurity.identityPhoneColumn = 'Mobile';
  const res = await call('build_backend', bad);
  assert.equal(res.json.built, false);
  assert.match(res.json.problems.join('\n'), /"Goal" is not a relation column of Trainees/);
  assert.match(res.json.problems.join('\n'), /"Mobile" is not a column of Coaches/);
  assert.equal(calls.length, 0);

  const unknownKey = structuredClone(COACHING);
  unknownKey.boards[1].rowLevelSecurity.identityColumn = 'Phone';
  const refused = await call('build_backend', unknownKey);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /identityColumn/);
  assert.equal(calls.length, 0);
});

test('planBuildRls mirrors the server rules about which field goes with which mode', () => {
  const boards = COACHING.boards;
  const p = (board, rls) => planBuildRls(board, rls, boards).problems.join('\n');
  assert.match(p(boards[0], { mode: 'phone' }), /needs phoneColumn/);
  assert.match(p(boards[1], { mode: 'relation' }), /needs relationColumn/);
  assert.match(p(boards[1], { mode: 'owner', allowInvites: true }), /only apply to mode "relation"/);
  assert.match(p(boards[1], { mode: 'relation', relationColumn: 'Coach', phoneColumn: 'Phone' }), /only apply to mode "phone"/);
  assert.match(p(boards[2], { mode: 'relation', relationColumn: 'Trainee', viaColumn: 'Goal' }), /not a relation column of Trainees/);
  assert.equal(p(boards[3], { mode: 'shared' }), '');
});

test('planBuildRls resolves phoneColumns by name, phone mode only, max 5 in all', () => {
  const board = {
    name: 'Stores',
    columns: ['Phone', 'Manager 2', 'M3', 'M4', 'M5', 'M6'].map((name) => ({ name, type: 'phone' })),
  };
  const plan = (rls) => planBuildRls(board, rls, [board]);
  const ok = plan({ mode: 'phone', phoneColumn: 'Phone', phoneColumns: ['manager 2'] });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.refs.phoneColumns, [{ board: 'Stores', column: 'Manager 2' }]);
  assert.match(plan({ mode: 'phone', phoneColumn: 'Phone', phoneColumns: ['Nope'] }).problems.join(), /"Nope" is not a column/);
  assert.match(plan({ mode: 'phone', phoneColumn: 'Phone', phoneColumns: ['Manager 2', 'M3', 'M4', 'M5', 'M6'] }).problems.join(), /at most 5/);
  assert.match(plan({ mode: 'shared', phoneColumns: ['Manager 2'] }).problems.join(), /only apply to mode "phone"/);
});

test('RLS_SCHEMA and BUILD_RLS_SCHEMA accept modes "server" and "lookup"', () => {
  for (const value of [
    { enabled: true, mode: 'server' },
    { enabled: true, mode: 'lookup', lookupColumn: 'col-code' },
  ]) {
    assert.deepEqual(RLS_SCHEMA.parse(value), value);
    assert.deepEqual(BUILD_RLS_SCHEMA.parse(value), value);
  }
});

test('create and update_app_endpoint send modes "server" and "lookup" unchanged', async () => {
  const { calls, call } = await harness();
  const server = { enabled: true, mode: 'server' };
  const lookup = { enabled: true, mode: 'lookup', lookupColumn: 'col-code' };
  const made = await call('create_app_endpoint', {
    appId: 'crm', boardId: 'b1', slug: 'people', name: 'People', exposedColumns: EXPOSED,
    rowLevelSecurity: server,
  });
  assert.equal(made.isError, false, made.text);
  const changed = await call('update_app_endpoint', {
    appId: 'crm', endpointId: 'e1', rowLevelSecurity: lookup,
  });
  assert.equal(changed.isError, false, changed.text);
  assert.deepEqual(
    calls.filter((c) => c.body?.rowLevelSecurity).map((c) => c.body.rowLevelSecurity),
    [server, lookup],
  );
});

test('planBuildRls: "lookup" needs a text column by name, "server" takes no field', () => {
  const board = {
    name: 'Links',
    columns: [{ name: 'Code', type: 'text' }, { name: 'Phone', type: 'phone' }],
  };
  const plan = (rls) => planBuildRls(board, rls, [board]);
  const ok = plan({ mode: 'lookup', lookupColumn: 'code' });
  assert.deepEqual(ok, { problems: [], refs: { lookupColumn: { board: 'Links', column: 'Code' } } });
  assert.deepEqual(plan({ mode: 'server' }), { problems: [], refs: {} });
  assert.match(plan({ mode: 'lookup' }).problems.join(), /needs lookupColumn/);
  assert.match(plan({ mode: 'lookup', lookupColumn: 'Nope' }).problems.join(), /not a text column of Links/);
  assert.match(plan({ mode: 'lookup', lookupColumn: 'Phone' }).problems.join(), /not a text column of Links/);
  assert.match(plan({ mode: 'server', lookupColumn: 'Code' }).problems.join(), /only applies to mode "lookup"/);
  assert.match(plan({ enabled: false, mode: 'server' }).problems.join(), /only with enabled: true/);
});

test('build_backend turns the lookupColumn name into the created column id', async () => {
  const { calls, call } = await harness(buildResponder());
  const spec = structuredClone(COACHING);
  spec.boards[0].columns.push({ name: 'Link key', type: 'text' });
  spec.boards[0].rowLevelSecurity = { mode: 'lookup', lookupColumn: 'link key' };
  const res = await call('build_backend', spec);
  assert.equal(res.isError, false, res.text);
  const sent = calls
    .filter((c) => c.path.endsWith('/endpoints') && c.method === 'POST')
    .map((c) => c.body.rowLevelSecurity);
  assert.deepEqual(sent[0], { enabled: true, mode: 'lookup', lookupColumn: 'col-Coaches-Link key' });
});

// ── Settings ─────────────────────────────────────────────────────────────────

test('mergeSettings merges objects at depth, replaces arrays, and removes on null', () => {
  const current = {
    language: 'he',
    passwordReset: { returnUrls: ['a://x'], other: 1 },
    custom: { keep: true },
  };
  assert.deepEqual(
    mergeSettings(current, {
      language: null,
      passwordReset: { returnUrls: ['b://y'] },
      endUserDeletion: { rows: 'delete' },
    }),
    {
      passwordReset: { returnUrls: ['b://y'], other: 1 },
      custom: { keep: true },
      endUserDeletion: { rows: 'delete' },
    },
  );
  // The input is not mutated.
  assert.equal(current.language, 'he');
  assert.deepEqual(current.passwordReset.returnUrls, ['a://x']);
});

test('configure_app_settings reads first and writes the whole merged object', async () => {
  const stored = { language: 'he', passwordReset: { returnUrls: ['a://x'] } };
  const { calls, call } = await harness((method, _path, body) =>
    method === 'GET' ? { id: 'app-1', settings: stored } : { id: 'app-1', settings: body.settings },
  );
  const res = await call('configure_app_settings', {
    appId: 'app-1',
    set: { endUserDeletion: { rows: 'delete' } },
  });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [`GET /organizations/${ORG}/apps/app-1`, `PATCH /organizations/${ORG}/apps/app-1`],
  );
  assert.deepEqual(calls[1].body, {
    settings: { ...stored, endUserDeletion: { rows: 'delete' } },
  });
  assert.equal(res.json.changed, true);
});

test('configure_app_settings with nothing to set only reads', async () => {
  const { calls, call } = await harness(() => ({ id: 'app-1', settings: { language: 'en' } }));
  const res = await call('configure_app_settings', { appId: 'app-1' });
  assert.deepEqual(calls.map((c) => c.method), ['GET']);
  assert.deepEqual(res.json.settings, { language: 'en' });
  assert.equal(res.json.changed, false);
});

test('configure_external_access accepts the invite policy', async () => {
  const { calls, call } = await harness((_m, _p, body) => ({ settings: body?.settings ?? {} }));
  const res = await call('configure_external_access', { registrationPolicy: 'invite' });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].path, `/organizations/${ORG}`);
  assert.deepEqual(calls[0].body, { settings: { externalRegistrationPolicy: 'invite' } });
  assert.equal(res.json.registrationPolicy, 'invite');
});

// ── Invites and links ────────────────────────────────────────────────────────

test('invite tools call the invite routes', async () => {
  const { calls, call } = await harness();
  await call('create_app_invite', {
    appId: 'app-1',
    itemId: 'item-1',
    role: 'editor',
    maxUses: 3,
    expiresInDays: 7,
    label: 'Dana',
  });
  await call('list_app_invites', { appId: 'app-1' });
  await call('revoke_app_invite', { appId: 'app-1', inviteId: 'inv-1' });
  await call('check_invite_code', { code: 'K7PM-4XQ2' });
  const base = `/organizations/${ORG}/apps/app-1`;
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: `${base}/invites`,
      body: { itemId: 'item-1', role: 'editor', maxUses: 3, expiresInDays: 7, label: 'Dana' },
    },
    { method: 'GET', path: `${base}/invites`, body: undefined },
    { method: 'DELETE', path: `${base}/invites/inv-1`, body: undefined },
    { method: 'POST', path: '/auth/invites/check', body: { code: 'K7PM-4XQ2' } },
  ]);
});

test('create_app_invite needs a row or a role, and keeps to the server limits', async () => {
  const { calls, call } = await harness();
  const empty = await call('create_app_invite', { appId: 'app-1' });
  assert.match(empty.json.error, /itemId/);
  assert.equal((await call('create_app_invite', { appId: 'app-1', itemId: 'i', maxUses: 0 })).isError, true);
  assert.equal((await call('create_app_invite', { appId: 'app-1', itemId: 'i', expiresInDays: 366 })).isError, true);
  assert.equal((await call('create_app_invite', { appId: 'app-1', role: 'owner' })).isError, true);
  assert.equal(calls.length, 0);
  const roleOnly = await call('create_app_invite', { appId: 'app-1', role: 'viewer' });
  assert.equal(roleOnly.isError, false, roleOnly.text);
  assert.deepEqual(calls[0].body, { role: 'viewer' });
});

test('link tools call the user link routes', async () => {
  const { calls, call } = await harness();
  await call('list_app_users', { appId: 'app-1' });
  await call('link_app_user', { appId: 'app-1', userId: 'user-1', itemId: 'item-1' });
  await call('list_app_user_links', { appId: 'app-1', userId: 'user-1' });
  await call('unlink_app_user', { appId: 'app-1', userId: 'user-1', itemId: 'item-1' });
  const base = `/organizations/${ORG}/apps/app-1/users`;
  assert.deepEqual(calls, [
    { method: 'GET', path: base, body: undefined },
    { method: 'GET', path: `${base}/pending`, body: undefined },
    { method: 'POST', path: `${base}/user-1/links`, body: { itemId: 'item-1' } },
    { method: 'GET', path: `${base}/user-1/links`, body: undefined },
    { method: 'DELETE', path: `${base}/user-1/links/item-1`, body: undefined },
  ]);
});

// ── Access by phone ──────────────────────────────────────────────────────────

test('add_app_user sends the phone and the role, and passes the answer through', async () => {
  const { calls, call } = await harness(() => ({
    status: 'pending',
    phone: '+972548468601',
    role: 'editor',
    pendingId: 'p-1',
    expiresAt: null,
  }));
  const res = await call('add_app_user', { appId: 'app-1', phone: '054-8468601', role: 'editor' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: `/organizations/${ORG}/apps/app-1/users`,
      body: { phone: '054-8468601', role: 'editor' },
    },
  ]);
  assert.equal(res.json.status, 'pending');
  assert.equal(res.json.pendingId, 'p-1');
});

test('add_app_user leaves the role and the expiry to the server when not given', async () => {
  const { calls, call } = await harness();
  await call('add_app_user', { appId: 'app-1', phone: '+972548468601' });
  assert.deepEqual(calls[0].body, { phone: '+972548468601' });
  await call('add_app_user', { appId: 'app-1', phone: '+972548468601', expiresInDays: 7 });
  assert.deepEqual(calls[1].body, { phone: '+972548468601', expiresInDays: 7 });
});

test('add_app_user refuses a role or an expiry the server would refuse', async () => {
  const { calls, call } = await harness();
  assert.equal((await call('add_app_user', { appId: 'app-1', phone: '0548468601', role: 'admin' })).isError, true);
  assert.equal((await call('add_app_user', { appId: 'app-1', phone: '0548468601', expiresInDays: 0 })).isError, true);
  assert.equal((await call('add_app_user', { appId: 'app-1' })).isError, true);
  assert.equal(calls.length, 0);
});

test('list_app_users answers users and the phones still waiting', async () => {
  const user = { userId: 'user-1', name: 'Dana', role: 'editor', isActive: true, hasAccessRow: false, phone: '+972545511985' };
  const waiting = { id: 'p-1', phone: '+972548468601', role: 'editor', status: 'pending' };
  const { call } = await harness((_m, path) => (path.endsWith('/pending') ? [waiting] : [user]));
  const res = await call('list_app_users', { appId: 'app-1' });
  assert.deepEqual(res.json, { users: [user], pending: [waiting] });
});

test('set_app_user_role patches only what was passed', async () => {
  const { calls, call } = await harness();
  const path = `/organizations/${ORG}/apps/app-1/users/user-1`;
  await call('set_app_user_role', { appId: 'app-1', userId: 'user-1', role: 'viewer' });
  await call('set_app_user_role', { appId: 'app-1', userId: 'user-1', isActive: false });
  await call('set_app_user_role', { appId: 'app-1', userId: 'user-1', role: 'editor', isActive: true });
  assert.deepEqual(calls, [
    { method: 'PATCH', path, body: { role: 'viewer' } },
    { method: 'PATCH', path, body: { isActive: false } },
    { method: 'PATCH', path, body: { role: 'editor', isActive: true } },
  ]);
});

test('set_app_user_role with nothing to change calls nothing', async () => {
  const { calls, call } = await harness();
  const res = await call('set_app_user_role', { appId: 'app-1', userId: 'user-1' });
  assert.match(res.json.error, /role, isActive, or both/);
  assert.equal((await call('set_app_user_role', { appId: 'app-1', userId: 'user-1', role: 'owner' })).isError, true);
  assert.equal(calls.length, 0);
});

test('remove_app_user switches a user off, or cancels a waiting phone', async () => {
  const { calls, call } = await harness();
  const base = `/organizations/${ORG}/apps/app-1/users`;
  await call('remove_app_user', { appId: 'app-1', userId: 'user-1' });
  await call('remove_app_user', { appId: 'app-1', pendingId: 'p-1' });
  assert.deepEqual(calls, [
    { method: 'PATCH', path: `${base}/user-1`, body: { isActive: false } },
    { method: 'DELETE', path: `${base}/pending/p-1`, body: undefined },
  ]);
});

test('remove_app_user takes exactly one id', async () => {
  const { calls, call } = await harness();
  const none = await call('remove_app_user', { appId: 'app-1' });
  const both = await call('remove_app_user', { appId: 'app-1', userId: 'user-1', pendingId: 'p-1' });
  assert.match(none.json.error, /exactly one/);
  assert.match(both.json.error, /exactly one/);
  assert.equal(calls.length, 0);
});

test('a builder is told how the people who run an app get in', async () => {
  const { instructions } = await import('../dist/instructions.js').then((m) => ({
    instructions: Object.values(m).find((v) => typeof v === 'string' && v.includes('add_app_user')),
  }));
  assert.ok(instructions, 'the instructions mention add_app_user');
  assert.match(instructions, /mode shared/);
  assert.match(instructions, /before their first sign-in/);
});

// ── What a client is told ────────────────────────────────────────────────────

const NEW_TOOLS = [
  'delete_app_endpoint',
  'configure_app_settings',
  'list_app_users',
  'add_app_user',
  'set_app_user_role',
  'remove_app_user',
  'create_app_invite',
  'list_app_invites',
  'revoke_app_invite',
  'check_invite_code',
  'link_app_user',
  'list_app_user_links',
  'unlink_app_user',
];

test('tools/list: the new tools are there, annotated, and the schema shows relation mode', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));

  for (const name of NEW_TOOLS) {
    const t = byName.get(name);
    assert.ok(t, `${name} is registered`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof t.annotations?.[hint], 'boolean', `${name}.${hint}`);
    }
    assert.ok(t.annotations.title, `${name} has a title`);
  }
  for (const t of tools) {
    assert.ok(t.annotations?.title, `${t.name} has annotations`);
    assert.equal(JSON.stringify(t).includes('\u2014'), false, `${t.name} carries an em dash`);
  }

  for (const name of ['create_app_endpoint', 'update_app_endpoint']) {
    const text = JSON.stringify(byName.get(name).inputSchema.properties.rowLevelSecurity);
    for (const key of [
      'relation',
      'relationColumn',
      'viaColumn',
      'identityPhoneColumn',
      'identityEmailColumn',
      'allowInvites',
      'singleLink',
      'editOwnOnly',
      'emailColumn',
    ]) {
      assert.ok(text.includes(`"${key}"`), `${name} schema names ${key}`);
    }
    assert.ok(text.includes('"additionalProperties":false'), `${name} rowLevelSecurity is strict`);
  }

  const policy = byName.get('configure_external_access').inputSchema.properties.registrationPolicy;
  assert.deepEqual([...policy.enum].sort(), ['approval', 'closed', 'invite', 'open']);
});

test('create_automation describes the scheduled trigger and send_push as the engine reads them', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'create_automation');
  const all = JSON.stringify(t);
  assert.equal(/no cron expression/.test(all), false, 'does not deny cron');
  assert.equal(/A cron field is not read/.test(all), false, 'does not deny cron');
  for (const word of [
    '{ cron: \\"0 22 * * *\\" }',
    'Asia/Jerusalem',
    'perBoard',
    '{{run.date}}',
    '{{run.occurrence}}',
    'intervalHours',
    'runAtHour',
    'UTC',
    'send_push',
    'recipientsFromRelation',
    'includeRowOwner',
    'userIds',
    'dataOnly',
    'badge',
    'sound',
    'people column',
  ]) {
    assert.ok(all.includes(word), `mentions ${word}`);
  }
});

test('create_automation passes cron, timezone and perBoard to the backend unchanged', async () => {
  const triggerConfig = { cron: '0 22 * * *', timezone: 'Asia/Jerusalem', perBoard: true };
  const { calls, call } = await harness();
  const res = await call('create_automation', {
    projectId: 'p1',
    boardId: 'b1',
    name: 'Daily report',
    trigger: 'scheduled',
    triggerConfig,
    actions: [
      {
        type: 'http_request',
        config: { url: 'https://app.example.com/jobs/daily-report', method: 'POST', body: { day: '{{run.date}}' } },
      },
    ],
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls.length, 1, 'one request, not refused by the tool');
  assert.deepEqual(calls[0].body.triggerConfig, triggerConfig);
});

test('create_automation still demands a responseMapping on http_request unless the run is perBoard', async () => {
  const action = { type: 'http_request', config: { url: 'https://api.example.com/x' } };
  for (const triggerConfig of [{ cron: '0 22 * * *' }, { cron: '0 22 * * *', perBoard: false }, undefined]) {
    const { calls, call } = await harness();
    const res = await call('create_automation', {
      projectId: 'p1',
      boardId: 'b1',
      name: 'x',
      trigger: 'scheduled',
      triggerConfig,
      actions: [action],
    });
    assert.match(res.json.error, /needs responseMapping/, JSON.stringify(triggerConfig));
    assert.equal(calls.length, 0);
  }
});

test('update_automation sends cron, timezone and perBoard as given', async () => {
  const { calls, call } = await harness();
  await call('update_automation', {
    projectId: 'p1',
    boardId: 'b1',
    automationId: 'a1',
    triggerConfig: { cron: '0 8 * * 1', timezone: 'Europe/London', perBoard: true },
  });
  assert.equal(calls[0].method, 'PATCH');
  assert.deepEqual(calls[0].body, {
    triggerConfig: { cron: '0 8 * * 1', timezone: 'Europe/London', perBoard: true },
  });
});

// ── Status columns: dropdowns named like a status, and the status filter ──────

const STATUS_OPTIONS = [
  { value: 'Received', label: 'Received' },
  { value: 'in_repair', label: 'In Repair' },
  { value: 'Completed', label: 'Completed' },
];

test('create_column rejects a dropdown named like a status, in English and Hebrew', async () => {
  for (const name of ['Status', 'סטטוס', 'מצב', 'Repair Status']) {
    const { calls, call } = await harness();
    const res = await call('create_column', {
      projectId: 'p1',
      boardId: 'b1',
      name,
      type: 'dropdown',
      settings: { options: ['A', 'B'] },
    });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.json.created, false, name);
    assert.equal(res.json.suggestedType, 'status', name);
    assert.match(res.json.rejected, /must be type "status"/, name);
    assert.match(res.json.retry, /type:"status"/, name);
    assert.match(res.json.retry, /force:true/, name);
    assert.equal(calls.length, 0, 'nothing was created');
  }
});

test('create_column: force passes a dropdown named status, other names and a real status column pass', async () => {
  const cases = [
    { name: 'סטטוס', type: 'dropdown', force: true },
    { name: 'קטגוריה', type: 'dropdown' },
    { name: 'Status', type: 'status' },
    { name: 'סטטוס', type: 'status' },
  ];
  for (const c of cases) {
    const { calls, call } = await harness();
    const res = await call('create_column', {
      projectId: 'p1',
      boardId: 'b1',
      settings: { options: ['A', 'B'] },
      ...c,
    });
    assert.equal(res.isError, false, res.text);
    assert.equal(calls.length, 1, `${c.name}/${c.type} reaches the API`);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body.type, c.type);
  }
});

test('update_column objects to renaming a dropdown to a status name, and force passes', async () => {
  const columns = [{ id: 'c1', name: 'Kind', type: 'dropdown', settings: { options: ['A'] } }];
  let h = await harness((method) => (method === 'GET' ? columns : {}));
  let res = await h.call('update_column', {
    projectId: 'p1',
    boardId: 'b1',
    columnId: 'c1',
    name: 'סטטוס',
  });
  assert.equal(res.json.suggestedType, 'status', res.text);
  assert.equal(h.calls.filter((c) => c.method === 'PATCH').length, 0);

  h = await harness((method) => (method === 'GET' ? columns : {}));
  res = await h.call('update_column', {
    projectId: 'p1',
    boardId: 'b1',
    columnId: 'c1',
    name: 'סטטוס',
    force: true,
  });
  assert.equal(res.isError, false, res.text);
  assert.equal(h.calls.filter((c) => c.method === 'PATCH').length, 1);
});

test('build_backend turns a dropdown named status into a status column, and keeps a proper one', async () => {
  const spec = {
    project: { name: 'Repairs' },
    boards: [
      {
        name: 'Orders',
        columns: [
          { name: 'סטטוס', type: 'dropdown', options: ['New', 'Done'] },
          { name: 'Stage', type: 'status', options: ['A', 'B'] },
          { name: 'Category', type: 'dropdown', options: ['X', 'Y'] },
        ],
      },
    ],
  };
  const { calls, call } = await harness(buildResponder());
  const res = await call('build_backend', spec);
  assert.equal(res.isError, false, res.text);
  const sentTypes = Object.fromEntries(
    calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/columns'))
      .map((c) => [c.body.name, c.body.type]),
  );
  assert.deepEqual(sentTypes, { 'סטטוס': 'status', Stage: 'status', Category: 'dropdown' });
  assert.match(res.text, /created as status rather than dropdown/);
});

/** A fake board: its columns, its rows and its kind, answering the routes query_items uses. */
function boardFake({ kind = 'data', columns, rows, boardExtra = {} }) {
  return (method, path) => {
    if (method !== 'GET') return {};
    if (/\/boards\/[^/]+\/columns$/.test(path)) return columns;
    if (/\/boards\/[^/]+$/.test(path)) {
      return { id: 'b1', metadata: kind === 'data' ? { kind: 'data' } : {}, ...boardExtra };
    }
    if (path.includes('/items')) {
      const q = new URL(`https://x${path}`).searchParams;
      const limit = Number(q.get('limit') ?? 200);
      const page = Number(q.get('page') ?? 1);
      const slice = rows.slice((page - 1) * limit, page * limit);
      return { items: slice, meta: { currentPage: page, itemsPerPage: limit, totalItems: rows.length } };
    }
    return {};
  };
}

const DROPDOWN_COLUMNS = [
  { id: 'c-title', name: 'Title', type: 'text' },
  { id: 'c-status', name: 'סטטוס', type: 'dropdown', settings: { options: STATUS_OPTIONS } },
  { id: 'c-kind', name: 'קטגוריה', type: 'dropdown', settings: { options: [{ value: 'a', label: 'A' }] } },
];

/** A row of the admin shape: cells as [{ columnId, value }]. */
function row(id, status) {
  return {
    id,
    title: id,
    status: 'todo',
    cells: [
      { columnId: 'c-title', value: { value: id } },
      ...(status === undefined ? [] : [{ columnId: 'c-status', value: { value: status } }]),
    ],
  };
}

const ROWS = [
  row('r1', 'Received'),
  row('r2', 'in_repair'),
  row('r3', 'Completed'),
  row('r4'),
  row('r5', 'Completed'),
];

const ids = (json) => json.map((r) => r.id);

test('query_items: a dropdown named status is filtered client-side, by value or label', async () => {
  for (const wanted of ['completed', 'Completed', ' COMPLETED ']) {
    const { calls, call } = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
    const res = await call('query_items', { projectId: 'p1', boardId: 'b1', status: wanted });
    assert.equal(res.isError, false, res.text);
    assert.deepEqual(ids(res.json), ['r3', 'r5'], wanted);
    // The include filter is not sent: a server that cannot see the column would answer with nothing.
    const itemCalls = calls.filter((c) => c.path.includes('/items'));
    assert.ok(itemCalls.length > 0);
    assert.ok(itemCalls.every((c) => !c.path.includes('status=')), 'no status param sent');
  }
  // Label differs from value: "In Repair" is stored as in_repair.
  let h = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
  let res = await h.call('query_items', { projectId: 'p1', boardId: 'b1', status: 'In Repair,received' });
  assert.deepEqual(ids(res.json), ['r1', 'r2']);
  h = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
  res = await h.call('query_items', { projectId: 'p1', boardId: 'b1', status: 'in_repair' });
  assert.deepEqual(ids(res.json), ['r2']);
});

test('query_items: excludeStatus on a status dropdown keeps rows with no status, by value or label', async () => {
  let h = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
  let res = await h.call('query_items', { projectId: 'p1', boardId: 'b1', excludeStatus: 'completed' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(ids(res.json), ['r1', 'r2', 'r4']);
  // Still passed to the server, where the fixed backend resolves it.
  assert.ok(h.calls.some((c) => c.path.includes('excludeStatus=completed')));

  h = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
  res = await h.call('query_items', { projectId: 'p1', boardId: 'b1', excludeStatus: 'In Repair,Completed' });
  assert.deepEqual(ids(res.json), ['r1', 'r4']);
});

test('query_items: a cell holding a bare string or the label still matches', async () => {
  const rows = [
    { id: 'a', cells: [{ columnId: 'c-status', value: 'Completed' }] },
    { id: 'b', cells: [{ columnId: 'c-status', value: { value: 'In Repair' } }] },
    { id: 'c', cells: { 'c-status': 'Received' } },
  ];
  const { call } = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows }));
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', status: 'completed,in_repair' });
  assert.deepEqual(ids(res.json), ['a', 'b']);
});

test('query_items: the client-side filter applies to every page it concatenates', async () => {
  const many = [];
  for (let i = 0; i < 450; i++) many.push(row(`r${i}`, i % 3 === 0 ? 'Completed' : 'Received'));
  const { calls, call } = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: many }));
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', excludeStatus: 'Completed' });
  assert.equal(res.json.length, 300);
  assert.ok(res.json.every((r) => r.id.slice(1) % 3 !== 0));
  assert.equal(calls.filter((c) => c.path.includes('/items')).length, 3, 'three pages of 200 were read');
});

test('query_items: with an explicit limit the page is filtered and the answer says so', async () => {
  const { call } = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: ROWS }));
  const res = await call('query_items', {
    projectId: 'p1',
    boardId: 'b1',
    status: 'Completed',
    limit: 4,
    page: 1,
  });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(ids(res.json.items), ['r3']);
  assert.match(res.json.note, /after the page was fetched/);
  assert.match(res.json.note, /fewer than 4 rows/);
});

test('query_items: a board with no status column is a tool error that lists its dropdowns', async () => {
  const columns = DROPDOWN_COLUMNS.filter((c) => c.id !== 'c-status');
  for (const args of [{ status: 'Completed' }, { excludeStatus: 'Completed' }]) {
    const { calls, call } = await harness(boardFake({ columns, rows: ROWS }));
    const res = await call('query_items', { projectId: 'p1', boardId: 'b1', ...args });
    assert.equal(res.isError, true, res.text);
    assert.match(res.text, /no status column/);
    assert.match(res.text, /"קטגוריה" \(id c-kind\)/);
    assert.equal(
      calls.filter((c) => c.path.includes('/items')).length,
      0,
      'no rows were fetched',
    );
  }
  // Without any status filter the same board is queried as always.
  const { call } = await harness(boardFake({ columns, rows: ROWS }));
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1' });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.length, ROWS.length);
});

test('query_items: a board with a real status column is unchanged and costs no extra request', async () => {
  const columns = [
    { id: 'c-title', name: 'Title', type: 'text' },
    { id: 'c-st', name: 'Stage', type: 'status', settings: { options: STATUS_OPTIONS } },
  ];
  // Rows the server returned for the filter: the tool must not touch them.
  const served = [row('s1', 'Received'), row('s2', 'Completed')];
  const { calls, call } = await harness(
    boardFake({ columns, rows: served, boardExtra: { columns } }),
  );
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', status: 'Completed' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(ids(res.json), ['s1', 's2']);
  // The board answer carried its columns, so there was no separate columns request.
  assert.equal(calls.filter((c) => c.path.endsWith('/columns')).length, 0);
  const itemCall = calls.find((c) => c.path.includes('/items'));
  assert.match(itemCall.path, /status=Completed/);

  // Board answer without columns: exactly one columns request, still no client-side filtering.
  const h = await harness(boardFake({ columns, rows: served }));
  const res2 = await h.call('query_items', { projectId: 'p1', boardId: 'b1', status: 'Completed' });
  assert.deepEqual(ids(res2.json), ['s1', 's2']);
  assert.equal(h.calls.filter((c) => c.path.endsWith('/columns')).length, 1);
  assert.equal(h.calls.filter((c) => c.path === '/projects/p1/boards/b1').length, 1);
});

test('query_items without a status filter makes no columns request', async () => {
  const { calls, call } = await harness(boardFake({ columns: [], rows: ROWS }));
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', search: 'x' });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls.filter((c) => c.path.endsWith('/columns')).length, 0);
});

test('query_items sorted by status on a board with no status column is refused too', async () => {
  const { call } = await harness(boardFake({ columns: [{ id: 'c1', name: 'Title', type: 'text' }], rows: ROWS }));
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', sort: '-status' });
  assert.equal(res.isError, true, res.text);
  assert.match(res.text, /status sort/);
});

test('query_items still answers when the columns cannot be read', async () => {
  const fake = boardFake({ columns: [], rows: ROWS });
  const { call } = await harness((method, path, body, n) => {
    if (path.endsWith('/columns')) throw new Error('boom');
    return fake(method, path, body, n);
  });
  const res = await call('query_items', { projectId: 'p1', boardId: 'b1', status: 'Completed' });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.length, ROWS.length);
});

test('create_item / update_item: status on a data board is refused and names the status column', async () => {
  const fake = boardFake({ columns: DROPDOWN_COLUMNS, rows: [] });
  let h = await harness(fake);
  let res = await h.call('create_item', { projectId: 'p1', boardId: 'b1', title: 'x', status: 'done' });
  assert.equal(res.isError, true, res.text);
  assert.match(res.text, /data board/);
  assert.match(res.text, /"סטטוס" \(id c-status\)/);
  assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0);

  h = await harness(fake);
  res = await h.call('update_item', { projectId: 'p1', boardId: 'b1', itemId: 'i1', status: 'done' });
  assert.equal(res.isError, true, res.text);
  assert.match(res.text, /set_cell/);
  assert.equal(h.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('create_item / update_item: status on a task board goes through, and other calls cost no board read', async () => {
  const fake = boardFake({ kind: 'tasks', columns: [], rows: [] });
  let h = await harness(fake);
  let res = await h.call('create_item', { projectId: 'p1', boardId: 'b1', title: 'x', status: 'done' });
  assert.equal(res.isError, false, res.text);
  assert.equal(h.calls.find((c) => c.method === 'POST').body.status, 'done');

  h = await harness(fake);
  res = await h.call('update_item', { projectId: 'p1', boardId: 'b1', itemId: 'i1', status: 'done' });
  assert.equal(res.isError, false, res.text);
  assert.equal(h.calls.find((c) => c.method === 'PATCH').body.status, 'done');

  // No status given: no extra request, on any board.
  h = await harness(boardFake({ columns: DROPDOWN_COLUMNS, rows: [] }));
  res = await h.call('create_item', { projectId: 'p1', boardId: 'b1', title: 'x' });
  assert.equal(res.isError, false, res.text);
  assert.equal(h.calls.length, 1);
});

// ── set_cells_if_unchanged: compare-and-set, all or none (tastlite-be #315) ──

test('set_cells_if_unchanged sends every cell, with what was read, in one PUT to the conditional route', async () => {
  const { calls, call } = await harness(() => ({ cells: [{ columnId: 'c1', value: { value: 'idle|t' } }] }));
  const cells = [
    { columnId: 'c1', value: 'idle|t', expected: 'building|t0' },
    { columnId: 'c2', value: 'https://a.tasklite.dev', expected: null },
  ];
  const res = await call('set_cells_if_unchanged', { projectId: 'p1', boardId: 'b1', itemId: 'i1', cells });
  assert.equal(res.isError, false);
  assert.deepEqual(calls, [{ method: 'PUT', path: '/projects/p1/boards/b1/items/i1/cells/conditional', body: { cells } }]);
});

test('set_cells_if_unchanged returns a 409 whole (code, conflicts), so the caller can read again and decide', async () => {
  const { TaskLiteApiError } = await import('../dist/api.js');
  const body = { code: 'CELL_CONFLICT', message: 'CELL_CONFLICT: a cell changed since it was read', conflicts: [{ columnId: 'c1', current: { value: 'human|t|director' } }] };
  const { calls, call } = await harness(() => {
    throw new TaskLiteApiError('TaskLite API PUT ... failed (409)', 409, body);
  });
  const res = await call('set_cells_if_unchanged', { projectId: 'p1', boardId: 'b1', itemId: 'i1', cells: [{ columnId: 'c1', value: 'idle|t', expected: 'building|t0' }] });
  assert.equal(res.isError, true);
  assert.deepEqual(res.json, { status: 409, ...body });
  assert.equal(calls.length, 1, 'not retried');
});

test('set_cells_if_unchanged refuses a cell without expected or value before any API call', async () => {
  const { calls, call } = await harness();
  const noExpected = await call('set_cells_if_unchanged', { projectId: 'p1', boardId: 'b1', itemId: 'i1', cells: [{ columnId: 'c1', value: 'x' }] });
  const noValue = await call('set_cells_if_unchanged', { projectId: 'p1', boardId: 'b1', itemId: 'i1', cells: [{ columnId: 'c1', expected: 'x' }] });
  assert.equal(noExpected.isError, true);
  assert.equal(noValue.isError, true);
  assert.equal(calls.length, 0);
});

test('set_cells_if_unchanged does not dress other errors as conflicts: a 403 stays an error with its message', async () => {
  const { TaskLiteApiError } = await import('../dist/api.js');
  const { call } = await harness(() => {
    throw new TaskLiteApiError('TaskLite API PUT ... failed (403): "You do not have permission to modify this item"', 403, { message: 'You do not have permission to modify this item' });
  });
  const res = await call('set_cells_if_unchanged', { projectId: 'p1', boardId: 'b1', itemId: 'i1', cells: [{ columnId: 'c1', value: 'x', expected: null }] });
  assert.equal(res.isError, true);
  assert.match(res.text, /403/);
  assert.equal(res.json?.code, undefined);
});

test('get_cells reads the item cells route (the database, not the item cache) and returns one value per asked column, empty when absent', async () => {
  const { calls, call } = await harness(() => [
    { id: 'x1', columnId: 'c1', value: { value: 'idle|t' }, column: { name: 'state' } },
    { id: 'x2', columnId: 'c2', value: { value: 'https://a.tasklite.dev' } },
  ]);
  const res = await call('get_cells', { projectId: 'p1', boardId: 'b1', itemId: 'i1', columnIds: ['C1', 'c3'] });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls, [{ method: 'GET', path: '/projects/p1/boards/b1/items/i1/cells', body: undefined }]);
  assert.deepEqual(res.json, { cells: [{ columnId: 'c1', value: { value: 'idle|t' } }, { columnId: 'c3', value: null }] });
});

test('get_email_usage reads the organization email usage route, for the given or the default organization', async () => {
  const usage = { month: '2026-10', used: 12, queued: 3, limit: 300, marketingAllowed: false, paused: false, pausedReason: null };
  const { calls, call } = await harness(() => usage);
  const own = await call('get_email_usage', {});
  assert.equal(own.isError, false, own.text);
  assert.deepEqual(own.json, usage);
  const other = await call('get_email_usage', { organizationId: 'org-9' });
  assert.equal(other.isError, false, other.text);
  assert.deepEqual(calls, [
    { method: 'GET', path: '/organizations/org-1/email/usage', body: undefined },
    { method: 'GET', path: '/organizations/org-9/email/usage', body: undefined },
  ]);
});

test('create_automation documents the send_email kind, attachments and quotas, and the app email endpoint', async () => {
  const { client } = await harness();
  const tools = (await client.listTools()).tools;
  const create = tools.find((t) => t.name === 'create_automation');
  for (const needle of ['"marketing"', 'attachments', 'Free 300', 'Pro 20000', '_email/send', 'get_email_usage']) {
    assert.ok(create.description.includes(needle), `missing ${needle}`);
  }
  assert.ok(tools.some((t) => t.name === 'get_email_usage'));
});

// ── roles, board policies and history (permissions plan, stage 1) ──

const PERM = `/organizations/${ORG}/apps/crm/permissions`;
const SAMPLE_POLICY = {
  schemaVersion: 1,
  rows: {
    read: [
      { roles: ['owner', 'manager', 'bookkeeping'], scope: 'all' },
      { roles: ['agent'], scope: { mine: 'col-agent' } },
    ],
    write: [{ roles: ['agent'], scope: { mine: 'col-agent' } }],
    create: ['manager'],
    delete: ['owner'],
  },
  columns: {
    'col-commission': { read: { roles: ['owner'], orMine: 'col-agent' }, write: ['owner'] },
    assignedTo: { write: [] },
  },
};
const ROLES_ANSWER = (m) => (m === 'GET' ? { roles: [{ key: 'agent', label: 'Agent' }] } : {});

test('RLS_SCHEMA and BUILD_RLS_SCHEMA accept mode "policy" and nothing extra', () => {
  assert.deepEqual(RLS_SCHEMA.parse({ enabled: true, mode: 'policy' }), { enabled: true, mode: 'policy' });
  assert.deepEqual(BUILD_RLS_SCHEMA.parse({ mode: 'policy' }), { mode: 'policy' });
  assert.equal(RLS_SCHEMA.safeParse({ enabled: true, mode: 'policy', policy: {} }).success, false);
  assert.equal(BUILD_RLS_SCHEMA.safeParse({ mode: 'policy', rules: [] }).success, false);
  // Fields of the other modes are still refused by the build planner.
  const board = { name: 'Cases', columns: [{ name: 'Phone', type: 'phone' }] };
  assert.equal(planBuildRls(board, { mode: 'policy' }, [board]).problems.length, 0);
  assert.ok(planBuildRls(board, { mode: 'policy', phoneColumn: 'Phone' }, [board]).problems.length > 0);
});

test('create_app_endpoint passes rowLevelSecurity mode "policy" through', async () => {
  const { calls, call } = await harness();
  const res = await call('create_app_endpoint', {
    appId: 'crm', boardId: 'b1', slug: 'cases', name: 'Cases', exposedColumns: EXPOSED,
    rowLevelSecurity: { enabled: true, mode: 'policy' },
  });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls[0].body.rowLevelSecurity, { enabled: true, mode: 'policy' });
});

test('role tools: list, define (create or relabel), delete', async () => {
  let h = await harness(ROLES_ANSWER);
  await h.call('list_app_roles', { appId: 'crm' });
  assert.deepEqual(h.calls, [{ method: 'GET', path: `${PERM}/roles`, body: undefined }]);

  h = await harness(ROLES_ANSWER);
  await h.call('define_app_role', { appId: 'crm', key: 'manager', label: 'Manager' });
  assert.deepEqual(h.calls[1], { method: 'POST', path: `${PERM}/roles`, body: { key: 'manager', label: 'Manager' } });

  h = await harness(ROLES_ANSWER);
  await h.call('define_app_role', { appId: 'crm', key: 'agent', label: 'Field agent' });
  assert.deepEqual(h.calls[1], { method: 'PATCH', path: `${PERM}/roles/agent`, body: { label: 'Field agent' } });

  h = await harness(ROLES_ANSWER);
  const same = await h.call('define_app_role', { appId: 'crm', key: 'agent' });
  assert.match(same.json.error, /already exists/);
  assert.equal(h.calls.length, 1);

  h = await harness();
  await h.call('delete_app_role', { appId: 'crm', key: 'agent' });
  assert.deepEqual(h.calls, [{ method: 'DELETE', path: `${PERM}/roles/agent`, body: undefined }]);
});

test('grant tools: grant, revoke, list (with and without userId)', async () => {
  let h = await harness();
  await h.call('grant_app_role', { appId: 'crm', userId: 'u1', roleKey: 'agent', expiresAt: '2027-01-01T00:00:00Z' });
  assert.deepEqual(h.calls, [{ method: 'POST', path: `${PERM}/grants`, body: { userId: 'u1', roleKey: 'agent', expiresAt: '2027-01-01T00:00:00Z' } }]);

  h = await harness();
  await h.call('grant_app_role', { appId: 'crm', userId: 'u1', roleKey: 'agent' });
  assert.deepEqual(h.calls[0].body, { userId: 'u1', roleKey: 'agent' });

  h = await harness();
  await h.call('revoke_app_role', { appId: 'crm', userId: 'u1', roleKey: 'agent' });
  assert.deepEqual(h.calls, [{ method: 'DELETE', path: `${PERM}/grants/u1/agent`, body: undefined }]);

  h = await harness();
  await h.call('list_app_role_grants', { appId: 'crm' });
  await h.call('list_app_role_grants', { appId: 'crm', userId: 'u 1' });
  assert.equal(h.calls[0].path, `${PERM}/grants`);
  assert.equal(h.calls[1].path, `${PERM}/grants?userId=u%201`);
});

test('identity tools: get, set (strict shape, sent as the body)', async () => {
  let h = await harness();
  await h.call('get_policy_identity', { appId: 'crm' });
  assert.deepEqual(h.calls, [{ method: 'GET', path: `${PERM}/identity`, body: undefined }]);

  const identity = {
    board: 'emp', phoneColumn: 'ph', roleColumn: 'pos',
    roleMap: { Agent: ['agent'], Manager: ['manager'] },
    activeColumn: 'st', activeValues: ['Active'],
  };
  h = await harness();
  const res = await h.call('set_policy_identity', { appId: 'crm', identity });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(h.calls, [{ method: 'PUT', path: `${PERM}/identity`, body: identity }]);

  h = await harness();
  const bad = await h.call('set_policy_identity', { appId: 'crm', identity: { ...identity, extra: 1 } });
  assert.equal(bad.isError, true);
  assert.equal(h.calls.length, 0);
});

test('board policy tools: get, set (the document is the body), delete', async () => {
  let h = await harness();
  await h.call('get_board_policy', { appId: 'crm', boardId: 'b1' });
  assert.deepEqual(h.calls, [{ method: 'GET', path: `${PERM}/boards/b1/policy`, body: undefined }]);

  h = await harness();
  const res = await h.call('set_board_policy', { appId: 'crm', boardId: 'b1', policy: SAMPLE_POLICY });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(h.calls, [{ method: 'PUT', path: `${PERM}/boards/b1/policy`, body: SAMPLE_POLICY }]);

  // A string is not a document.
  h = await harness();
  const str = await h.call('set_board_policy', { appId: 'crm', boardId: 'b1', policy: JSON.stringify(SAMPLE_POLICY) });
  assert.equal(str.isError, true);
  assert.equal(h.calls.length, 0);

  h = await harness();
  await h.call('delete_board_policy', { appId: 'crm', boardId: 'b1' });
  assert.deepEqual(h.calls, [{ method: 'DELETE', path: `${PERM}/boards/b1/policy`, body: undefined }]);
});

test('set_board_policy returns POLICY_INVALID with its errors list, not retried', async () => {
  const { TaskLiteApiError } = await import('../dist/api.js');
  const body = { code: 'POLICY_INVALID', message: 'policy is invalid', errors: ['rows.read[0].roles: unknown role "x"'] };
  const { calls, call } = await harness(() => {
    throw new TaskLiteApiError('TaskLite API PUT ... failed (400)', 400, body);
  });
  const res = await call('set_board_policy', { appId: 'crm', boardId: 'b1', policy: { schemaVersion: 1, rows: {} } });
  assert.equal(res.isError, true);
  assert.deepEqual(res.json, { status: 400, ...body });
  assert.equal(calls.length, 1);
});

test('explain_access sends userId or roles, exactly one', async () => {
  let h = await harness();
  await h.call('explain_access', { appId: 'crm', boardId: 'b1', userId: 'u1' });
  assert.deepEqual(h.calls, [{ method: 'POST', path: `${PERM}/explain`, body: { boardId: 'b1', userId: 'u1' } }]);

  h = await harness();
  await h.call('explain_access', { appId: 'crm', boardId: 'b1', roles: ['agent'] });
  assert.deepEqual(h.calls[0].body, { boardId: 'b1', roles: ['agent'] });

  h = await harness();
  const none = await h.call('explain_access', { appId: 'crm', boardId: 'b1' });
  const both = await h.call('explain_access', { appId: 'crm', boardId: 'b1', userId: 'u1', roles: ['agent'] });
  assert.match(none.json.error, /exactly one/);
  assert.match(both.json.error, /exactly one/);
  assert.equal(h.calls.length, 0);
});

test('simulate_request sends the request description and nothing it was not given', async () => {
  let h = await harness();
  await h.call('simulate_request', { appId: 'crm', userId: 'u1', endpoint: 'cases', method: 'PATCH', itemId: 'i1', bodyKeys: ['assignedTo'] });
  assert.deepEqual(h.calls, [{ method: 'POST', path: `${PERM}/simulate`, body: { userId: 'u1', endpoint: 'cases', method: 'PATCH', itemId: 'i1', bodyKeys: ['assignedTo'] } }]);

  h = await harness();
  await h.call('simulate_request', { appId: 'crm', userId: 'u1', endpoint: 'cases', method: 'GET' });
  assert.deepEqual(h.calls[0].body, { userId: 'u1', endpoint: 'cases', method: 'GET' });
});

test('get_item_history reads the internal history route with limit and before', async () => {
  const page = { items: [{ field: 'status', from: 'a', to: 'b' }], nextBefore: 'tok' };
  let h = await harness(() => page);
  const res = await h.call('get_item_history', { itemId: 'i1', limit: 20, before: 'tok0' });
  assert.deepEqual(res.json, page);
  assert.deepEqual(h.calls, [{ method: 'GET', path: `/organizations/${ORG}/items/i1/history?limit=20&before=tok0`, body: undefined }]);

  h = await harness();
  await h.call('get_item_history', { itemId: 'i1', organizationId: 'org-2' });
  assert.equal(h.calls[0].path, '/organizations/org-2/items/i1/history');
});

test('get_permission_history reads the permissions history of the app, with paging', async () => {
  let h = await harness();
  const res = await h.call('get_permission_history', { appId: 'crm' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(h.calls, [{ method: 'GET', path: `${PERM}/history`, body: undefined }]);

  h = await harness();
  await h.call('get_permission_history', { appId: 'crm', limit: 20, before: '2026-11-10T08:00:00Z' });
  assert.equal(h.calls[0].path, `${PERM}/history?limit=20&before=2026-11-10T08%3A00%3A00Z`);

  h = await harness();
  const bad = await h.call('get_permission_history', { appId: 'crm', limit: 500 });
  assert.equal(bad.isError, true);
  assert.equal(h.calls.length, 0);
});

test('set_board_policy describes a two-hop via', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const d = tools.find((t) => t.name === 'set_board_policy').description;
  assert.ok(d.includes('"via": ["<id>", "<id>"]'));
});

test('tools/list: permissions tools are registered, and set_board_policy carries the example', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of [
    'list_app_roles', 'define_app_role', 'delete_app_role', 'grant_app_role', 'revoke_app_role',
    'list_app_role_grants', 'get_policy_identity', 'set_policy_identity', 'get_board_policy',
    'set_board_policy', 'delete_board_policy', 'explain_access', 'simulate_request', 'get_item_history',
    'get_permission_history',
  ]) {
    assert.ok(byName.get(name), `${name} is registered`);
  }
  const d = byName.get('set_board_policy').description;
  for (const k of ['schemaVersion', 'internalBypass', 'orMine', 'mine', '"write": []', 'assignedTo', 'POLICY_INVALID']) {
    assert.ok(d.includes(k), `set_board_policy description mentions ${k}`);
  }
  assert.ok(JSON.stringify(byName.get('create_app_endpoint').inputSchema.properties.rowLevelSecurity).includes('"policy"'));
});

test('simulate_request can try a policy action on a row, and refuses a call with neither method nor action', async () => {
  let h = await harness();
  await h.call('simulate_request', { appId: 'crm', userId: 'u1', endpoint: 'cases', action: 'transfer', itemId: 'i1' });
  assert.deepEqual(h.calls, [{ method: 'POST', path: `${PERM}/simulate`, body: { userId: 'u1', endpoint: 'cases', action: 'transfer', itemId: 'i1' } }]);

  h = await harness();
  const noItem = await h.call('simulate_request', { appId: 'crm', userId: 'u1', endpoint: 'cases', action: 'transfer' });
  const nothing = await h.call('simulate_request', { appId: 'crm', userId: 'u1', endpoint: 'cases' });
  assert.match(noItem.json.error, /itemId/);
  assert.match(nothing.json.error, /method/);
  assert.equal(h.calls.length, 0);
});

test('set_board_policy passes a policy with where scope, rules and actions through unchanged, and its text documents them', async () => {
  const policy = {
    ...SAMPLE_POLICY,
    rows: { ...SAMPLE_POLICY.rows, read: [{ roles: ['manager'], scope: { where: { col: 'updatedAt', op: 'olderThan', days: 3 } } }] },
    rules: [{ id: 'lock', when: { all: [{ col: 'c-lock', op: 'eq', value: true }] }, deny: { write: '*', except: ['manager'] }, message: 'locked' }],
    actions: { transfer: { roles: ['manager'], input: { agent: { col: 'col-agent', required: true }, reason: { required: true } }, set: { 'c-lock': false }, event: 'TRANSFER', approval: 'wf1' } },
  };
  const { client, calls, call } = await harness();
  const res = await call('set_board_policy', { appId: 'crm', boardId: 'b1', policy });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls[0].body, policy);
  const { tools } = await client.listTools();
  const d = tools.find((t) => t.name === 'set_board_policy').description;
  for (const k of ['olderThan', 'notEmpty', 'isMe', 'changed', '"except"', '"require"', '"approval"', 'TRANSFER', 'UNLOCK', 'actions/<name>', 'me/approvals', 'decide']) {
    assert.ok(d.includes(k), `description mentions ${k}`);
  }
  assert.equal(tools.some((t) => t.name === 'run_app_action'), false);
});

// ── E-signature ──────────────────────────────────────────────────────────────
test('create_signature_request sends an attachment, signers and the row in one call', async () => {
  const { calls, call } = await harness(() => ({ id: 'doc-1', status: 'out_for_signature', links: [] }));
  const res = await call('create_signature_request', {
    title: 'Brokerage agreement',
    pdfAttachmentId: 'att-1',
    signers: [{ name: 'Dana', email: 'dana@example.com' }],
    itemId: 'item-1',
    signedFileColumnId: 'col-file',
    sendEmail: false,
    cc: ['office@example.com'],
  });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls[0].body.cc, ['office@example.com']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/api/e-signature/requests?organizationId=${ORG}`);
  assert.deepEqual(calls[0].body.pdf, { attachmentId: 'att-1' });
  assert.equal(calls[0].body.itemId, 'item-1');
  assert.equal(calls[0].body.signedFileColumnId, 'col-file');
  assert.equal(calls[0].body.sendEmail, false);
  assert.equal(res.json.id, 'doc-1');
});

test('create_signature_request refuses without a PDF, before any request', async () => {
  const { calls, call } = await harness();
  const res = await call('create_signature_request', {
    title: 'No file',
    signers: [{ name: 'Dana', email: 'dana@example.com' }],
  });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test('get_signature_request never shows token hashes or storage keys', async () => {
  const { call } = await harness((method, path) =>
    path.includes('/final')
      ? { url: 'https://signed.example/x' }
      : {
          id: 'doc-1',
          status: 'completed',
          finalS3Key: 'organizations/o/esign/final.pdf',
          signers: [{ id: 's1', name: 'Dana', email: 'd@x.co', accessTokenHash: 'h', otpCodeHash: 'h', status: 'signed' }],
        },
  );
  const res = await call('get_signature_request', { documentId: 'doc-1' });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.signedFileUrl, 'https://signed.example/x');
  assert.ok(!res.text.includes('accessTokenHash'));
  assert.ok(!res.text.includes('finalS3Key'));
});

// ── App AI actions ───────────────────────────────────────────────────────────

test('create_app_api_key accepts the "ai" scope and sends it as given', async () => {
  const { calls, call } = await harness();
  const res = await call('create_app_api_key', { appId: 'app-1', name: 'AI from my server', scopes: ['ai'] });
  assert.equal(res.isError, false, res.text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body.scopes, ['ai']);
});

test('create_app_api_key still refuses an unknown scope before any request', async () => {
  const { calls, call } = await harness();
  const res = await call('create_app_api_key', { appId: 'app-1', scopes: ['admin'] });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test('configure_app_settings documents the ai actions the server reads', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const settings = tools.find((t) => t.name === 'configure_app_settings');
  assert.match(settings.description, /_ai\/v1\/run/);
  assert.match(settings.description, /usage allowance/);
});

// ── Telephony (PBX) ──────────────────────────────────────────────────────────
const TELEPHONY_TOOLS = [
  'list_telephony_providers',
  'get_telephony_connection',
  'start_telephony_connection',
  'test_telephony_connection',
  'configure_telephony_mapping',
  'preview_telephony_sync',
  'run_telephony_sync',
  'disconnect_telephony',
  'get_telephony_ivr_form',
  'set_telephony_ivr_form',
  'clear_telephony_ivr_form',
  'get_telephony_ivr_instructions',
  'get_telephony_ivr_booking',
  'set_telephony_ivr_booking',
  'clear_telephony_ivr_booking',
  'announce_telephony_ivr_booking',
  'send_telephony_outbound',
];

test('telephony tools are registered, annotated, and the read-only ones say so', async () => {
  const { client } = await harness();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of TELEPHONY_TOOLS) {
    const t = byName.get(name);
    assert.ok(t, `${name} is registered`);
    assert.ok(t.annotations?.title, `${name} has a title`);
  }
  for (const name of ['list_telephony_providers', 'get_telephony_connection', 'preview_telephony_sync', 'get_telephony_ivr_form', 'get_telephony_ivr_instructions', 'get_telephony_ivr_booking']) {
    const t = byName.get(name);
    assert.equal(t.annotations.readOnlyHint, true, `${name} is read-only`);
    assert.match(t.description, /^Read-only/, `${name} says so`);
  }
  for (const name of ['start_telephony_connection', 'configure_telephony_mapping', 'run_telephony_sync', 'disconnect_telephony', 'set_telephony_ivr_form', 'clear_telephony_ivr_form', 'set_telephony_ivr_booking', 'clear_telephony_ivr_booking', 'send_telephony_outbound']) {
    assert.equal(byName.get(name).annotations.readOnlyHint, false, `${name} writes`);
  }
  assert.equal(byName.get('disconnect_telephony').annotations.destructiveHint, true);
});

test('server_info tells the model the version and counts every tool, with no API call', async () => {
  const { client, calls, call } = await harness();
  const { tools } = await client.listTools();
  const res = await call('server_info', {});
  assert.equal(res.isError, false, res.text);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(res.json.version, pkg.version);
  assert.equal(res.json.tools, tools.length);
  assert.equal(res.json.mode, 'local');
  assert.equal(calls.length, 0);
  assert.equal(tools.find((t) => t.name === 'server_info').annotations.readOnlyHint, true);
});

test('tools/list: a write that can loosen an access control is never auto-approvable', async () => {
  // Codex CLI skips its confirmation when destructiveHint is false and
  // openWorldHint is false. These calls can open sign-up to anyone, drop an
  // endpoint's row-level security, rewrite app settings or derive roles from a
  // board, so a client must ask first.
  const { client } = await harness();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of ['configure_external_access', 'update_app_endpoint', 'configure_app_settings', 'set_policy_identity']) {
    const a = byName.get(name).annotations;
    assert.equal(a.readOnlyHint, false, `${name} writes`);
    assert.equal(a.destructiveHint, true, `${name} is destructive`);
  }
  // Publishing lets the app's endpoints answer callers from outside.
  assert.equal(byName.get('publish_app').annotations.openWorldHint, true);
});

test('start_telephony_connection asks for a one-time link and takes no secret', async () => {
  const { calls, call, client } = await harness(() => ({ url: 'https://app.test/connect/telephony/abc', expiresAt: 'x' }));
  const { tools } = await client.listTools();
  const schema = tools.find((t) => t.name === 'start_telephony_connection').inputSchema;
  assert.deepEqual(Object.keys(schema.properties).sort(), ['appId', 'organizationId', 'provider', 'publicConfig']);

  const res = await call('start_telephony_connection', {
    appId: 'app-1',
    provider: 'paycall',
    publicConfig: { baseUrl: 'https://master.ippbx.co.il/ippbx_api/v1.4/api/info' },
  });
  assert.equal(res.isError, false);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/telephony/connect-link`);
  assert.equal(calls[0].body.provider, 'paycall');
  assert.equal(res.json.url, 'https://app.test/connect/telephony/abc');
});

test('configure_telephony_mapping sends the mapping as is and refuses an unknown call field', async () => {
  const { calls, call } = await harness();
  const mapping = {
    appId: 'app-1',
    boardId: 'b1',
    columns: { externalId: 'c1', from: 'c2', status: 'c3' },
    employee: { boardId: 'b2', matchColumnId: 'c9', linkColumnId: 'c8' },
  };
  const ok = await call('configure_telephony_mapping', mapping);
  assert.equal(ok.isError, false);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/telephony/mapping`);
  assert.equal(calls[0].body.appId, undefined);
  assert.deepEqual(calls[0].body.columns, mapping.columns);
  assert.deepEqual(calls[0].body.employee, mapping.employee);

  const bad = await call('configure_telephony_mapping', { ...mapping, columns: { color: 'c1' } });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 1);
});

test('preview_telephony_sync is always a dry run, run_telephony_sync never is', async () => {
  const { calls, call } = await harness();
  await call('preview_telephony_sync', { appId: 'app-1', from: '2026-11-01', to: '2026-11-03' });
  await call('run_telephony_sync', { appId: 'app-1' });
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/telephony/sync`);
  assert.deepEqual(calls[0].body, { from: '2026-11-01', to: '2026-11-03', dryRun: true });
  assert.equal(calls[1].body.dryRun, false);
  const bad = await call('preview_telephony_sync', { appId: 'app-1', from: 'yesterday' });
  assert.equal(bad.isError, true);
});

test('test, status and disconnect hit the per-app telephony routes', async () => {
  const { calls, call } = await harness();
  await call('get_telephony_connection', { appId: 'app-1' });
  await call('test_telephony_connection', { appId: 'app-1' });
  await call('disconnect_telephony', { appId: 'app-1' });
  await call('list_telephony_providers', {});
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      `GET /organizations/${ORG}/apps/app-1/telephony`,
      `POST /organizations/${ORG}/apps/app-1/telephony/test`,
      `DELETE /organizations/${ORG}/apps/app-1/telephony/connection`,
      'GET /telephony-providers',
    ],
  );
});

test('phone sign-up form tools hit the ivr routes and keep the form whole', async () => {
  const { calls, call } = await harness();
  const form = {
    boardId: 'b1',
    steps: [
      { key: 'count', prompt: 'הקישו את מספר המשתתפים ולסיום סולמית', type: 'number', max: 3, columnId: 'c1' },
      { key: 'kind', prompt: 'לאירוע הקישו אחת', type: 'choice', choices: { 1: 'ערב' }, columnId: 'c2' },
    ],
    thanks: 'תודה רבה',
  };
  const okRes = await call('set_telephony_ivr_form', { appId: 'app-1', ...form });
  assert.ok(!okRes.isError);
  await call('get_telephony_ivr_form', { appId: 'app-1' });
  await call('clear_telephony_ivr_form', { appId: 'app-1' });
  await call('get_telephony_ivr_instructions', { appId: 'app-1' });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      `PUT /organizations/${ORG}/apps/app-1/telephony/ivr-form`,
      `GET /organizations/${ORG}/apps/app-1/telephony/ivr-form`,
      `DELETE /organizations/${ORG}/apps/app-1/telephony/ivr-form`,
      `GET /organizations/${ORG}/apps/app-1/telephony/ivr-instructions`,
    ],
  );
  const before = calls.length;
  const bad = await call('set_telephony_ivr_form', { appId: 'app-1', ...form, steps: [{ ...form.steps[0], type: 'video' }] });
  assert.equal(bad.isError, true);
  const none = await call('set_telephony_ivr_form', { appId: 'app-1', ...form, steps: [] });
  assert.equal(none.isError, true);
  assert.equal(calls.length, before);
});

test('booking line tools hit the ivr-booking routes and send the line whole', async () => {
  const { calls, call } = await harness();
  const line = {
    boardId: 'b1',
    timeColumnId: 'c1',
    resourceColumnId: 'c2',
    resourceCodeColumnId: 'c3',
    phoneColumnId: 'c4',
    reminderSentColumnId: 'c5',
    reminderMinutes: 30,
    swaps: true,
    resourceTitle: 'המורה',
  };
  const okRes = await call('set_telephony_ivr_booking', { appId: 'app-1', ...line });
  assert.ok(!okRes.isError);
  await call('get_telephony_ivr_booking', { appId: 'app-1' });
  await call('clear_telephony_ivr_booking', { appId: 'app-1' });
  await call('announce_telephony_ivr_booking', { appId: 'app-1' });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      `PUT /organizations/${ORG}/apps/app-1/telephony/ivr-booking`,
      `GET /organizations/${ORG}/apps/app-1/telephony/ivr-booking`,
      `DELETE /organizations/${ORG}/apps/app-1/telephony/ivr-booking`,
      `POST /organizations/${ORG}/apps/app-1/telephony/ivr-booking/announce`,
    ],
  );
  const before = calls.length;
  const bad = await call('set_telephony_ivr_booking', { appId: 'app-1', ...line, reminderMinutes: 2 });
  assert.equal(bad.isError, true);
  const rec = await call('set_telephony_ivr_booking', { appId: 'app-1', ...line, extraSteps: [{ key: 'r', prompt: 'הקליטו', type: 'record', columnId: 'c6' }] });
  assert.equal(rec.isError, true);
  assert.equal(calls.length, before);
});

test('send_telephony_outbound posts the body whole to the outbound route and validates before any call', async () => {
  const { calls, call, client } = await harness(() => ({ outcome: 'sent', sent: 2 }));
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === 'send_telephony_outbound');
  assert.equal(t.annotations.destructiveHint, true);
  assert.match(t.description, /explicitly asks/);
  const res = await call('send_telephony_outbound', { appId: 'app-1', action: 'sms', phones: ['0501234567', '0521111111'], message: 'שלום' });
  assert.ok(!res.isError);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/organizations/${ORG}/apps/app-1/telephony/outbound`);
  assert.deepEqual(calls[0].body, { action: 'sms', phones: ['0501234567', '0521111111'], message: 'שלום' });
  const before = calls.length;
  for (const bad of [
    { action: 'fax', phones: ['0501234567'] },
    { action: 'tzintuk', phones: [] },
    { action: 'tzintuk', phones: Array.from({ length: 201 }, (_, i) => `050${1000000 + i}`) },
  ]) {
    const r = await call('send_telephony_outbound', { appId: 'app-1', ...bad });
    assert.equal(r.isError, true);
  }
  assert.equal(calls.length, before);
});

test('send_telephony_outbound reports a 404 as not enabled yet', async () => {
  const { TaskLiteApiError } = await import('../dist/api.js');
  const { call } = await harness(() => {
    throw new TaskLiteApiError('TaskLite API POST ... failed (404)', 404, {});
  });
  const r = await call('send_telephony_outbound', { appId: 'app-1', action: 'tzintuk', phones: ['0501234567'] });
  assert.equal(r.isError, true);
  assert.match(r.text ?? JSON.stringify(r), /not enabled/);
});

// ── Google Calendar ──────────────────────────────────────────────────────────

test('google_calendar_connect: link with the app and a path, org named for a bound key', async () => {
  const { calls, call } = await harness(() => ({ authUrl: 'https://accounts.google.com/x', connectUrl: 'https://api.test/integrations/oauth/google_calendar/start?t=abc', expiresAt: '2026-11-11T10:00:00.000Z' }));
  const r = await call('google_calendar_connect', { appId: 'naftali', returnPath: '/#admin' });
  assert.equal(r.isError, false);
  assert.equal(r.json.connectUrl, 'https://api.test/integrations/oauth/google_calendar/start?t=abc');
  assert.equal(r.json.authUrl, undefined, 'the short-lived Google URL is not handed out');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, `/integrations/oauth/google_calendar/initiate?orgId=${ORG}`);
  assert.deepEqual(calls[0].body, { orgId: ORG, includeOptionalScopes: false, appId: 'naftali', returnPath: '/#admin' });
});

test('google_calendar_connect: a path without an app is refused before any call', async () => {
  const { calls, call } = await harness();
  const r = await call('google_calendar_connect', { returnPath: '/#admin' });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

test('google_calendar_set_return_path: merges into settings, refuses an address', async () => {
  const { calls, call } = await harness((m) => (m === 'GET' ? { id: 'app-1', settings: { ai: { enabled: true } } } : undefined));
  const bad = await call('google_calendar_set_return_path', { appId: 'app-1', returnPath: 'https://evil.com/' });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0);
  await call('google_calendar_set_return_path', { appId: 'app-1', returnPath: '/#admin' });
  assert.deepEqual(calls[1].body, { settings: { ai: { enabled: true }, googleCalendar: { returnPath: '/#admin' } } });
});

test('google_calendar_create_event: finds the calendar by name, then posts the event', async () => {
  const { calls, call } = await harness((m, p) => (p.includes('/calendar?') ? { calendarId: 'cal-1', created: false } : { id: 'ev-1' }));
  await call('google_calendar_create_event', { summary: 'פגישה', date: '2026-11-12', from: '10:00', to: '10:45', key: 'row-1' });
  assert.equal(calls[0].path, `/integrations/google-calendar/calendar?organizationId=${ORG}`);
  assert.equal(calls[0].body.summary, 'פגישות');
  assert.equal(calls[1].path, `/integrations/google-calendar/event?organizationId=${ORG}`);
  assert.deepEqual(calls[1].body, { summary: 'פגישה', date: '2026-11-12', from: '10:00', to: '10:45', key: 'row-1', calendarId: 'cal-1', timeZone: 'Asia/Jerusalem', organizationId: ORG });
});

test('google_calendar event tools: list, update and delete address the calendar given', async () => {
  const { calls, call } = await harness(() => []);
  await call('google_calendar_list_events', { calendarId: 'c@g', from: '2026-11-01', to: '2026-11-30' });
  await call('google_calendar_update_event', { calendarId: 'c@g', eventId: 'e 1', from: '12:00', to: '13:00' });
  await call('google_calendar_delete_event', { calendarId: 'c@g', eventId: 'e1', notifyAttendees: true });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      `GET /integrations/google-calendar/events?organizationId=${ORG}&calendarId=c%40g&from=2026-11-01&to=2026-11-30&timeZone=Asia%2FJerusalem`,
      `PATCH /integrations/google-calendar/event/e%201?organizationId=${ORG}`,
      `DELETE /integrations/google-calendar/event/e1?organizationId=${ORG}&calendarId=c%40g&notifyAttendees=true`,
    ],
  );
  assert.deepEqual(calls[1].body, { from: '12:00', to: '13:00', calendarId: 'c@g', timeZone: 'Asia/Jerusalem', organizationId: ORG });
});

test('google_calendar_busy: a missing read consent says which link to make', async () => {
  const { call } = await harness(() => {
    throw new Error('HTTP 403: GOOGLE_CALENDAR_READ_SCOPE_REQUIRED');
  });
  const r = await call('google_calendar_busy', { from: '2026-11-01', to: '2026-11-07' });
  assert.equal(r.isError, true);
  assert.match(r.text, /includeBusyRead true/);
});

test('google_calendar_status and disconnect name the organization', async () => {
  const { calls, call } = await harness();
  await call('google_calendar_status', {});
  await call('google_calendar_disconnect', {});
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [`GET /integrations/google-calendar/status?organizationId=${ORG}`, `DELETE /integrations/google_calendar?orgId=${ORG}`],
  );
});

test('the WhatsApp answers bot: reads the state, and sends only the settings that were passed', async () => {
  const { calls, call, client } = await harness();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(byName.get('get_whatsapp_bot').annotations.readOnlyHint, true);
  // Turning it on writes to real people: no client may run it without asking.
  assert.equal(byName.get('configure_whatsapp_bot').annotations.destructiveHint, true);
  assert.equal(byName.get('configure_whatsapp_bot').annotations.openWorldHint, true);

  await call('get_whatsapp_bot', {});
  const res = await call('configure_whatsapp_bot', { on: false, boardIds: [], maxMonthlyCostUsd: 10 });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(calls, [
    { method: 'GET', path: `/organizations/${ORG}/whatsapp-bot`, body: undefined },
    { method: 'PATCH', path: `/organizations/${ORG}/whatsapp-bot`, body: { on: false, boardIds: [], maxMonthlyCostUsd: 10 } },
  ]);
  for (const bad of [{}, { connectionId: 'c1' }, { maxMonthlyCostUsd: 5000 }]) {
    assert.equal((await call('configure_whatsapp_bot', bad)).isError, true);
  }
  assert.equal(calls.length, 2);
});

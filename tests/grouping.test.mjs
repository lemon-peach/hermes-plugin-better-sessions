import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePlugin } from './helpers.mjs';
const { groupPinnedEntries: group, resolvePinnedProjects: project, sessionKey, projectPinnedSnapshot, calendarBucket } = await evaluatePlugin({}, { namespace: true });
const entry = (id, extra = {}) => {
  const row = { id, profile: 'default', connection_id: 'local', ...extra };
  return { session: { ...row, id: row._lineage_root_id ?? id }, row };
};
const idList = groups => Array.from(groups, value => Array.from(value.entries, e => e.row.id));
const key = '[null,"default"]';
const config = (projects = [], sessionProject = {}, more = {}) => ({ inventory: { [key]: { projects, sessionProject } }, support: { [key]: true }, optimistic: {}, cache: {}, ...more });
const repo = { id: 'repo', name: 'Repo', backend: true, createdAt: 0 };

test('four modes consume only their independent projection inputs', () => {
  const entries = [entry('native-a', { project_id: 'repo' })];
  const raw = { entries, working: new Set(), projectMembership: project(entries, config([repo])) };
  for (const [selection, mode] of [['date', 'date'], ['project', 'project'], ['status', 'status'], ['profile', 'gateway']]) {
    assert.equal(projectPinnedSnapshot(raw, selection)?.mode, mode);
  }
  assert.equal(raw.mode, undefined);
  for (const selection of ['date', 'status', 'profile']) assert.ok(projectPinnedSnapshot({ ...raw, projectMembership: null }, selection));
  assert.equal(projectPinnedSnapshot({ ...raw, projectMembership: null }, 'project'), null);
  assert.equal(projectPinnedSnapshot(raw, 'gateway'), null);
  assert.equal(projectPinnedSnapshot({ ...raw, entries: [entries[0], entries[0]] }, 'date'), null);
});

test('projects keep native rank and use tested branch and durable identities', () => {
  const tip = entry('tip', { _lineage_root_id: 'root', project_id: 'repo' });
  const branch = { ...entry('branch', { parent_session_id: 'root', project_id: null }), lineage: { parents: [tip.row], missing: false } };
  const entries = [tip, entry('home', { project_id: '' }), branch];
  const data = config([repo], {}, { cache: { [`${key}::repo`]: { sessionIds: ['root', 'branch'], hasMore: false } } });
  const input = JSON.stringify([entries, data]);
  const view = group({ entries, mode: 'project', projectMembership: project(entries, data) });
  assert.deepEqual(idList(view), [['tip', 'branch'], ['home']]);
  assert.equal(view[0].label, 'Repo');
  assert.equal(view[1].isNoProject, true);
  assert.equal(JSON.stringify([entries, data]), input);
});

test('project membership handles explicit override, local alias, and complete owner cache without guessing', () => {
  const one = entry('tip', { _lineage_root_id: 'root', _lineage_ids: ['mid'], project_id: null });
  const local = { ...repo, id: 'local-project', backend: false };
  const data = config([repo, local], { mid: 'local-project' });
  assert.equal(project([one], data)?.get(sessionKey(one.session)).id, '["local","default","local-project"]');
  const optimistic = { ...data, optimistic: { [`${key}\0tip`]: '' } };
  assert.equal(project([one], optimistic)?.get(sessionKey(one.session)).isNoProject, true);
  const cached = config([repo], {}, { cache: { [`${key}::repo`]: { sessionIds: ['mid'], hasMore: false } } });
  assert.equal(project([one], cached)?.get(sessionKey(one.session)).label, 'Repo');
});

test('missing/incomplete/ambiguous projects preserve native rather than labelling Home', () => {
  const one = entry('tip', { _lineage_ids: ['mid'], project_id: null, cwd: 'D:/fixture' });
  const local = { ...repo, id: 'local-project', backend: false };
  for (const data of [config([repo]), config([local], {}, { support: {} }), config([{ ...local, folders: [42] }]),
    config([repo], {}, { cache: { [`${key}::repo`]: { sessionIds: [], hasMore: true } } }),
    config([local, { ...local, id: 'other' }], { mid: 'local-project', tip: 'other' })]) {
    assert.equal(project([one], data), null);
  }
  assert.equal(project([{ ...one, row: { ...one.row, project_id: 'missing' } }], config([repo])), null);
});

test('verified folder roots resolve deepest native ownership or proven Home; no prefix or preview guesses', () => {
  const outer = { ...repo, path: 'D:/Fixture/Repo' };
  const nested = { ...repo, id: 'nested', name: 'Nested', path: 'D:/Unused', folders: ['d:\\fixture\\repo\\Séction'] };
  const cached = (ids = [], hasMore = false) => ({ sessionIds: ids, hasMore });
  const projects = [outer, nested, { ...nested, id: 'archived', folders: ['D:/Fixture/Repo/Séction/branch'], archived: true }];
  const subject = (cwd, git_repo_root = null) => entry('chat', { cwd, git_repo_root, project_id: null });
  const view = (row, data) => project([row], data)?.get(sessionKey(row.session));
  const partial = config(projects, {}, { cache: { [`${key}::repo`]: cached([], true) } });
  assert.equal(view(subject('d:/fixture/repo/SE\u0301CTION/branch'), partial)?.label, 'Nested');
  assert.equal(view(subject('d:/fixture/repo', 'D:/fixture/repo/Séction'), partial)?.label, 'Nested');
  const outside = subject('D:/Fixture/Repository');
  assert.equal(project([outside], partial), null, 'a partial page does not prove absence');
  const complete = config(projects, {}, { cache: { [`${key}::repo`]: cached(), [`${key}::nested`]: cached() } });
  assert.equal(view(outside, complete)?.isNoProject, true, 'complete model can distinguish no match from unknown');
  assert.equal(view(subject('D:/Unused'), complete)?.isNoProject, true, 'native folders supersede path');
  assert.equal(project([outside], { ...complete, cache: { ...complete.cache, [`${key}::nested`]: { ...cached(), loading: true } } }), null);
  const inFolder = subject('D:/Fixture/Repo');
  assert.equal(project([inFolder], { ...partial, support: {} }), null);
  assert.equal(view(inFolder, partial)?.label, 'Repo', 'the same input recovers after owner discovery');
});

test('only a branch eligible for native inheritance joins its parent; explicit Home is decisive', () => {
  const parent = entry('filed', { project_id: repo.id });
  const make = (id, project_id) => ({ ...entry(id, { _branched_from: parent.row.id, project_id }), lineage: { parents: [parent.row], missing: false } });
  const auto = make('automatic-branch', null), detached = make('home-branch', '');
  const inputs = config([repo], {}, { cache: { [`${key}::repo`]: { sessionIds: [], hasMore: false } } });
  const membership = project([parent, auto, detached], inputs);
  assert.equal(membership?.get(sessionKey(auto.session)).label, 'Repo');
  assert.equal(membership?.get(sessionKey(detached.session)).isNoProject, true);
  const optimistic = { ...inputs, optimistic: { [`${key}\0automatic-branch`]: '' } };
  assert.equal(project([auto], optimistic)?.get(sessionKey(auto.session)).isNoProject, true);
  assert.equal(project([{ ...detached, lineage: { parents: [], missing: true } }], inputs)?.get(sessionKey(detached.session)).isNoProject, true);
  assert.equal(project([{ ...auto, lineage: { parents: [], missing: true } }], inputs), null);
});

test('a discovered owner without an inventory entry uses the native empty project model', () => {
  const one = entry('a', { project_id: '' });
  const data = config([], {}, { inventory: {} });
  assert.equal(project([one], data)?.get(sessionKey(one.session))?.isNoProject, true);
  assert.equal(project([one], { ...data, support: {} }), null);
  const ordinary = entry('a', { project_id: null });
  assert.equal(project([ordinary], data), null, 'capability alone is not a loaded empty project model');
  assert.equal(project([ordinary], { ...data, emptyOwners: new Set([key]) })?.get(sessionKey(ordinary.session)).isNoProject, true);
  assert.equal(project([ordinary], { ...data, emptyOwners: new Set([key]), cache: { [`${key}::still-loading`]: { sessionIds: [], hasMore: true } } }), null);
});

test('same names and IDs on different owners remain separate in project and gateway mode', () => {
  const entries = [entry('a', { project_id: 'repo' }), entry('a', { connection_id: 'remote', project_id: 'repo' })];
  const remote = '["remote","default"]';
  const data = config([repo]);
  data.inventory[remote] = data.inventory[key]; data.support[remote] = true;
  const projects = group({ entries, mode: 'project', projectMembership: project(entries, data) });
  assert.equal(projects.length, 2);
  assert.notEqual(projects[0].id, projects[1].id);
  const gateways = group({ entries, mode: 'gateway' });
  assert.deepEqual(Array.from(gateways, g => [g.connectionId, g.children[0].profile]), [['local', 'default'], ['remote', 'default']]);
  assert.equal(group({ entries: [...entries, entry('unknown', { connection_id: null })], mode: 'gateway' }), null);
});

test('status keeps parent and branch together across live and settled updates', () => {
  const a = entry('a'), branch = { ...entry('branch'), clusterKey: sessionKey(a.session) }, b = entry('b');
  const entries = [a, b, branch];
  assert.equal(group({ entries, mode: 'status', working: null }), null);
  const working = new Set([sessionKey(branch.session)]);
  assert.deepEqual(idList(group({ entries, mode: 'status', working })), [['a', 'branch'], ['b']]);
  assert.deepEqual(idList(group({ entries, mode: 'status', working: new Set() })), [['a', 'branch', 'b']]);
});

test('date sorts complete branch clusters and uses the native 04:00 boundary', () => {
  const seconds = (day, hour) => new Date(2026, 10, day, hour).getTime() / 1000;
  const parent = entry('parent', { last_active: seconds(6, 10) });
  const entries = [entry('old', { last_active: seconds(4, 12) }), parent, entry('yesterday', { last_active: seconds(6, 1) }),
    { ...entry('branch', { last_active: seconds(6, 11) }), clusterKey: sessionKey(parent.session) }];
  const groups = group({ entries, mode: 'date', nowMs: seconds(6, 12) * 1000, weekStartsOn: 1 });
  assert.deepEqual(Array.from(groups, value => value.id), ['__recent__', 'yesterday', 'this-week']);
  assert.deepEqual(idList(groups), [['parent', 'branch'], ['yesterday'], ['old']]);
  assert.equal(calendarBucket(seconds(6, 3), seconds(6, 12) * 1000, 1).key, 'yesterday');
});

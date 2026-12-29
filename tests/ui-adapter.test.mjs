import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { atom, DEADLINE, deferred, evaluatePlugin, frame, harness, receipt } from './helpers.mjs';
const plugin = await evaluatePlugin({}, { namespace: true });
const source = { connectionId: 'local', profile: 'default', gateway: 'open' };
const noop = () => {};

const storeFixture = () => {
  const values = new Map();
  return { values, get: (key, fallback) => values.has(key) ? values.get(key) : fallback, set: (key, value) => values.set(key, value) };
};

test('preferences survive recreation, separated by connection, concrete/all scope and mode', () => {
  const storage = storeFixture();
  let prefs = plugin.createPinnedPreferences(storage);
  const all = { source, viewScope: 'all', mode: 'status' };
  const work = { source, viewScope: { profile: 'work' }, mode: 'project' };
  assert.equal(prefs.readMode(all), 'project');
  prefs.writeMode(all, 'status'); prefs.writeGroups(all, { 'open:done': false });
  prefs.writeMode(work, 'date'); prefs.writeGroups(work, { 'open:one': false });
  assert.equal(prefs.writeMode(work, 'gateway'), false);
  assert.ok(storage.values.has('mode:pinned:redesign:v1:["local",{"profile":"work"}]'));
  assert.ok(storage.values.has('groups:pinned:redesign:v1:["local","all","status"]'));
  prefs = plugin.createPinnedPreferences(storage);
  assert.equal(prefs.readMode(work), 'date');
  assert.equal(prefs.readMode(all), 'status');
  assert.equal(prefs.readMode({ ...work, source: { connectionId: 'remote' } }), 'project');
  assert.equal(prefs.readGroups(work)['open:one'], false);
  assert.equal(prefs.readGroups(all)['open:done'], false);
  assert.deepEqual(Object.keys(prefs.readGroups({ ...work, mode: 'date' })), []);
});

test('unknown scopes never write and clear on invalidation; bad/denied storage is local only', () => {
  const storage = storeFixture();
  const unknown = { source, mode: 'project', viewScope: null };
  const prefs = plugin.createPinnedPreferences(storage);
  prefs.writeMode(unknown, 'date'); prefs.writeGroups(unknown, { open: false });
  assert.equal(prefs.readMode(unknown), 'date');
  assert.equal(prefs.readGroups(unknown).open, false);
  prefs.invalidate();
  assert.equal(prefs.readMode(unknown), 'project');
  assert.equal(storage.values.size, 0);
  const invalid = plugin.createPinnedPreferences({ get: () => 'invalid', set() { throw Error('denied'); } });
  const known = { ...unknown, viewScope: 'all' };
  assert.equal(invalid.readMode(known), 'project');
  assert.equal(invalid.writeMode(known, 'profile'), true);
  assert.equal(invalid.readMode(known), 'profile');
});

// A small committed-tree fixture. The actual packaged runtime is a separate integration check.
function portal({ scope = '__all__', support = true, emptyInventory = false, pinIndex = false, rank = ['a'], hide = [], activity = [] } = {}) {
  const dom = { visibilityState: 'visible', defaultView: { getComputedStyle: () => ({}) } };
  const node = (is, parentElement = null) => ({ ownerDocument: dom, isConnected: true, parentElement,
    matches: selector => Boolean(is && selector.startsWith(is)), closest: () => null, getClientRects: () => [{}] });
  const sidebar = node('.portal-sidebar'), parent = node('', sidebar), section = node('.portal-sidebar-sections', parent);
  const header = node('', section), list = node('', section);
  const state = { collapse: false, search: false, archive: false, duplicates: false };
  section.matches = selector => selector.startsWith('.portal-sidebar-sections') && !state.collapse;
  sidebar.querySelector = () => state.search ? {} : null;
  sidebar.querySelectorAll = () => state.duplicates ? [section, section] : [section];
  section.querySelector = () => header;
  section.querySelectorAll = () => [list];
  section.getAttribute = () => 'Pinned';
  // Compact /profiles/sessions/sidebar: _row_cells keeps integer hidden;
  // _tag_rows converts pinned (but not hidden) to a boolean.
  const a = { id: 'a', connection_id: 'local', profile: 'default', project_id: emptyInventory ? null : 'repo', started_at: 1700000000,
    source: 'tui', hidden: 0, pinned: false, preview: null, message_count: 2 };
  const unpinned = { ...a, id: 'unpinned' };
  const all = [a, unpinned], pins = [a], owner = 'local';
  const registry = { primary: 'local', connections: [{ id: 'local', kind: 'local' }] }, cache = {}, messaging = [], cron = [], removed = new Set(), carried = {};
  const homePreview = {}, nonExplicitShelf = {}, unconfirmed = new Set();
  const agentList = { agents: { agents: [], sessionsByAgent: new Map(), owner }, allSessions: all, renderSessions: noop };
  const props = { sessions: pins, contextSessions: all, pinnedIds: new Set(['["local","default","a"]']), ambiguousIds: new Set(),
    showAgent: true, searching: false, agentLabel() {}, onResumeSession: noop, onDeleteSession: noop, onArchiveSession: noop, onBranchSession: noop, onUpdate: noop };
  const projectCache = atom(cache);
  const store = (value, ref = atom(value)) => [{ current: value }, [noop, [ref, undefined]], value];
  const ownerKey = '[null,"default"]';
  const inventory = emptyInventory ? {} : { [ownerKey]: { projects: [{ id: 'repo', name: 'Repo', createdAt: 0 }], sessionProject: {} } };
  const supportMap = support ? { [ownerKey]: true } : {};
  const inventoryStore = { get: () => inventory, listen() {} }, supportStore = { get: () => supportMap, listen() {} };
  const expanded = {}, expandedStore = { get: () => expanded, listen() {} };
  const nativeRecents = atom(all), recentsRead = store(all, nativeRecents), nativeRank = atom(rank);
  const projectCacheRead = pinIndex
    ? [...recentsRead, ...store(50), ...store({}), ...store(messaging, atom(messaging)), ...store(cron, atom(cron)),
      ...store(removed), ...store(carried), ...store(cache, projectCache), ...store(nonExplicitShelf), ...store(homePreview),
      ...store(rank, nativeRank), ...store(unconfirmed), ...store(registry, atom(registry))]
    : store(cache, projectCache);
  const candidates = all.slice();
  const values = [...store(scope), ...projectCacheRead,
    [all, [candidates]], [candidates, [carried, registry, homePreview, nonExplicitShelf, cache, owner, all, messaging, cron, removed, ...activity, []]],
    [{ maybe: new Set(), owners: new Set(), unknown: false }, [messaging, scope === '__all__' ? 'all' : scope, {}, [], noop]],
    [props.pinnedIds, [pins]], [pins, [all, owner, { a: 'working' }, ...hide, rank, noop, false, [], unconfirmed]],
    [props.agentLabel, [agentList.agents]],
    ...store(inventory, inventoryStore), ...store(supportMap, supportStore), ...store({}), ...store(expanded, expandedStore), ...store(cache, projectCache)];
  const hooks = values.reduceRight((next, memoizedState) => ({ memoizedState, next }), null);
  const fiber = (up, data = {}) => ({ return: up, ...data });
  const root = fiber(null, { stateNode: {} });
  const portalFiber = root.child = fiber(root, { type: () => {}, memoizedProps: { onRetrySessions: noop, onNavigate: noop, onResumeSession: noop, onLoadMoreMessaging: noop }, memoizedState: hooks });
  const sidebarNode = portalFiber.child = sidebar.__reactFiber$fixture = fiber(portalFiber, { stateNode: sidebar });
  const panels = sidebarNode.child = parent.__reactFiber$fixture = fiber(sidebarNode, { stateNode: parent, memoizedProps: { onKeyDown: noop } });
  const sectionNode = panels.child = fiber(panels, { stateNode: section });
  sectionNode.sibling = fiber(panels, { memoizedProps: agentList });
  sectionNode.sibling.child = fiber(sectionNode.sibling, { memoizedProps: { ...agentList } });

  const listFiber = sectionNode.child = fiber(sectionNode, { type: () => {}, memoizedProps: props });
  list.__reactFiber$fixture = listFiber.child = fiber(listFiber, { stateNode: list });
  root.stateNode.current = root;
  return { sidebar, dom, parent, root, list, section, state, props, all, a, candidates, homePreview, ownerKey, nativeRecents, nativeRank,
    registry, messaging, cron, removed, recentsRef: recentsRead[0], agents: sectionNode.sibling };
}

test('a committed Portal snapshot consumes native membership, project/status context and actual list type', () => {
  const f = portal();
  const value = plugin.readPortalPinnedSnapshot(f.sidebar, source);
  assert.ok(value);
  assert.equal(value.viewScope, 'all');
  assert.equal(value.entries.length, 1);
  assert.equal(value.entries[0].row, f.a);
  assert.equal(value.props, f.props);
  assert.equal(value.list, f.list);
  assert.equal(value.nativeFocus, noop);
  assert.ok(value.working.has(plugin.sessionKey(f.a)));
  assert.equal(plugin.projectPinnedSnapshot(value, 'project').groups[0].label, 'Repo');
});

test('unavailable project model retains source scope and allows independent verified modes', () => {
  const f = portal({ scope: 'default', support: false });
  const value = plugin.readPortalPinnedSnapshot(f.sidebar, source);
  assert.equal(value?.viewScope?.profile, 'default');
  assert.equal(plugin.projectPinnedSnapshot(value, 'project'), null);
  assert.ok(plugin.projectPinnedSnapshot(value, 'status'));
});

test('cold collapsed Agent never mounts; only same-owner native Home publication recovers project groups', () => {
  const f = portal({ emptyInventory: true, pinIndex: true });
  const read = () => plugin.projectPinnedSnapshot(plugin.readPortalPinnedSnapshot(f.sidebar, source), 'project');
  assert.equal(read(), null, 'a capability flag does not confirm that projects loaded');
  f.homePreview['["other","default"]'] = [{ ...f.a, connection_id: 'other' }];
  f.homePreview[f.ownerKey] = [{ ...f.a, profile: 'other' }];
  assert.equal(read(), null, 'a matching bare ID or mislabeled bucket is not same-owner evidence');
  f.homePreview[f.ownerKey] = [{ ...f.a }]; // The host's always-mounted Home preview is published by projects.tree.
  assert.equal(read()?.groups[0]?.isNoProject, true);
  assert.equal(f.agents.child.child, undefined, 'the Agent project subtree was never used');
  delete f.homePreview[f.ownerKey];
  assert.equal(read(), null, 'losing the witness restores the native list');
});

test('historical project evidence still requires a current full inventory without Home preview', () => {
  const f = portal({ emptyInventory: true, pinIndex: true });
  const projectTrees = plugin.createProjectTreeEvidence();
  const read = () => plugin.projectPinnedSnapshot(plugin.readPortalPinnedSnapshot(f.sidebar, source, 40000, projectTrees.emptyOwners()), 'project');
  const begin = (params = { profile: 'default', preview_limit: 3 }) => projectTrees.begin(source, params);
  const empty = { projects: [{ id: '__no_project__', isNoProject: true, isAuto: false }] };
  assert.equal(read(), null);
  assert.equal(begin({ profile: 'default', project_id: 'arbitrary', preview_limit: 3 }), null);
  assert.equal(read(), null, 'a partial read is not an inventory');
  begin({ profile: 'other', preview_limit: 3 })(empty);
  assert.equal(read(), null, 'other owner evidence is never reused');
  begin()({});
  assert.equal(read(), null, 'missing projects is not an empty tree');
  const stale = begin();
  projectTrees.reset();
  stale(empty);
  assert.equal(read(), null, 'reset retires the in-flight result');
  const old = begin();
  begin()({ projects: [{ id: 'registered', isAuto: false, isNoProject: false }] });
  old(empty);
  assert.equal(read(), null, 'an older request cannot override newer native project evidence');
  begin()(empty);
  assert.equal(read()?.groups[0]?.isNoProject, true);
  assert.equal(f.agents.child.child, undefined);
  projectTrees.reset();
  assert.equal(read(), null);
});

test('QA-01: the live native row can republish before React commits its new store snapshot', async t => {
  const view = portal({ pinIndex: true, rank: ['previous'] });
  const accepted = deferred();
  const f = harness({ request: () => accepted.promise, pins: ['previous'] });
  const nativePin = f.host.sessions.pin;
  f.host.sessions.pin = function (...args) {
    Reflect.apply(nativePin, this, args);
    view.nativeRank.set(f.pins.slice());
  };
  f.focus('a', 'a');
  const native = await evaluatePlugin(f.host, { namespace: true, context: vm.createContext({ console, setTimeout, clearTimeout,
    document: { querySelectorAll: () => [view.sidebar] } }) });
  const observer = native.createV1SendObserver({ isPortal: () => true });
  observer.start({ take: () => ({ submissionId: 'one', draftScope: '__new__:draft', startedStoredId: null, source }),
    scopeFor: () => 'a', present: () => true, dispose() {} });
  t.after(observer.stop);
  // The nanostores hook's ref is mutable, unlike the committed fiber's returned
  // value. Reproduce a native listener updating it before the next React commit.
  let updateRef = false;
  t.after(view.nativeRecents.listen(rows => { if (updateRef) view.recentsRef.current = rows; }));
  observer.beforeSubmit({ text: 'fixture' });
  const request = f.gateway.request('prompt.submit', frame('one', { session_id: 'a' }), DEADLINE);
  view.nativeRecents.set(view.all.filter(row => row.id !== 'a'));
  accepted.resolve(receipt('one', 'a', 'queued'));
  assert.equal((await request).status, 'queued');
  assert.deepEqual(f.pinCalls, [], 'absence is never writable');
  assert.equal(view.nativeRecents.listenerCount(), 2, 'the accepted fresh row is waiting on native publication');
  updateRef = true;
  const republished = [...view.all];
  view.nativeRecents.set(republished);
  assert.equal(view.recentsRef.current, republished);
  assert.deepEqual(f.pinCalls, [{ id: 'a', pinned: true, index: undefined }]);
  assert.deepEqual(view.nativeRank.get(), ['previous', 'a']);
  assert.equal(view.nativeRecents.listenerCount(), 1);
  assert.equal(f.calls.length, 1);
});

for (const [name, change] of Object.entries({
  closed: f => { f.state.collapse = true; }, search: f => { f.state.search = true; }, duplicateSection: f => { f.state.duplicates = true; },
  independentAgentList: f => { f.agents.sibling = { ...f.agents, child: null }; },
  conflictingAgentGroups: f => { f.agents.child.memoizedProps.allSessions = []; },
  hiddenWindow: f => { f.dom.visibilityState = 'hidden'; }, inertCover: f => { f.parent.matches = selector => selector.includes('[inert]'); },
  alternate: f => { f.root.stateNode.current = { ...f.root, child: null }; }, noPin: f => f.props.pinnedIds.clear(),
  foreignMember: f => f.props.sessions.push({ ...f.a }), archivedMember: f => { f.a.archived = true; }, incompleteOwner: f => { f.a.profile = null; }
})) {
  test(`Portal reader fails closed for ${name}`, () => {
    const f = portal();
    change(f);
    assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, source), null);
  });
}

test('bounded read rejects unsupported scope, classic sidebar and exhausted budget', () => {
  const f = portal();
  assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, source, 2), null);
  assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, { ...source, connectionId: 'other' }), null);
  f.sidebar.matches = () => false;
  assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, source), null);
});

test('only a native row menu in the committed grouped subtree may mask its own sidebar', () => {
  const f = portal(), query = f.sidebar.querySelectorAll;
  const menu = { isConnected: true, getClientRects: () => [{}], matches: selector => selector.includes('dropdown-menu-content') };
  const groups = {};
  const section = f.agents.return.child;
  const groupFiber = groups.__reactFiber$fixture = { stateNode: groups, return: section };
  section.child.sibling = groupFiber;
  f.sidebar.querySelectorAll = selector => selector.includes('data-bsp-root') ? [groups] : query(selector);
  f.parent.matches = selector => selector === '[aria-hidden="true"]' || selector === '[data-aria-hidden="true"]';
  f.dom.body = { querySelector: () => menu, style: { pointerEvents: 'none' } };
  f.dom.defaultView.getComputedStyle = () => ({ pointerEvents: 'none' });
  assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, source), null, 'unrelated menu cannot rescue an inaccessible sidebar');
  groupFiber.child = { stateNode: menu, return: groupFiber };
  assert.ok(plugin.readPortalPinnedSnapshot(f.sidebar, source));
  f.parent.matches = selector => selector.includes('[inert]');
  assert.equal(plugin.readPortalPinnedSnapshot(f.sidebar, source), null, 'route cover always wins');
});

test('Escape may return focus to a live trigger without reviving an old source or covered view', () => {
  const f = portal(), calls = [];
  f.sidebar.focus = options => calls.push(options.preventScroll);
  assert.equal(plugin.restorePinnedMenuFocus(f.sidebar, true, source, source), true);
  assert.deepEqual(calls, [true]);
  assert.equal(plugin.restorePinnedMenuFocus(f.sidebar, false, source, source), false);
  assert.equal(plugin.restorePinnedMenuFocus(f.sidebar, true, source, { ...source, connectionId: 'other' }), false);
  f.sidebar.matches = selector => selector.includes('[inert]');
  assert.equal(plugin.restorePinnedMenuFocus(f.sidebar, true, source, source), false);
  assert.deepEqual(calls, [true]);
});

test('origin reads journal keys only; trusted Enter proves new ID, while stale/restored/special do not', () => {
  const handlers = new Map(), keys = new Set(), timers = new Map();
  const dom = { visibilityState: 'visible', addEventListener: (name, fn) => handlers.set(name, fn), removeEventListener: name => handlers.delete(name),
    defaultView: { getComputedStyle: () => ({}), setTimeout(fn) { timers.set(1, fn); return 1; }, clearTimeout: id => timers.delete(id),
      localStorage: { get length() { return keys.size; }, key: i => [...keys][i], getItem() { throw Error('must not read journal values'); } } } };
  const composer = { isConnected: true, ownerDocument: dom, getClientRects: () => [{}], matches: () => false, contains: () => true };
  const editor = { textContent: 'fixture', closest: selector => selector.startsWith('form') ? composer : editor };
  const state = { owner: source, storedId: 'a' };
  const proof = plugin.createComposerOrigin(dom, () => state, () => source);
  const enter = (extra = {}) => handlers.get('keydown')({ type: 'keydown', key: 'Enter', isTrusted: true, target: editor, ...extra });
  const write = (scope, id) => keys.add('hermes:composer-outbox:v1:' + JSON.stringify([scope, id]));
  const button = { closest: selector => selector.startsWith('form') ? composer : selector.startsWith('.portal-composer-send') ? button : null };
  const click = isTrusted => handlers.get('click')({ type: 'click', isTrusted, target: button });
  composer.querySelector = () => editor;
  try {
    enter(); write('a', 'new');
    assert.equal(proof.take()?.submissionId, 'new');
    assert.equal(proof.present({ submissionId: 'new', storedId: 'a' }), true);
    assert.equal(proof.take(), null);
    enter({ isTrusted: false }); write('a', 'synthetic'); assert.equal(proof.take(), null);
    assert.equal(handlers.has('submit'), false, 'requestSubmit has no trusted activation');
    click(false); write('a', 'synthetic-click'); assert.equal(proof.take(), null);
    click(true); write('a', 'clicked'); assert.equal(proof.take()?.submissionId, 'clicked');
    keys.add('hermes:composer-draft-retry:v1:a');
    enter(); write('a', 'restored'); assert.equal(proof.take(), null);
    keys.delete('hermes:composer-draft-retry:v1:a');
    editor.textContent = '/special'; enter(); write('a', 'slash'); assert.equal(proof.take(), null);
    editor.textContent = 'fixture'; state.storedId = null;
    enter(); write('__new__:draft', 'first'); assert.equal(proof.take()?.submissionId, 'first');
  } finally { proof.dispose(); }
  assert.equal(handlers.size, 0);
  assert.equal(timers.size, 0);
});

async function appendEntry(t, { lateGateway = false, hide, activity, clock = Date } = {}) {
  const committedRank = ['unloaded-first', 'a', 'unloaded-last'];
  const view = portal({ pinIndex: true, rank: committedRank, hide, activity });
  const replies = new Map(), handlers = new Map(), keys = new Set(), pinArgs = [], eventTopics = [];
  const interruptResult = {}, interruptPromise = Promise.resolve(interruptResult);
  let snapshot;
  const f = harness({ pins: committedRank, request: (method, params) => method === 'prompt.submit'
    ? replies.get(params.submission_id).promise : snapshot ?? interruptPromise });
  t.after(f.dispose);
  if (hide) f.state.gatewayProfile = atom('default');
  Object.assign(view.dom, {
    documentElement: { dataset: { shell: 'portal' }, hasAttribute: () => false },
    querySelectorAll: selector => selector.startsWith('.portal-sidebar') ? [view.sidebar] : [],
    addEventListener: (type, handler) => handlers.set(type, handler), removeEventListener: type => handlers.delete(type)
  });
  Object.assign(view.dom.defaultView, {
    setTimeout, clearTimeout, addEventListener: noop, removeEventListener: noop,
    localStorage: { get length() { return keys.size; }, key: i => [...keys][i], getItem: assert.fail }
  });
  const composer = { isConnected: true, ownerDocument: view.dom, getClientRects: () => [{}], matches: () => false, contains: () => true };
  const editor = { textContent: 'fixture', closest: selector => selector.startsWith('form') ? composer : editor };
  const win = { hermesDesktop: { getConnection: assert.fail } };
  const routeRecords = [];
  const p = await evaluatePlugin(f.host, {
    context: vm.createContext({ console, setTimeout, clearTimeout, document: view.dom, window: win, Date: clock,
      MutationObserver: class { observe() {} disconnect() {} takeRecords() { return routeRecords.splice(0); } } }),
    bindings: { '@hermes/plugin-sdk': { host: f.host, TITLEBAR_AREAS: { center: 'titleBar.center' }, COMPOSER_AREAS: { middleware: 'composer.middleware' },
      usePortalShell: () => true, Button: noop, Codicon: noop, DisclosureCaret: noop, Popover: noop, PopoverContent: noop,
      PopoverTrigger: noop, SidebarRowLead: noop, useI18n: noop },
    react: { createElement: (...args) => args, useLayoutEffect: effect => { const off = effect(); if (off) t.after(off); },
      useRef: noop, useState: noop, Component: class {} } }
  });
  f.host.onEvent = topic => { eventTopics.push(topic); return noop; };
  const listeners = new Set(), cursors = new Map();
  f.gateway.getSeqWatermarks = () => Object.fromEntries(cursors);
  f.gateway.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  function emit(event) {
    const previous = cursors.get(event.session_id) ?? 0;
    if (event.seq > previous) cursors.set(event.session_id, event.seq);
    for (const listener of [...listeners]) listener(event);
  }
  t.after(() => assert.equal(listeners.size, 0, 'detached native event handlers'));
  Object.assign(f.gateway, { isDesktopLocal: () => true, connectionGeneration: 1,
    dialTarget: () => ({ mode: 'local', authMode: 'native', profile: 'default', connectionId: 'local', gatewayEndpoint: {
      runtime_protocol: 1, instance_id: 'fixture-native', profile_id: 'fixture-authority', authority_epoch: 1
    } }) });
  const nativePin = f.host.sessions.pin;
  f.host.sessions.pin = function (...args) {
    assert.equal(this, f.host.sessions, 'native SDK receiver');
    pinArgs.push(args);
    Reflect.apply(nativePin, this, args);
    view.nativeRank.set(f.pins.slice());
  };
  const original = f.gateway.request;
  if (lateGateway) f.setGateway(null);
  p.register(f.ctx);
  const contribution = f.contributions.find(c => c.area === 'titleBar.center');
  const rendered = contribution.render();
  if (lateGateway) {
    f.state.gateway.set('open');
    assert.equal(f.host.getGateway(), null);
    f.publishGateway(f.gateway); // No second SDK state notification.
    assert.equal(f.gateway.request, original);
  } else assert.notEqual(f.gateway.request, original, 'real entry mounted its observer');
  const middleware = f.contributions.find(c => c.area === 'composer.middleware').data.handler;
  const interrupt = session_id => {
    const params = Object.freeze({ session_id, hold_queue: true });
    const stopped = f.gateway.request('session.interrupt', params);
    assert.equal(stopped, interruptPromise);
    assert.equal(f.calls.at(-1).receiver, f.gateway);
    assert.deepEqual(f.calls.at(-1).args, ['session.interrupt', params]);
    assert.equal(f.calls.at(-1).args[1], params);
    return stopped;
  };
  const begin = (id, submission, { create, scope = id, runtime = `runtime-${id}`, afterGesture, afterCreate, expectOffer = true, route = {} } = {}) => {
    if (create) f.focus(null, null);
    else f.focus(runtime, id);
    handlers.get('keydown')({ type: 'keydown', key: 'Enter', isTrusted: true, target: editor });
    const journal = scope => 'hermes:composer-outbox:v1:' + JSON.stringify([scope, submission]);
    let key = journal(create ? '__new__:draft' : scope);
    keys.add(key);
    afterGesture?.();
    const draft = { text: 'fixture', attachments: [{ path: 'fixture.png', mime: 'image/png' }] };
    assert.equal(middleware(draft), draft);
    return () => {
      if (create) {
        // Native create publishes the row, then assigns this outgoing journal.
        view.nativeRecents.set([create, ...view.all]);
        keys.delete(key);
        key = journal(id);
        keys.add(key);
        afterCreate?.(runtime);
        f.focus(runtime, id);
      }
      const reply = deferred(); replies.set(submission, reply);
      const params = Object.freeze(frame(submission, { session_id: runtime, attachments: draft.attachments, ...route }));
      const receiver = f.host.getGateway();
      const sent = receiver.request('prompt.submit', params, DEADLINE);
      assert.equal(sent, reply.promise);
      assert.equal(f.calls.at(-1).receiver, receiver);
      assert.deepEqual(f.calls.at(-1).args, ['prompt.submit', params, DEADLINE]);
      assert.equal(f.calls.at(-1).args[1], params);
      if (expectOffer) assert.equal(view.nativeRank.listenerCount(), 1, 'offer bound the full native rank atom');
      return async (extra = {}, { pending = false } = {}) => {
        const ack = { ...receipt(submission, runtime), ...extra };
        reply.resolve(ack);
        assert.equal(await sent, ack);
        keys.delete(key);
        if (!pending) assert.equal(view.nativeRank.listenerCount(), 0);
      };
    };
  };
  const send = (...args) => begin(...args)();
  const select = (profile, id = null) => {
    f.state.profile.set(profile);
    f.focus(id, id, { profile, connectionId: 'local' });
  };
  async function open(method, profile, id, value = opened(profile, id), receiver = f.gateway, extra = {}) {
    const params = Object.freeze(method === 'session.create' ? { profile, cols: 96, source: 'desktop', request_id: `create-${id}`, ...extra }
      : { profile, session_id: id, cols: 96, omit_messages: true, ...(method === 'session.resume' && { source: 'desktop', defer_history: true }) });
    const original = snapshot = Promise.resolve(value);
    const result = f.gateway.request.call(receiver, method, params);
    snapshot = null;
    assert.equal(result, original);
    assert.equal(f.calls.at(-1).receiver, receiver);
    assert.equal(f.calls.at(-1).args[1], params);
    return result;
  }
  return { ...f, view, send, begin, select, open, interrupt, interruptResult, pinArgs, eventTopics, listeners, emit, rendered, committedRank, routeRecords,
    publishRank: ids => { f.pins.splice(0, f.pins.length, ...ids); view.nativeRank.set(ids); } };
}

const optimistic = { id: 'created', profile: 'default', source: 'tui', is_default_profile: true,
  started_at: 1700000000, last_active: 1700000000, is_active: true, ended_at: null, parent_session_id: null,
  message_count: 0, input_tokens: 0, output_tokens: 0, tool_call_count: 0, preview: 'fixture', title: null, model: null, cwd: null };

const identity = profile => profile === 'default' ? 'fixture-authority' : profile === 'demo_a' ? 'opaque-B' : 'opaque-C';
const opened = (profile, id) => ({ session_id: id, stored_session_id: id, authority_epoch: 7,
  info: { profile_name: profile, profile_id: identity(profile), stored_session_id: id } });
const ackFor = (profile, id, sequence = 1) => ({ ref: { session_id: id, profile_id: identity(profile) },
  authority_epoch: profile === 'default' ? 1 : 7, sequence });
const routed = (profile, runtime) => ({ runtime, route: { profile }, expectOffer: false });
const live = (profile, id) => ({ id, profile, source: 'tui', hidden: 0, pinned: false });

test('Portal 1.0.3: first named send on the shared primary lands its draft route and appends on ACK', async t => {
  const f = await appendEntry(t, { hide: [false], lateGateway: true });
  const profile = 'demo_a', id = 'created-B';
  f.select(profile);
  const submit = f.begin(id, 'fresh', { ...routed(profile, id), create: { ...optimistic, id, profile, connection_id: 'local', is_default_profile: false } });
  f.state.gatewayProfile.set(profile); // ensureGatewayAgent can publish shownProfile during create.
  await f.open('session.create', profile, id);
  const accept = submit();
  assert.deepEqual(f.pinArgs, []);
  await accept(ackFor(profile, id));
  assert.deepEqual(f.pinArgs, [[id, true]]);
  assert.deepEqual(f.pins, [...f.committedRank, id]);
  assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
});

for (const [mode, activity, supported] of [
  ['updated', [new Map()], true], ['other ordering', [undefined], true],
  ['unknown activity', [new Set()], false], ['unknown layout', [new Map(), undefined], false]
]) {
  test(`Portal 1.0.8: ${mode} on a shared named first send`, async t => {
    const f = await appendEntry(t, { hide: [false], activity });
    const profile = 'demo_a', id = 'A';
    f.select(profile);
    publishAttachment(f.gateway, profile, id, `replay-${id}`);
    const submit = f.begin(id, 'first', { ...routed(profile, id), create: tileRow(profile, id), expectOffer: false });
    await f.open('session.create', profile, id, tileSnapshot(profile, id));
    const accept = submit();
    await accept({ ...ackFor(profile, id), status: 'queued', execution_generation: null }, { pending: true });
    assert.deepEqual(f.pinArgs, []);
    f.emit(claim(profile, id, 'first'));
    assert.deepEqual(f.pinArgs, supported ? [[id, true]] : []);
    assert.deepEqual(f.pins, supported ? [...f.committedRank, id] : f.committedRank);
    assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
  });
}

test('Portal 1.0.3: shared resume, default, activate, replay and unpin use independent admission domains', async t => {
  const f = await appendEntry(t, { hide: [true] });
  f.view.nativeRecents.set([...f.view.all, live('demo_a', 'B'), live('demo_b', 'C')]);
  const deliver = (profile, id, submission, sequence) => f.send(id, submission, routed(profile, id))(ackFor(profile, id, sequence));
  f.select('demo_a', 'B');
  await f.open('session.resume', 'demo_a', 'B');
  await deliver('demo_a', 'B', 'one', 1);
  assert.deepEqual(f.pinArgs, [['B', true]]);
  f.select('default', 'unpinned');
  await deliver('default', 'unpinned', 'two', 1);
  f.select('demo_b', 'C');
  await f.open('session.resume', 'demo_b', 'C');
  await deliver('demo_b', 'C', 'three', 1);
  f.select('demo_a', 'B');
  await f.open('session.activate', 'demo_a', 'B');
  await deliver('demo_a', 'B', 'pinned', 2);
  assert.deepEqual(f.pins, [...f.committedRank, 'B', 'unpinned', 'C']);
  assert.equal(f.pinArgs.length, 3);
  f.publishRank(f.pins.filter(id => id !== 'B'));
  await deliver('demo_a', 'B', 'old-seq', 1);
  await deliver('demo_a', 'B', 'pinned', 3);
  assert.equal(f.pinArgs.length, 3);
  await deliver('demo_a', 'B', 'again', 4);
  assert.deepEqual(f.pinArgs, [['B', true], ['unpinned', true], ['C', true], ['B', true]]);
  assert.deepEqual(f.pins, [...f.committedRank, 'unpinned', 'C', 'B']);
});

// openNewSessionTile: the shown route has landed, the old main chat still
// owns focus. The new tab has only a stub until listTileSessionRow runs.
const tileSnapshot = (profile, id) => ({ ...opened(profile, id), message_count: 0, running: false, pending: [],
  execution_generation: 0, last_sequence: 0, replay_epoch: `replay-${id}`,
  authority_epoch: profile === 'default' ? 1 : 7 });
const tileRow = (profile, id) => ({ ...optimistic, id, profile, connection_id: 'local', is_default_profile: profile === 'default' });
const tileSend = (profile, id) => ({ ...routed(profile, id), route: profile === 'default' ? {} : { profile } });
async function precreate(f, profile, id, value = tileSnapshot(profile, id), extra) {
  f.state.gatewayProfile.set(profile);
  await f.open('session.create', profile, id, value, f.gateway, extra);
  f.select(profile, id);
}
function listAndSend(f, profile, id, submission, row = tileRow(profile, id), options = {}) {
  const submit = f.begin(id, submission, { ...tileSend(profile, id), ...options });
  f.view.nativeRecents.set([row, ...f.view.nativeRecents.get().filter(r => r.id !== id)]);
  return submit();
}

for (const [profile, id, detail] of [['default', 'B', false], ['demo_b', 'C', false], ['demo_b', 'C', true]]) {
  test(`Portal tile: A draft then ${id} + before Enter, ${detail ? 'detail' : 'optimistic'} at ACK`, async t => {
    const f = await appendEntry(t, { hide: [false] });
    f.select('demo_a');
    const submit = f.begin('A', 'first', { ...routed('demo_a', 'A'), create: tileRow('demo_a', 'A') });
    f.state.gatewayProfile.set('demo_a');
    await f.open('session.create', 'demo_a', 'A');
    await submit()(ackFor('demo_a', 'A'));
    assert.deepEqual(f.pinArgs, [['A', true]]);
    publishAttachment(f.gateway, profile, id, `replay-${id}`);
    await precreate(f, profile, id);
    assert.deepEqual(f.pinArgs, [['A', true]], 'open is not admission');
    const accept = listAndSend(f, profile, id, 'tile');
    assert.deepEqual(f.pinArgs, [['A', true]], 'submit is not admission');
    if (detail) f.view.nativeRecents.set([{ ...tileRow(profile, id), source: 'local', hidden: 0, archived: 0, pinned: 0 }]);
    f.emit(claim(profile, id, 'tile'));
    await accept({ ...ackFor(profile, id), status: 'queued' });
    assert.deepEqual(f.pinArgs, [['A', true], [id, true]]);
    assert.deepEqual(f.pins, [...f.committedRank, 'A', id]);
    assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit', 'session.create', 'prompt.submit']);
  });
}

for (const [profile, id] of [['default', 'B'], ['demo_b', 'C']]) {
  for (const gap of ['restored', 'late', 'removed', 'conflict', 'switched', 'redial', 'cancelled', 'pinned']) {
    test(`Portal tile: pre-ACK gap ${id} / ${gap}`, async t => {
      const f = await appendEntry(t, { hide: [false] });
      f.select('demo_a', 'A');
      if (gap !== 'late') publishAttachment(f.gateway, profile, id, `replay-${id}`);
      await precreate(f, profile, id);
      const accept = listAndSend(f, profile, id, 'first', tileRow(profile, id), { expectOffer: true });
      const detail = { ...tileRow(profile, id), source: 'local', hidden: 0, archived: 0, pinned: 0 };
      const { nativeRecents, removed } = f.view;
      nativeRecents.set([]);
      assert.deepEqual(f.pinArgs, [], 'no write on disappearance');
      if (gap === 'removed') { removed.add(id); nativeRecents.set([]); removed.delete(id); }
      if (gap === 'conflict') nativeRecents.set([detail, { ...live('demo_a', 'other'), _lineage_ids: [id] }]);
      if (gap === 'switched') { f.select('demo_a', 'A'); f.select(profile, id); }
      if (gap === 'redial') { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); }
      if (gap === 'cancelled') await f.gateway.request('prompt.cancel', { profile, session_id: id, admission_id: 'admission-first' });
      if (gap === 'pinned') f.publishRank([id, ...f.committedRank]);
      if (gap !== 'late') nativeRecents.set([detail]);
      f.emit(claim(profile, id, 'first'));
      assert.deepEqual(f.pinArgs, [], 'republication is not admission');
      await accept({ ...ackFor(profile, id), status: 'queued' });
      const expected = gap === 'restored' ? [[id, true]] : [];
      assert.deepEqual(f.pinArgs, expected, 'only the original ACK can append');
      nativeRecents.set([{ ...detail }]);
      assert.deepEqual(f.pinArgs, expected, 'never catch up after ACK');
      if (gap === 'restored') assert.deepEqual(f.pins, [...f.committedRank, id]);
    });
  }
}

for (const [pinned, hidden, expected] of [[0, 0, 1], [1, 0, 0], [true, 0, 0], ['0', 0, 0], [0, '0', 0], [0, undefined, 0]]) {
  test(`Portal tile: detail pinned=${JSON.stringify(pinned)} hidden=${JSON.stringify(hidden)}`, async t => {
    const f = await appendEntry(t, { hide: [false] });
    f.view.nativeRecents.set([{ id: 'B', connection_id: 'local', profile: 'default', source: 'local', archived: 0, pinned,
      ...(hidden !== undefined && { hidden }) }]);
    await f.send('B', 'detail', tileSend('default', 'B'))(ackFor('default', 'B'));
    assert.equal(f.pinArgs.length, expected);
  });
}

for (const [reason, change] of Object.entries({
  'missing create': () => ({ skip: true }),
  'different owner': s => ({ value: { ...s, info: { ...s.info, profile_name: 'demo_a' } } }),
  'launch masquerading as child': s => ({ value: { ...s, info: { ...s.info, profile_id: identity('default') } } }),
  'different info stored id': s => ({ value: { ...s, info: { ...s.info, stored_session_id: 'other' } } }),
  'existing history': s => ({ value: { ...s, message_count: 1 } }),
  'already running': s => ({ value: { ...s, running: true } }),
  'pending': s => ({ value: { ...s, pending: [{}] } }),
  'hidden create': () => ({ extra: { hidden: true } }),
  'no request identity': () => ({ extra: { request_id: undefined } }),
  'wrong shown route': () => ({ extra: { profile: 'demo_a' } }),
  'missing request owner': () => ({ options: { route: {} } }),
  'missing journal match': () => ({ options: { scope: 'other' } }),
  'background': () => ({ options: { route: { profile: 'demo_b', display_kind: 'hidden' } } }),
  'failed send': () => ({ ack: { status: 'rejected' } }),
  'ACK epoch': () => ({ ack: { authority_epoch: 8 } }),
  'ACK identity': () => ({ ack: { ref: { profile_id: 'another', session_id: 'C' } } }),
  'prior optimistic row': () => ({ before: f => f.view.nativeRecents.set([tileRow('demo_b', 'C')]) }),
  'prior pinned detail replaced by stale optimistic': () => ({ before: f => f.view.nativeRecents.set([{ ...tileRow('demo_b', 'C'), hidden: 0, pinned: 1 }]) }),
  'no local stamp': () => ({ row: { connection_id: undefined } }),
  'remote stamp': () => ({ row: { connection_id: 'remote' } }),
  'provisional': () => ({ row: { provisional: true } }),
  'stale optimistic history': () => ({ row: { message_count: 8 } }),
  'row not live at ACK': () => ({ after: f => f.view.nativeRecents.set([]) }),
  'lost explicit stamp': () => ({ after: f => f.view.nativeRecents.set([{ ...live('demo_b', 'C'), pinned: 0 }]) }),
  'other owner alias': () => ({ after: f => f.view.messaging.push({ ...live('default', 'other'), _lineage_ids: ['C'] }) }),
  'rank already present': () => ({ after: f => f.publishRank(['C', ...f.pins]) }),
  'known pinned': () => ({ after: f => f.view.nativeRecents.set([{ ...tileRow('demo_b', 'C'), hidden: 0, pinned: 1 }]) }),
  'unknown detail': () => ({ after: f => f.view.nativeRecents.set([{ ...tileRow('demo_b', 'C'), pinned: 0 }]) }),
  'unsolicited pre-send close': () => ({ before: f => f.gateway.request('session.close', { profile: 'demo_b', session_id: 'C' }) }),
  'closed before ACK': () => ({ after: f => f.gateway.request('session.close', { profile: 'demo_b', session_id: 'C' }) }),
  'reconnect': () => ({ before: f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); } }),
  'redial': () => ({ after: f => f.gateway.connectionGeneration++ }),
  'Stop': () => ({ after: f => f.gateway.request('session.interrupt', { profile: 'demo_b', session_id: 'C', hold_queue: true }) }),
  'profile detour': () => ({ before: f => { f.select('demo_a', 'A'); f.select('demo_b', 'C'); } }),
  'same profile detour': () => ({ before: f => { f.focus('else', 'else'); f.focus('C', 'C'); } }),
  'owner loss': () => ({ before: f => { f.state.focusedSessionOwner.set(null); f.select('demo_b', 'C'); } }),
  'late ACK after detour': () => ({ after: f => { f.select('demo_a', 'A'); f.select('demo_b', 'C'); } }),
  'runtime loss before ACK': () => ({ after: f => { f.state.focusedSessionId.set(null); f.state.focusedSessionId.set('C'); } }),
  'expired': () => ({ expire: true })
})) {
  test(`Portal tile: no speculative first send on ${reason}`, async t => {
    let now = 100;
    const f = await appendEntry(t, { hide: [false], clock: { now: () => now } });
    const options = change(tileSnapshot('demo_b', 'C'));
    f.select('demo_a', 'A');
    if (options.skip) f.select('demo_b', 'C');
    else await precreate(f, 'demo_b', 'C', options.value, options.extra);
    if (options.expire) now += 120001;
    await options.before?.(f);
    const accept = listAndSend(f, 'demo_b', 'C', 'tile', { ...tileRow('demo_b', 'C'), ...options.row }, options.options);
    await options.after?.(f);
    await accept({ ...ackFor('demo_b', 'C'), ...options.ack });
    f.view.nativeRecents.set([{ ...live('demo_b', 'C'), connection_id: 'local' }]);
    assert.deepEqual(f.pinArgs, []);
  });
}

test('Portal tile: confirmed detail can arrive before middleware without an optimistic exemption', async t => {
  const f = await appendEntry(t, { hide: [false] });
  await precreate(f, 'demo_b', 'C');
  f.view.nativeRecents.set([{ ...live('demo_b', 'C'), connection_id: 'local', source: 'local', pinned: 0, archived: 0 }]);
  await f.send('C', 'ordinary', routed('demo_b', 'C'))(ackFor('demo_b', 'C'));
  assert.deepEqual(f.pinArgs, [['C', true]]);
});

test('Portal tile: expired between offer and ACK cannot pin an optimistic tab', async t => {
  let now = 1;
  const f = await appendEntry(t, { hide: [false], clock: { now: () => now } });
  await precreate(f, 'default', 'B');
  const accept = listAndSend(f, 'default', 'B', 'one');
  now += 120001;
  await accept(ackFor('default', 'B'));
  assert.deepEqual(f.pinArgs, []);
});

test('Portal tile: a first offer cannot grant a later send optimistic evidence or replay after unpin', async t => {
  const f = await appendEntry(t, { hide: [false] });
  await precreate(f, 'demo_b', 'C');
  assert.deepEqual(f.pinArgs, []);
  await listAndSend(f, 'demo_b', 'C', 'tile')(ackFor('demo_b', 'C'));
  assert.deepEqual(f.pinArgs, [['C', true]]);
  f.publishRank(f.committedRank);
  await f.send('C', 'another', routed('demo_b', 'C'))(ackFor('demo_b', 'C', 2));
  f.view.nativeRecents.set([{ ...live('demo_b', 'C'), connection_id: 'local' }]);
  await f.send('C', 'tile', routed('demo_b', 'C'))(ackFor('demo_b', 'C', 3));
  assert.equal(f.pinArgs.length, 1);
  await f.send('C', 'fresh', routed('demo_b', 'C'))(ackFor('demo_b', 'C', 4));
  assert.deepEqual(f.pinArgs, [['C', true], ['C', true]]);
});

for (const reason of ['late', 'overlap', 'wrong launch id', 'wrong launch epoch', 'replayed create', 'close', 'no create']) {
  test(`Portal tile: implicit primary offer refuses ${reason}`, async t => {
    const f = await appendEntry(t, { hide: [false] });
    f.select('demo_a', 'A');
    const value = tileSnapshot('default', 'B');
    if (reason === 'wrong launch id') value.info.profile_id = 'opaque-C';
    if (reason === 'wrong launch epoch') value.authority_epoch++;
    if (reason === 'late' || reason === 'overlap') {
      const old = deferred();
      const first = f.open('session.create', 'default', 'B', old.promise);
      if (reason === 'overlap') await f.open('session.create', 'default', 'D', tileSnapshot('default', 'D'));
      f.select('default', 'B');
      old.resolve(value); await first;
    } else if (reason === 'no create') f.select('default', 'B');
    else {
      if (reason === 'replayed create') await f.open('session.create', 'default', 'B', value);
      await precreate(f, 'default', 'B', value);
    }
    const accept = listAndSend(f, 'default', 'B', 'tile');
    if (reason === 'close') await f.gateway.request('session.close', { session_id: 'B' });
    await accept(ackFor('default', 'B'));
    assert.deepEqual(f.pinArgs, []);
  });
}

// HermesGateway.snapshotRoute + adoptAttachedSnapshot. A click on an open
// main/tile calls focusOpenSession, not necessarily resume/activate.
function publishAttachment(gateway, profile, id, epoch) {
  const key = JSON.stringify([profile, id]);
  Object.assign(gateway, {
    attached: new Set([key]), sessionProfiles: new Map([[id, new Set([profile])]]),
    profileAliases: new Map([[JSON.stringify([identity(profile), id]), profile], [key, profile]]),
    replayProfiles: new Map([[epoch, { profile, sessionId: id }]])
  });
}
function claim(profile, id, submission, changes = {}) {
  return { type: 'message.start', profile, session_id: id, replay_epoch: `replay-${id}`, seq: 5,
    authority_epoch: ackFor(profile, id).authority_epoch, execution_generation: 1, admission_id: `admission-${submission}`,
    get payload() { assert.fail('never inspect the event body'); }, ...changes };
}

async function overnightTab(t, scenario) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const f = await appendEntry(t, { hide: [false], activity: [new Map()] });
  const profile = 'demo_b', id = 'C';
  f.select('demo_a', 'main');
  const attach = () => publishAttachment(f.gateway, profile, id, 'replay-C');
  attach();
  await precreate(f, profile, id);
  t.mock.timers.tick(12 * 60 * 60 * 1000);
  const detail = { ...tileRow(profile, id), source: 'local', hidden: 0, archived: 0, pinned: 0 };
  const restore = () => f.view.nativeRecents.set([detail]);
  if (scenario === 'listed before Enter') restore();
  const submit = f.begin(id, 'morning', tileSend(profile, id));
  if (scenario === 'optimistic at submit') f.view.nativeRecents.set([tileRow(profile, id)]);
  const accept = submit();
  await accept({ ...ackFor(profile, id), status: 'queued', execution_generation: null }, { pending: true });
  assert.deepEqual(f.pinArgs, [], 'queued alone cannot append');
  return { ...f, attach, detail, restore, start: () => f.emit(claim(profile, id, 'morning')) };
}

for (const scenario of ['absent at submit', 'optimistic at submit', 'listed before Enter']) {
  test(`Portal overnight tab: ${scenario}`, async t => {
    const f = await overnightTab(t, scenario);
    t.mock.timers.tick(61);
    f.start();
    if (scenario !== 'listed before Enter') {
      assert.deepEqual(f.pinArgs, [], 'execution alone cannot substitute for detail');
      t.mock.timers.tick(2510);
      f.restore();
    }
    assert.equal(f.pinArgs.length, 1);
    f.restore(); f.start();
    assert.deepEqual(f.pinArgs, [['C', true]]);
    assert.deepEqual(f.pins, [...f.committedRank, 'C']);
    assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
  });
}

for (const reason of ['late attachment', 'rebound before Enter', 'missing alias', 'nonempty create',
  'expired after Enter', 'expired in flight', 'rebound before ACK', 'wrong receipt', 'started']) {
  test(`Portal overnight tab: listed at started ACK / ${reason}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const f = await appendEntry(t, { hide: [false] });
    f.select('demo_a', 'main');
    const attach = () => publishAttachment(f.gateway, 'demo_b', 'C', 'replay-C');
    if (reason !== 'late attachment') attach();
    const value = tileSnapshot('demo_b', 'C');
    if (reason === 'nonempty create') value.message_count = 1;
    await precreate(f, 'demo_b', 'C', value);
    if (!reason.startsWith('expired')) t.mock.timers.tick(120_000);
    if (reason === 'late attachment' || reason === 'rebound before Enter') attach();
    if (reason === 'missing alias') f.gateway.profileAliases.delete(JSON.stringify([identity('demo_b'), 'C']));
    const detail = { ...tileRow('demo_b', 'C'), source: 'local', hidden: 0, pinned: 0, archived: 0 };
    f.view.nativeRecents.set([detail]);
    const accept = f.send('C', 'morning', { ...tileSend('demo_b', 'C'),
      afterGesture() { if (reason === 'expired after Enter') t.mock.timers.setTime(Date.now() + 120_000); } });
    if (reason === 'expired in flight') t.mock.timers.tick(120_000);
    if (reason === 'rebound before ACK') attach();
    await accept({ ...ackFor('demo_b', 'C'), submission_id: reason === 'wrong receipt' ? 'old' : 'morning' });
    f.view.nativeRecents.set([detail]);
    assert.deepEqual(f.pinArgs, reason === 'started' ? [['C', true]] : []);
  });
}

for (const [reason, invalidate] of Object.entries({
  'manual unpin': f => { f.publishRank([...f.pins, 'C']); f.publishRank(f.committedRank); },
  'cancel': f => f.gateway.request('prompt.cancel', { profile: 'demo_b', session_id: 'C', admission_id: 'admission-morning' }),
  'rebound': f => f.attach(),
  'redial': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); f.attach(); },
  'focus detour': f => { f.select('demo_a', 'main'); f.select('demo_b', 'C'); },
  'alias conflict': f => f.view.nativeRecents.set([f.detail, { ...live('default', 'X'), _lineage_ids: ['C'] }]),
  'implicit local': f => f.view.nativeRecents.set([{ ...f.detail, connection_id: undefined }]),
  'wrong admission': f => f.emit(claim('demo_b', 'C', 'old')),
  'start at 2s': (f, t) => t.mock.timers.tick(2000),
  'row at 15s': (f, t) => { t.mock.timers.tick(1500); f.start(); t.mock.timers.tick(13_500); }
})) {
  test(`Portal overnight tab: cannot revive after ${reason}`, async t => {
    const f = await overnightTab(t, 'optimistic at submit');
    await invalidate(f, t);
    f.start(); f.restore(); f.restore();
    assert.deepEqual(f.pinArgs, []);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
  });
}

test('Portal overnight tab: manual unpin blocks replay but allows an independent send', async t => {
  const f = await overnightTab(t, 'listed before Enter');
  f.start();
  assert.deepEqual(f.pinArgs, [['C', true]]);
  f.publishRank(f.committedRank);
  f.restore(); f.start();
  await f.send('C', 'morning', tileSend('demo_b', 'C'))(ackFor('demo_b', 'C', 2));
  assert.deepEqual(f.pinArgs, [['C', true]]);
  await f.send('C', 'fresh', tileSend('demo_b', 'C'))(ackFor('demo_b', 'C', 3));
  assert.deepEqual(f.pinArgs, [['C', true], ['C', true]]);
});

async function queuedOffer(t, id, { beforeOffer, noListener = false, attached = true, gapAtSubmit = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const f = await appendEntry(t, { hide: [false] });
  const profile = { A: 'demo_a', B: 'default', C: 'demo_b', D: 'default' }[id];
  const sample = changes => f.emit(claim(profile, id, 'first', changes));
  const attach = () => publishAttachment(f.gateway, profile, id, `replay-${id}`);
  if (noListener) delete f.gateway.onEvent;
  if (attached) attach();
  let offer;
  if (id === 'A' || id === 'D') {
    f.select(profile);
    offer = f.begin(id, 'first', { ...tileSend(profile, id), create: tileRow(profile, id), expectOffer: true });
    f.state.gatewayProfile.set(profile);
    await f.open('session.create', profile, id, tileSnapshot(profile, id));
  } else {
    f.select('demo_a', 'main');
    await precreate(f, profile, id);
    offer = () => {
      if (!gapAtSubmit) return listAndSend(f, profile, id, 'first', tileRow(profile, id), { expectOffer: true });
      const submit = f.begin(id, 'first', { ...tileSend(profile, id), expectOffer: false });
      f.view.nativeRecents.set([tileRow(profile, id)]);
      f.view.nativeRecents.set([]); // The page overtakes listTileSessionRow before the routed request.
      return submit();
    };
  }
  beforeOffer?.(sample);
  const accept = offer();
  const ack = changes => accept({ ...ackFor(profile, id), status: 'queued', execution_generation: null, ...changes }, { pending: true });
  const detail = { ...tileRow(profile, id), source: 'local', hidden: 0, archived: 0, pinned: 0 };
  return { ...f, profile, sample, ack, attach, detail, restore: () => f.view.nativeRecents.set([detail]) };
}

for (const scenario of ['detail', 'optimistic', 'rebound']) {
  test(`Portal top tab: ${scenario} returns before a started receipt after a submit gap`, async t => {
    const f = await queuedOffer(t, 'C', { gapAtSubmit: true });
    if (scenario === 'optimistic') f.view.nativeRecents.set([tileRow(f.profile, 'C')]);
    else f.restore();
    if (scenario === 'rebound') f.attach();
    await f.ack({ status: 'started', execution_generation: 1 });
    assert.deepEqual(f.pinArgs, scenario === 'detail' ? [['C', true]] : []);
  });
}

for (const scenario of ['detail', 'optimistic', 'pin then unpin', 'switch', 'cancel', 'lost binding', 'foreign', 'expired']) {
  test(`Portal top tab: row missing at submit, then ${scenario}`, async t => {
    const f = await queuedOffer(t, 'C', { gapAtSubmit: true });
    await f.ack(); f.sample();
    assert.deepEqual(f.pinArgs, []);
    t.mock.timers.tick(2510);
    if (scenario === 'optimistic') f.view.nativeRecents.set([tileRow(f.profile, 'C')]);
    if (scenario === 'pin then unpin') { f.publishRank([...f.pins, 'C']); f.publishRank(f.committedRank); }
    if (scenario === 'switch') { f.select('default', 'B'); f.select(f.profile, 'C'); }
    if (scenario === 'cancel') await f.gateway.request('prompt.cancel', { session_id: 'C', profile: f.profile, admission_id: 'admission-first' });
    if (scenario === 'lost binding') f.attach();
    if (scenario === 'foreign') f.view.nativeRecents.set([{ ...f.detail, profile: 'default' }]);
    if (scenario === 'expired') t.mock.timers.tick(15_000 - 2510);
    f.restore(); f.restore();
    assert.deepEqual(f.pinArgs, scenario === 'detail' ? [['C', true]] : []);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
  });
}

for (const id of ['A', 'B', 'C', 'D']) {
  test(`queued claim: ${id} waits on the optimistic row until its own execution starts`, async t => {
    const f = await queuedOffer(t, id);
    await f.ack();
    assert.deepEqual(f.pinArgs, [], 'queued still precedes the generation increment');
    assert.equal(f.listeners.size, 1);
    f.sample();
    assert.deepEqual(f.pinArgs, [[id, true]]);
    assert.equal(f.listeners.size, 0);
    f.sample(); f.restore(); t.mock.timers.tick(2000);
    assert.deepEqual(f.pinArgs, [[id, true]]);
    assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
  });
}

test('Ctrl+N: named draft starts at ACK + 61ms but its row returns at +2510ms', async t => {
  const f = await queuedOffer(t, 'A');
  f.view.nativeRecents.set([]);
  await f.ack();
  t.mock.timers.tick(61);
  f.sample();
  assert.deepEqual(f.pinArgs, []);
  t.mock.timers.tick(2510 - 61);
  f.restore(); f.restore();
  assert.deepEqual(f.pinArgs, [['A', true]]);
  assert.deepEqual(f.pins, [...f.committedRank, 'A']);
  assert.equal(f.view.nativeRank.listenerCount(), 0);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
});

for (const confirmedBy of ['started receipt', 'start before ACK']) {
  test(`create gap: ${confirmedBy} permits a late row without another start`, async t => {
    const started = confirmedBy === 'started receipt';
    const f = await queuedOffer(t, 'A', { noListener: started });
    f.view.nativeRecents.set([]);
    if (!started) f.sample();
    await f.ack(started ? { status: 'started', execution_generation: 1 } : {});
    t.mock.timers.tick(14_999);
    assert.deepEqual(f.pinArgs, []);
    f.restore();
    assert.deepEqual(f.pinArgs, [['A', true]]);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
  });
}

test('queued claim: late timer cannot promote a start at 2s into the 15s row window', async t => {
  const f = await queuedOffer(t, 'A');
  f.view.nativeRecents.set([]);
  await f.ack();
  t.mock.timers.setTime(Date.now() + 2000);
  f.sample(); f.restore();
  assert.deepEqual(f.pinArgs, []);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.view.nativeRank.listenerCount(), 0);
});

for (const first of ['start', 'row']) {
  const deadline = first === 'start' ? 15_000 : 2_000;
  for (const elapsed of [deadline - 1, deadline]) {
    test(`queued claim: ${first} first, second gate at ACK + ${elapsed}ms`, async t => {
      const f = await queuedOffer(t, 'C');
      f.view.nativeRecents.set([]);
      await f.ack();
      t.mock.timers.tick(1500);
      const [one, two] = first === 'row' ? [f.restore, f.sample] : [f.sample, f.restore];
      one(); one();
      assert.deepEqual(f.pinArgs, []);
      t.mock.timers.tick(elapsed - 1500);
      two(); two();
      assert.deepEqual(f.pinArgs, elapsed < deadline ? [['C', true]] : []);
      assert.equal(f.listeners.size, 0);
      assert.equal(f.view.nativeRank.listenerCount(), 0);
    });
  }
}

for (const [reason, changes] of Object.entries({
  replay: { replayed: true }, 'background reply': { type: 'message.complete' }, 'other session': { session_id: 'B' },
  'other owner': { profile: 'default' }, 'missing owner': { profile: undefined }, 'wrong replay epoch': { replay_epoch: 'old' },
  'other authority': { authority_epoch: 6 }, 'wrong admission': { admission_id: 'old' }, 'no admission': { admission_id: null },
  'no generation': { execution_generation: undefined }, 'generation zero': { execution_generation: 0 },
  'string generation': { execution_generation: '1' }, 'no seq': { seq: undefined }, 'stale cursor': { seq: 0 }
})) {
  test(`queued claim: no release on ${reason}`, async t => {
    const f = await queuedOffer(t, 'A');
    await f.ack();
    f.sample(changes); f.restore();
    t.mock.timers.tick(2000);
    assert.equal(f.listeners.size, 0);
    f.sample({ seq: 6 });
    assert.deepEqual(f.pinArgs, []);
  });
}

for (const reason of ['current', 'wrong ACK', 'unaccepted', 'expired', 'pre-offer replay', 'optimistic after gap']) {
  test(`queued claim: start before ACK / ${reason}`, async t => {
    const f = await queuedOffer(t, 'B', { beforeOffer: reason === 'pre-offer replay' ? sample => sample() : null });
    f.sample();
    if (reason === 'optimistic after gap') {
      f.view.nativeRecents.set([]); f.view.nativeRecents.set([tileRow('default', 'B')]);
    }
    if (reason === 'expired') { t.mock.timers.tick(2000); f.sample({ seq: 6 }); }
    assert.deepEqual(f.pinArgs, []);
    await f.ack(reason === 'wrong ACK' ? { admission_id: 'old' } : reason === 'unaccepted' ? { status: 'failed' } : {});
    t.mock.timers.tick(2000);
    assert.deepEqual(f.pinArgs, reason === 'current' ? [['B', true]] : []);
    assert.equal(f.listeners.size, 0);
  });
}

for (const [reason, change] of Object.entries({
  'Stop': f => f.gateway.request('session.interrupt', { session_id: 'A', profile: 'demo_a', hold_queue: true }),
  'cancel': f => f.gateway.request('prompt.cancel', { session_id: 'A', profile: 'demo_a', admission_id: 'admission-first' }),
  'rebound': f => f.attach(), 'redial': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  'switched': f => { f.select('default', 'B'); f.select('demo_a', 'A'); }, 'disposed': f => f.dispose(),
  'pin then unpin': f => { f.publishRank([...f.pins, 'A']); f.publishRank(f.committedRank); },
  'ambiguous': f => f.view.nativeRecents.set([f.detail, { ...live('default', 'X'), _lineage_ids: ['A'] }]),
  'stale optimistic': f => f.view.nativeRecents.set([{ ...tileRow('demo_a', 'A'), message_count: 3 }]),
  'contradictory claim': f => { f.view.nativeRecents.set([]); f.sample(); f.sample({ seq: 6, execution_generation: 2 }); }
})) {
  test(`queued claim: cannot survive ${reason}`, async t => {
    const f = await queuedOffer(t, 'A');
    await f.ack();
    await change(f);
    f.sample(); f.restore();
    assert.equal(f.listeners.size, 0);
    assert.deepEqual(f.pinArgs, []);
  });
}

test('queued claim: a listed pin at ACK disposes immediately, unpin cannot revive it', async t => {
  const f = await queuedOffer(t, 'A');
  f.view.nativeRecents.set([{ ...f.detail, pinned: 1 }]);
  f.publishRank([...f.pins, 'A']);
  await f.ack();
  assert.equal(f.listeners.size, 0);
  f.select('default', 'B'); f.select('demo_a', 'A');
  f.publishRank(f.committedRank); f.restore(); f.sample();
  assert.deepEqual(f.pinArgs, []);
  await f.send('A', 'new', routed('demo_a', 'A'))({ ...ackFor('demo_a', 'A', 2), status: 'queued' });
  assert.deepEqual(f.pinArgs, [['A', true]]);
});

test('queued claim: a queued start cannot borrow a listed capture for a later optimistic row', async t => {
  const f = await queuedOffer(t, 'A');
  f.restore();
  await f.ack();
  f.view.nativeRecents.set([tileRow('demo_a', 'A')]);
  f.sample();
  assert.deepEqual(f.pinArgs, []);
});

for (const status of ['started', 'queued']) {
  test(`queued claim: ${status} without event support`, async t => {
    const f = await queuedOffer(t, 'D', { noListener: true });
    await f.ack({ status, execution_generation: status === 'started' ? 1 : null });
    assert.deepEqual(f.pinArgs, status === 'started' ? [['D', true]] : []);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
  });
}

// Mirror the real missing-at-ACK gap: the optimistic recents entry is
// displaced by a page, then the native detail producer restores it.
async function createGap(t, id, { attached = true, replaceBeforeAck = false, beforeGap } = {}) {
  const f = await queuedOffer(t, id, { attached });
  beforeGap?.(f);
  f.view.nativeRecents.set([]);
  if (replaceBeforeAck) f.attach();
  await f.ack();
  f.sample();
  assert.deepEqual(f.pinArgs, [], 'no row at acceptance');
  return f;
}

for (const id of ['A', 'B', 'C', 'D']) {
  test(`create gap: ${id} appends once on the first verified publication before 15s`, async t => {
    const f = await createGap(t, id);
    t.mock.timers.tick(14_500);
    f.view.nativeRecents.set([]);
    f.publishRank([...f.committedRank, 'other']);
    t.mock.timers.tick(499);
    assert.deepEqual(f.pinArgs, []);
    f.restore();
    assert.deepEqual(f.pinArgs, [[id, true]]);
    assert.deepEqual(f.pins, [...f.committedRank, 'other', id]);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
    f.restore(); t.mock.timers.tick(2000);
    assert.equal(f.pinArgs.length, 1);
    assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit']);
  });
  test(`create gap: ${id} original ACK deadline is fixed and timeout only retires`, async t => {
    const f = await createGap(t, id);
    t.mock.timers.tick(14_999);
    f.view.nativeRecents.set([]);
    assert.equal(f.view.nativeRank.listenerCount(), 1);
    t.mock.timers.tick(1);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
    f.restore();
    assert.deepEqual(f.pinArgs, []);
  });
}

for (const [name, change] of Object.entries({
  'pin then manual unpin': f => { f.publishRank(['A', ...f.pins]); f.publishRank(f.committedRank); },
  'known pinned row': f => f.view.nativeRecents.set([{ ...f.detail, pinned: 1 }]),
  'invalid rank': f => f.view.nativeRank.set(['duplicate', 'duplicate']),
  'unknown row': f => f.view.nativeRecents.set([{ id: 'A', profile: 'demo_a', pinned: false }]),
  'foreign row': f => f.view.nativeRecents.set([{ ...f.detail, connection_id: 'remote' }]),
  'removed then restored': f => { f.view.removed.add('A'); f.view.nativeRecents.set([]); f.view.removed.delete('A'); },
  'conflict': f => f.view.nativeRecents.set([f.detail, { ...live('default', 'other'), _lineage_ids: ['A'] }]),
  'Stop': f => f.gateway.request('session.interrupt', { session_id: 'A', profile: 'demo_a', hold_queue: true }),
  'cancel': f => f.gateway.request('prompt.cancel', { session_id: 'A', profile: 'demo_a', admission_id: 'admission-first' }),
  'closed': f => f.gateway.request('session.close', { session_id: 'A', profile: 'demo_a' }),
  'owner round trip': f => { f.select('default', 'B'); f.select('demo_a', 'A'); },
  'selection round trip': f => { f.state.focusedStoredSessionId.set('other'); f.state.focusedStoredSessionId.set('A'); },
  'runtime round trip': f => { f.state.focusedSessionId.set(null); f.state.focusedSessionId.set('A'); },
  'receiver lost': f => f.publishGateway(null),
  'socket replaced': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  'new dial': f => f.gateway.connectionGeneration++,
  'new attachment': f => f.attach(),
  'lost attachment': f => f.gateway.attached.clear(),
  'ambiguous route': f => f.gateway.sessionProfiles.get('A').add('default'),
  'missing opaque alias': f => f.gateway.profileAliases.delete(JSON.stringify([identity('demo_a'), 'A'])),
  'missing named alias': f => f.gateway.profileAliases.delete(JSON.stringify(['demo_a', 'A'])),
  'changed authority': f => f.open('session.resume', 'demo_a', 'A', { ...opened('demo_a', 'A'), authority_epoch: 8 }),
  'newer acceptance': f => f.send('A', 'second', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 2)),
  'unloaded': f => f.dispose(),
  'covered': f => f.routeRecords.push({ attributeName: 'data-route-covered' })
})) {
  test(`create gap: a waiting first send cannot survive ${name}`, async t => {
    const f = await createGap(t, 'A');
    t.mock.timers.tick(2500);
    assert.equal(f.view.nativeRank.listenerCount(), 1);
    await change(f);
    f.restore();
    assert.equal(f.view.nativeRank.listenerCount(), 0);
    f.publishRank(f.committedRank); f.restore(); t.mock.timers.tick(2001);
    assert.deepEqual(f.pinArgs, []);
  });
}

for (const [name, options] of Object.entries({
  'missing attachment': { attached: false },
  'binding replaced before acceptance': { replaceBeforeAck: true },
  'already pinned then unpinned before ACK': { beforeGap(f) { f.publishRank([...f.pins, 'A']); f.publishRank(f.committedRank); } },
  'rank held a historical alias': { beforeGap(f) {
    f.view.nativeRecents.set([{ ...live('demo_a', 'A'), _lineage_ids: ['old'] }]);
    f.publishRank([...f.pins, 'old']); f.publishRank(f.committedRank);
  } },
  'pinned live row before gap': { beforeGap(f) { f.view.nativeRecents.set([{ ...live('demo_a', 'A'), pinned: true }]); } }
})) {
  test(`create gap: no wait on ${name}`, async t => {
    const f = await createGap(t, 'A', options);
    assert.equal(f.view.nativeRank.listenerCount(), 0);
    f.attach(); f.restore();
    assert.deepEqual(f.pinArgs, []);
  });
}

test('create gap: a manual unpin across a refresh before ACK also wins', async t => {
  const f = await appendEntry(t, { hide: [false] });
  publishAttachment(f.gateway, 'demo_b', 'C', 'replay-C');
  await precreate(f, 'demo_b', 'C', { ...tileSnapshot('demo_b', 'C'), replay_epoch: 'replay-C' });
  const accept = listAndSend(f, 'demo_b', 'C', 'first');
  f.view.nativeRecents.set([]);
  f.publishRank([...f.pins, 'C']); f.publishRank(f.committedRank);
  f.view.nativeRecents.set([{ ...live('demo_b', 'C'), connection_id: 'local' }]);
  await accept(ackFor('demo_b', 'C'));
  assert.deepEqual(f.pinArgs, []);
  await f.send('C', 'new', routed('demo_b', 'C'))(ackFor('demo_b', 'C', 2));
  assert.deepEqual(f.pinArgs, [['C', true]]);
});

test('create gap: a late timer cannot extend the deadline', async t => {
  const f = await createGap(t, 'A');
  t.mock.timers.setTime(Date.now() + 15_000);
  f.restore();
  assert.deepEqual(f.pinArgs, []);
  assert.equal(f.view.nativeRank.listenerCount(), 0);
});

test('create gap: primary draft close cannot be revived by a late row', async t => {
  const f = await createGap(t, 'D');
  await f.gateway.request('session.close', { session_id: 'D' });
  f.restore();
  assert.deepEqual(f.pinArgs, []);
});

test('create gap: returned binding must hold through the final SDK lookup', async t => {
  const f = await createGap(t, 'C');
  const pin = f.host.sessions.pin;
  Object.defineProperty(f.host.sessions, 'pin', { get() { f.attach(); return pin; } });
  f.restore();
  assert.deepEqual(f.pinArgs, []);
});

test('create gap: ordinary shared resume does not inherit the create window', async t => {
  const f = await resumed(t, { skip: true });
  publishAttachment(f.gateway, 'demo_a', 'B', 'replay-B');
  await f.open('session.resume', 'demo_a', 'B', { ...tileSnapshot('demo_a', 'B'), replay_epoch: 'replay-B' });
  const accept = f.send('B', 'ordinary', { ...routed('demo_a', 'B'), expectOffer: true });
  f.view.nativeRecents.set([]);
  await accept(ackFor('demo_a', 'B'));
  f.view.nativeRecents.set([live('demo_a', 'B')]);
  assert.deepEqual(f.pinArgs, []);
});

test('create gap: deferred sibling append remembers only the warm identity for a later independent send', async t => {
  const f = await createGap(t, 'A');
  f.restore();
  assert.deepEqual(f.pinArgs, [['A', true]]);
  f.select('default', 'B'); f.select('demo_a', 'A');
  f.publishRank(f.committedRank);
  await f.send('A', 'first', routed('demo_a', 'A'))(ackFor('demo_a', 'A'));
  assert.equal(f.pinArgs.length, 1);
  await f.send('A', 'new', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 2));
  assert.deepEqual(f.pinArgs, [['A', true], ['A', true]]);
});

for (const [name, invalidate] of Object.entries({
  'still attached': null,
  'closed': f => f.gateway.request('session.close', { session_id: 'A', profile: 'demo_a' }),
  'lost attachment': f => f.gateway.attached.clear(),
  'new attachment': f => publishAttachment(f.gateway, 'demo_a', 'A', 'epoch-A'),
  'ambiguous': f => f.gateway.sessionProfiles.get('A').add('default'),
  'opaque identity lost': f => f.gateway.profileAliases.clear(),
  'redial': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); }
})) {
  test(`Portal tile: return to pinned main without resume, ${name}`, async t => {
    const f = await appendEntry(t, { hide: [false] });
    f.select('demo_a');
    const submit = f.begin('A', 'first', { ...routed('demo_a', 'A'), create: tileRow('demo_a', 'A') });
    f.state.gatewayProfile.set('demo_a');
    publishAttachment(f.gateway, 'demo_a', 'A', 'epoch-A');
    await f.open('session.create', 'demo_a', 'A', { ...opened('demo_a', 'A'), replay_epoch: 'epoch-A' });
    await submit()(ackFor('demo_a', 'A'));
    await precreate(f, 'default', 'B');
    await listAndSend(f, 'default', 'B', 'tile')(ackFor('default', 'B'));
    assert.deepEqual(f.pinArgs, [['A', true], ['B', true]]);
    await invalidate?.(f);
    f.select('demo_a', 'A');
    f.view.nativeRecents.set([{ ...live('demo_a', 'A'), pinned: true }]);
    await f.send('A', 'pinned', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 2));
    assert.equal(f.pinArgs.length, 2);
    f.publishRank([...f.committedRank, 'B']);
    f.view.nativeRecents.set([live('demo_a', 'A')]);
    await f.send('A', 'fresh', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 3));
    assert.deepEqual(f.pins, [...f.committedRank, 'B', ...(invalidate ? [] : ['A'])]);
  });
}

for (const reason of ['accepted', 'cancelled', 'late', 'cached', 'ambiguous', 'closed', 'replaced', 'wrong epoch']) {
  test(`Portal tile: initially native-pinned A returns without resume, ${reason}`, async t => {
    const f = await appendEntry(t, { hide: [false] });
    const row = { ...live('demo_a', 'A'), connection_id: 'local', pinned: true };
    const rank = ['A', ...f.committedRank];
    f.publishRank(rank);
    f.view.nativeRecents.set([row]);
    f.select('demo_a', 'A');
    publishAttachment(f.gateway, 'demo_a', 'A', 'epoch-A');
    await f.open('session.resume', 'demo_a', 'A', { ...opened('demo_a', 'A'), replay_epoch: 'epoch-A' });
    const accept = f.send('A', 'first', { ...routed('demo_a', 'A'), expectOffer: true });
    if (reason === 'cancelled') await f.gateway.request('prompt.cancel', { profile: 'demo_a', session_id: 'A', admission_id: 'admission-first' });
    if (reason === 'late') f.select('default', 'B');
    if (reason === 'cached') f.view.nativeRecents.set([{ id: 'A', profile: 'demo_a', connection_id: 'local', pinned: true }]);
    if (reason === 'ambiguous') f.view.cron.push(live('default', 'A'));
    await accept({ ...ackFor('demo_a', 'A'), ...(reason === 'wrong epoch' && { authority_epoch: 9 }) });
    assert.deepEqual(f.pinArgs, [], 'already pinned: no SDK call');
    assert.deepEqual(f.pins, rank);
    f.select('default', 'B');
    if (reason === 'closed') await f.gateway.request('session.close', { profile: 'demo_a', session_id: 'A' });
    if (reason === 'replaced') publishAttachment(f.gateway, 'demo_a', 'A', 'epoch-A');
    f.view.cron.length = 0;
    f.select('demo_a', 'A');
    f.publishRank(f.committedRank);
    f.view.nativeRecents.set([{ ...row, pinned: false }]);
    await f.send('A', 'fresh', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 2));
    assert.deepEqual(f.pinArgs, reason === 'accepted' ? [['A', true]] : []);
    assert.deepEqual(f.pins, [...f.committedRank, ...(reason === 'accepted' ? ['A'] : [])]);
    f.publishRank(f.committedRank);
    await f.send('A', 'first', routed('demo_a', 'A'))(ackFor('demo_a', 'A', 3));
    assert.deepEqual(f.pins, f.committedRank, 'the original admission remains spent');
    assert.deepEqual(f.calls.filter(c => ['session.resume', 'session.activate'].includes(c.args[0])).map(c => c.args[0]), ['session.resume']);
  });
}

test('Portal tile: A then implicit B then explicit C, including the old main becoming focused before C', async t => {
  const f = await appendEntry(t, { hide: [false] });
  f.select('demo_a');
  const submit = f.begin('A', 'one', { ...routed('demo_a', 'A'), create: tileRow('demo_a', 'A') });
  f.state.gatewayProfile.set('demo_a');
  publishAttachment(f.gateway, 'demo_a', 'A', 'replay-A');
  await f.open('session.create', 'demo_a', 'A', tileSnapshot('demo_a', 'A'));
  const a = submit();
  f.emit(claim('demo_a', 'A', 'one'));
  await a({ ...ackFor('demo_a', 'A'), status: 'queued' });
  publishAttachment(f.gateway, 'default', 'B', 'replay-B');
  await precreate(f, 'default', 'B');
  const b = listAndSend(f, 'default', 'B', 'two');
  f.emit(claim('default', 'B', 'two'));
  await b({ ...ackFor('default', 'B'), status: 'queued' });
  f.select('demo_a', 'A');
  publishAttachment(f.gateway, 'demo_b', 'C', 'replay-C');
  await precreate(f, 'demo_b', 'C');
  const accepted = listAndSend(f, 'demo_b', 'C', 'three');
  f.view.nativeRecents.set([{ ...tileRow('demo_b', 'C'), source: 'local', hidden: 0, archived: 0, pinned: 0 },
    ...f.view.nativeRecents.get().slice(1)]);
  f.emit(claim('demo_b', 'C', 'three'));
  await accepted({ ...ackFor('demo_b', 'C'), status: 'queued' });
  assert.deepEqual(f.pinArgs, [['A', true], ['B', true], ['C', true]]);
  assert.deepEqual(f.pins, [...f.committedRank, 'A', 'B', 'C']);
  assert.deepEqual(f.calls.map(c => c.args[0]), ['session.create', 'prompt.submit', 'session.create', 'prompt.submit', 'session.create', 'prompt.submit']);
});

test('Portal tile: two successive tabs of the same owner get separate first gestures', async t => {
  const f = await appendEntry(t, { hide: [false] });
  await precreate(f, 'demo_b', 'C');
  await listAndSend(f, 'demo_b', 'C', 'one')(ackFor('demo_b', 'C'));
  await precreate(f, 'demo_b', 'D');
  await listAndSend(f, 'demo_b', 'D', 'two')(ackFor('demo_b', 'D', 2));
  assert.deepEqual(f.pinArgs, [['C', true], ['D', true]]);
});

test('Portal tile: a rejected create is transparent and cannot block the next independent +', async t => {
  const f = await appendEntry(t, { hide: [false] });
  f.state.gatewayProfile.set('demo_b');
  const failure = new Error('fixture');
  await assert.rejects(f.open('session.create', 'demo_b', 'C', Promise.reject(failure)), e => e === failure);
  await precreate(f, 'demo_b', 'D');
  await listAndSend(f, 'demo_b', 'D', 'two')(ackFor('demo_b', 'D', 2));
  assert.deepEqual(f.pinArgs, [['D', true]]);
});

test('Portal tile: reused primary create request after a draft send never grants a new optimistic write', async t => {
  const f = await appendEntry(t, { hide: [false] });
  const submit = f.begin('B', 'first', { ...tileSend('default', 'B'), create: tileRow('default', 'B') });
  await f.open('session.create', 'default', 'B', tileSnapshot('default', 'B'));
  await submit()(ackFor('default', 'B'));
  f.publishRank(f.committedRank);
  f.view.nativeRecents.set(f.view.all);
  f.select('demo_a', 'A');
  await precreate(f, 'default', 'B');
  await listAndSend(f, 'default', 'B', 'second')(ackFor('default', 'B', 2));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

async function resumed(t, options = {}) {
  const f = await appendEntry(t, { hide: [false] });
  f.select('demo_a', 'B');
  f.view.nativeRecents.set([...f.view.all, live('demo_a', 'B')]);
  if (!options.skip) await f.open('session.resume', 'demo_a', 'B', options.value, options.receiver);
  return f;
}

for (const [name, change] of Object.entries({
  'no attachment': () => ({ skip: true }),
  'foreign receiver': () => ({ receiver: {} }),
  'wrong owner': s => ({ value: { ...s, info: { ...s.info, profile_name: 'demo_b' } } }),
  'missing opaque owner': s => ({ value: { ...s, info: { ...s.info, profile_id: undefined } } }),
  'launch id for sibling': s => ({ value: { ...s, info: { ...s.info, profile_id: 'fixture-authority' } },
    ack: { ref: { session_id: 'B', profile_id: 'fixture-authority' } } }),
  'wrong session': s => ({ value: { ...s, session_id: 'C' } }),
  'wrong stored': s => ({ value: { ...s, stored_session_id: 'C' } }),
  'wrong projected stored': s => ({ value: { ...s, info: { ...s.info, stored_session_id: 'C' } } }),
  'missing epoch': s => ({ value: { ...s, authority_epoch: null } }),
  'ACK epoch': () => ({ ack: { authority_epoch: 8 } }),
  'ACK owner': () => ({ ack: { ref: { session_id: 'B', profile_id: 'opaque-C' } } }),
  'ACK session': () => ({ ack: { ref: { session_id: 'C', profile_id: 'opaque-B' } } }),
  'ACK sequence': () => ({ ack: { sequence: 0 } }),
  'ACK submission': () => ({ ack: { submission_id: 'other' } }),
  'ACK admission': () => ({ ack: { admission_id: '' } }),
  'implicit route': () => ({ route: {} }),
  'foreign route': () => ({ route: { profile: 'demo_b' } }),
  'background': () => ({ route: { profile: 'demo_a', display_kind: 'hidden' } })
})) {
  test(`Portal 1.0.3: reject shared ${name}`, async t => {
    const options = change(opened('demo_a', 'B'));
    const f = await resumed(t, options);
    await f.send('B', 'one', { ...routed('demo_a', 'B'), route: options.route ?? { profile: 'demo_a' } })({ ...ackFor('demo_a', 'B'), ...options.ack });
    assert.deepEqual(f.pinArgs, []);
  });
}

for (const [name, change] of Object.entries({
  'owner round trip': f => { f.select('demo_b', 'C'); f.select('demo_a', 'B'); },
  'owner hint lost': f => { f.state.focusedSessionOwner.set(null); f.select('demo_a', 'B'); },
  'shown route round trip': f => { f.state.gatewayProfile.set('demo_a'); f.state.gatewayProfile.set('default'); },
  'receiver lost': f => f.publishGateway(null),
  'redial': f => f.gateway.connectionGeneration++,
  'socket round trip': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  'remote descriptor': f => { const dial = f.gateway.dialTarget(); f.gateway.dialTarget = () => ({ ...dial, mode: 'remote' }); },
  'covered route': f => f.routeRecords.push({ attributeName: 'data-route-covered' }),
  'missing row': f => f.view.nativeRecents.set([]),
  'cached row': f => f.view.nativeRecents.set([{ profile: 'demo_a', id: 'B', pinned: false }]),
  'remote row': f => f.view.nativeRecents.set([{ ...live('demo_a', 'B'), connection_id: 'remote' }]),
  'conflicting profile': f => f.view.cron.push(live('default', 'B')),
  'ambiguous untagged pool': f => f.view.registry.connections.push({ id: 'remote', kind: 'remote' }),
  'historical alias conflict': f => {
    f.view.nativeRecents.set([{ ...live('demo_a', 'B'), _lineage_ids: ['old'] }]);
    f.view.messaging.push(live('demo_b', 'old'));
  },
  'already pinned alias': f => {
    f.view.nativeRecents.set([{ ...live('demo_a', 'B'), _lineage_ids: ['old'] }]);
    f.publishRank(['old', ...f.pins]);
  },
  'close': f => f.gateway.request('session.close', { profile: 'demo_a', session_id: 'B' }),
  'Stop': f => f.gateway.request('session.interrupt', { profile: 'demo_a', session_id: 'B', hold_queue: true }),
  'cancel': f => f.gateway.request('prompt.cancel', { profile: 'demo_a', session_id: 'B', admission_id: 'admission-one' }),
  'superseded': f => f.open('session.activate', 'demo_a', 'B'),
  'new generation': f => f.open('session.resume', 'demo_a', 'B', { ...opened('demo_a', 'B'), authority_epoch: 8 })
})) {
  test(`Portal 1.0.3: pending shared ACK cannot survive ${name}`, async t => {
    const f = await resumed(t);
    const accept = f.send('B', 'one', { ...routed('demo_a', 'B'), expectOffer: true });
    await change(f);
    await accept(ackFor('demo_a', 'B'));
    f.view.nativeRecents.set([live('demo_a', 'B')]);
    assert.deepEqual(f.pinArgs, []);
  });
}

test('Portal 1.0.3: historical alias remains a veto if the row contracts before ACK', async t => {
  const f = await resumed(t);
  f.view.nativeRecents.set([{ ...live('demo_a', 'B'), _lineage_ids: ['old'] }]);
  const accept = f.send('B', 'one', { ...routed('demo_a', 'B'), expectOffer: true });
  f.view.nativeRecents.set([live('demo_a', 'B')]);
  f.view.cron.push(live('demo_b', 'old'));
  await accept(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, []);
});

test('Portal 1.0.3: Stop during first upload only fences its own runtime and owner', async t => {
  const f = await appendEntry(t, { hide: [false] });
  f.select('demo_a');
  for (const [id, stopped] of [['B', 'demo_a'], ['D', 'demo_b']]) {
    const submit = f.begin(id, `first-${id}`, { ...routed('demo_a', id),
      create: { ...optimistic, id, profile: 'demo_a', is_default_profile: false, connection_id: 'local' },
      afterCreate: session_id => f.gateway.request('session.interrupt', { profile: stopped, session_id, hold_queue: true }) });
    publishAttachment(f.gateway, 'demo_a', id, `replay-${id}`);
    await f.open('session.create', 'demo_a', id, tileSnapshot('demo_a', id));
    const accept = submit();
    f.emit(claim('demo_a', id, `first-${id}`));
    await accept({ ...ackFor('demo_a', id), status: 'queued' });
  }
  assert.deepEqual(f.pinArgs, [['D', true]]);
});

test('Portal 1.0.3: shared replay cannot use a snapshot from before a round trip', async t => {
  const f = await resumed(t);
  f.select('default', 'unpinned'); f.select('demo_a', 'B');
  await f.send('B', 'later', routed('demo_a', 'B'))(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, []);
  await f.open('session.activate', 'demo_a', 'B');
  await f.send('B', 'fresh', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

test('Portal 1.0.3: named launch binds its own implicit request only to the receiver descriptor', async t => {
  const f = await appendEntry(t, { hide: [false] });
  const dial = f.gateway.dialTarget();
  f.gateway.dialTarget = () => ({ ...dial, profile: 'demo_a', gatewayEndpoint: {
    ...dial.gatewayEndpoint, profile_id: identity('demo_a'), authority_epoch: 7 } });
  f.state.gatewayProfile.set('demo_a');
  f.select('demo_a', 'B'); f.view.nativeRecents.set([live('demo_a', 'B')]);
  await f.send('B', 'wrong', { runtime: 'B' })(ackFor('default', 'B'));
  assert.deepEqual(f.pinArgs, []);
  await f.send('B', 'valid', { runtime: 'B' })(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

test('Portal 1.0.3: shared resume of the physical tip proves the logical owner via the native lineage', async t => {
  const f = await resumed(t, { skip: true });
  f.view.nativeRecents.set([{ ...live('demo_a', 'tip'), _lineage_root_id: 'B', _lineage_ids: ['B', 'old', 'tip'] }]);
  f.focus(null, 'tip');
  await f.open('session.resume', 'demo_a', 'tip', opened('demo_a', 'B'));
  await f.send('tip', 'resume-tip', routed('demo_a', 'B'))(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

async function resumedTip(t) {
  const f = await resumed(t, { skip: true });
  const row = { ...live('demo_a', 'tip'), _lineage_root_id: 'B', _lineage_ids: ['B', 'old', 'tip'] };
  f.view.nativeRecents.set([row]);
  f.focus(null, 'tip');
  await f.open('session.resume', 'demo_a', 'tip', opened('demo_a', 'B'));
  f.state.focusedSessionId.set('B');
  return { ...f, row };
}

test('Portal 1.0.3: tip normalization preserves a new send after unpin without a second open', async t => {
  const f = await resumedTip(t);
  await f.send('tip', 'first', { ...routed('demo_a', 'B'), scope: 'B', expectOffer: true })(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, [['B', true]]);
  f.view.nativeRecents.set([{ ...f.row, pinned: true }]);
  f.state.focusedStoredSessionId.set('B');
  assert.equal(f.state.focusedSessionId.get(), 'B');
  f.publishRank([...f.committedRank, 'other']);
  f.view.nativeRecents.set([f.row]);
  await f.send('B', 'second', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
  assert.deepEqual(f.pinArgs, [['B', true], ['B', true]]);
  assert.deepEqual(f.pins, [...f.committedRank, 'other', 'B']);
  assert.deepEqual(f.calls.map(call => call.args[0]), ['session.resume', 'prompt.submit', 'prompt.submit']);
});

test('Portal 1.0.3: tip normalization retires the pending offer, not its replay or cancellation history', async t => {
  const f = await resumedTip(t);
  const accept = f.send('tip', 'pending', { ...routed('demo_a', 'B'), expectOffer: true });
  await f.gateway.request('prompt.cancel', { profile: 'demo_a', session_id: 'B', admission_id: 'cancelled' });
  f.state.focusedStoredSessionId.set('B');
  assert.equal(f.view.nativeRank.listenerCount(), 0, 'retire before the old ACK');
  await accept(ackFor('demo_a', 'B'));
  await f.send('B', 'replay', routed('demo_a', 'B'))({ ...ackFor('demo_a', 'B'), admission_id: 'admission-pending' });
  await f.send('B', 'cancelled', routed('demo_a', 'B'))({ ...ackFor('demo_a', 'B', 2), admission_id: 'cancelled' });
  assert.deepEqual(f.pinArgs, []);
  await f.send('B', 'fresh', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 3));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

for (const [name, change] of Object.entries({
  absent: f => f.view.nativeRecents.set([]),
  cached: f => { const { hidden, ...cached } = f.row; f.view.nativeRecents.set([{ ...cached, pinned: true }]); },
  'different live tip': f => f.view.nativeRecents.set([{ ...f.row, id: 'new-tip' }]),
  'different root': f => f.view.nativeRecents.set([{ ...f.row, _lineage_root_id: 'other' }]),
  'remote row': f => f.view.nativeRecents.set([{ ...f.row, connection_id: 'remote' }]),
  'alias collision': f => f.view.cron.push(live('demo_b', 'old')),
  'selection round trip': f => { f.state.focusedStoredSessionId.set('other'); f.state.focusedStoredSessionId.set('tip'); },
  'runtime lost': f => f.state.focusedSessionId.set(null),
  'runtime round trip': f => { f.state.focusedSessionId.set('other'); f.state.focusedSessionId.set('B'); },
  'owner round trip': f => { f.state.focusedSessionOwner.set(null); f.state.focusedSessionOwner.set({ profile: 'demo_a', connectionId: 'local' }); },
  'owner switch': f => f.state.focusedSessionOwner.set({ profile: 'demo_b', connectionId: 'local' }),
  'missing receiver': f => f.publishGateway(null),
  'new dial': f => f.gateway.connectionGeneration++,
  'new socket': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  'new sibling epoch': f => f.open('session.resume', 'demo_a', 'tip', { ...opened('demo_a', 'B'), authority_epoch: 8 })
})) {
  test(`Portal 1.0.3: tip normalization cannot carry an attachment across ${name}`, async t => {
    const f = await resumedTip(t);
    await change(f);
    f.state.focusedStoredSessionId.set('B');
    // Restoring every input afterwards must not recover a failed handoff.
    f.publishGateway(f.gateway);
    f.gateway.connectionGeneration = 1;
    f.view.cron.length = 0;
    f.view.nativeRecents.set([f.row]);
    f.focus('B', 'B', { profile: 'demo_a', connectionId: 'local' });
    await f.send('B', 'later', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
    assert.deepEqual(f.pinArgs, []);
  });
}

test('Portal 1.0.3: shared ACK with a different epoch invalidates the prior open, not just one send', async t => {
  const f = await resumed(t);
  await f.send('B', 'wrong', routed('demo_a', 'B'))({ ...ackFor('demo_a', 'B'), authority_epoch: 8 });
  await f.send('B', 'later', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
  assert.deepEqual(f.pinArgs, []);
});

test('Portal 1.0.3: same-profile focus round trip cannot revive an old shared ACK', async t => {
  const f = await resumed(t);
  const accept = f.send('B', 'one', { ...routed('demo_a', 'B'), expectOffer: true });
  f.focus('C', 'C'); f.focus('B', 'B');
  await accept(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, []);
});

test('Portal 1.0.3: a late shared admission remains spent after re-activation', async t => {
  const f = await resumed(t);
  const accept = f.send('B', 'retired', { ...routed('demo_a', 'B'), expectOffer: true });
  f.select('default', 'unpinned'); f.select('demo_a', 'B');
  await f.open('session.activate', 'demo_a', 'B');
  await accept(ackFor('demo_a', 'B'));
  await f.send('B', 'replay', routed('demo_a', 'B'))({ ...ackFor('demo_a', 'B'), admission_id: 'admission-retired' });
  assert.deepEqual(f.pinArgs, []);
  await f.send('B', 'new', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

test('Portal 1.0.3: no late snapshot after a switch; fresh native open can recover', async t => {
  const f = await resumed(t, { skip: true });
  const pending = deferred();
  const old = f.open('session.resume', 'demo_a', 'B', pending.promise);
  f.select('default', 'unpinned'); f.select('demo_a', 'B');
  pending.resolve(opened('demo_a', 'B'));
  await old;
  await f.send('B', 'old', routed('demo_a', 'B'))(ackFor('demo_a', 'B'));
  assert.deepEqual(f.pinArgs, []);
  await f.open('session.resume', 'demo_a', 'B');
  await f.send('B', 'fresh', routed('demo_a', 'B'))(ackFor('demo_a', 'B', 2));
  assert.deepEqual(f.pinArgs, [['B', true]]);
});

test('Portal 1.0.3: the next fresh draft may activate its own shared route after opening another session', async t => {
  const f = await resumed(t);
  const submit = f.begin('second', 'fresh', { ...routed('demo_a', 'second'),
    create: { ...optimistic, id: 'second', profile: 'demo_a', is_default_profile: false, connection_id: 'local' } });
  f.state.gatewayProfile.set('demo_a');
  await f.open('session.create', 'demo_a', 'second');
  await submit()(ackFor('demo_a', 'second'));
  assert.deepEqual(f.pinArgs, [['second', true]]);
});

for (const [name, row] of Object.entries({
  'cold snapshot after failed refresh': { profile: 'default', source: 'tui', is_active: false, preview: null, pinned: false },
  'snapshot touched by the send': { profile: 'default', source: 'tui', preview: 'fixture', pinned: false },
  'existing row missing pinned': { profile: 'default', source: 'tui', hidden: 0 },
  'optimistic row without its create handoff': optimistic
})) {
  test(`pin evidence: ${name} cannot authorize an append`, async t => {
    const f = await appendEntry(t);
    const accepted = f.send('unpinned', 'existing');
    f.view.nativeRecents.set([f.view.a, { ...row, id: 'unpinned' }]);
    await accepted();
    assert.deepEqual(f.pinArgs, []);
    assert.deepEqual(f.pins, f.committedRank);
    assert.equal(f.calls.length, 1);
  });
}

for (const hide of [[false], [true], [null], [true, false]]) {
  test(`Portal 1.0.3: default pin with hideMessaging ${JSON.stringify(hide)}`, async t => {
    const f = await appendEntry(t, { hide });
    await f.send('unpinned', 'first', { expectOffer: false })();
    assert.deepEqual(f.pinArgs, hide.length === 1 && typeof hide[0] === 'boolean' ? [['unpinned', true]] : []);
  });
}

test('cold Portal: first Enter after silent gateway publication appends once on acceptance', async t => {
  const f = await appendEntry(t, { lateGateway: true });
  const accepted = f.send(optimistic.id, 'cold', { create: optimistic, expectOffer: false });
  assert.equal(f.calls.length, 1);
  assert.equal(f.gateway.stateListeners.size, 1, 'the receiver was attached');
  assert.deepEqual(f.pinArgs, []);
  await accepted();
  assert.deepEqual(f.pinArgs, [[optimistic.id, true]]);
  assert.deepEqual(f.pins, [...f.committedRank, optimistic.id]);
  assert.equal(f.calls.length, 1);
});

for (const [name, change] of Object.entries({
  replacement: f => {
    const { isDesktopLocal, connectionGeneration, dialTarget } = f.gateway;
    f.publishGateway(Object.assign(new f.gateway.constructor(), { isDesktopLocal, connectionGeneration, dialTarget }));
  },
  profile: f => { f.state.profile.set('other'); f.state.profile.set('default'); },
  reconnect: f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  redial: f => { f.gateway.connectionGeneration++; },
  cover: f => f.routeRecords.push({ attributeName: 'data-route-covered' }),
  unload: f => f.dispose(),
  expiry: (_, t) => t.mock.timers.tick(0)
})) {
  test(`cold Portal: ${name} between gesture and middleware fences the first send`, async t => {
    if (name === 'expiry') t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await appendEntry(t, { lateGateway: true });
    await f.send(optimistic.id, 'fenced', { create: optimistic, expectOffer: false, afterGesture: () => change(f, t) })();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.pinArgs, []);
    assert.deepEqual(f.pins, f.committedRank);
  });
}

test('pin evidence: exact create handoff permits its optimistic row without pinned', async t => {
  const f = await appendEntry(t);
  const wrapper = f.gateway.request;
  await f.send(optimistic.id, 'first', { create: optimistic })();
  assert.equal(f.gateway.request, wrapper);
  assert.deepEqual(f.pinArgs, [[optimistic.id, true]]);
  assert.deepEqual(f.pins, [...f.committedRank, optimistic.id]);
  assert.equal(f.calls.length, 1);
});

for (const status of ['started', 'queued']) {
  test(`first-send Stop before submit: late ${status} cannot append; a new send still can`, async t => {
    const f = await appendEntry(t);
    let stop;
    const accepted = f.send(optimistic.id, 'stopped', { create: optimistic, expectOffer: false,
      afterCreate(runtime) {
        // The journal has moved, but the focused atoms need not have caught up yet.
        stop = f.interrupt(runtime);
      } });
    assert.equal(await stop, f.interruptResult);
    await accepted({ status });
    assert.deepEqual(f.calls.map(call => call.args[0]), ['session.interrupt', 'prompt.submit']);
    assert.deepEqual(f.pinArgs, []);
    assert.deepEqual(f.pins, f.committedRank);

    f.view.nativeRecents.set([{ ...optimistic, hidden: 0, pinned: false }, ...f.view.all]);
    await f.send(optimistic.id, 'independent')();
    assert.deepEqual(f.pinArgs, [[optimistic.id, true]]);
    assert.deepEqual(f.pins, [...f.committedRank, optimistic.id]);
    assert.equal(f.calls.length, 3);
  });
}

test('first-send Stop before submit: another runtime matching the journal scope does not cancel', async t => {
  const f = await appendEntry(t);
  await f.send(optimistic.id, 'unrelated', { create: optimistic, afterCreate: () => f.interrupt(optimistic.id) })();
  assert.deepEqual(f.pinArgs, [[optimistic.id, true]]);
  assert.deepEqual(f.pins, [...f.committedRank, optimistic.id]);
  assert.equal(f.calls.length, 2);
});

test('first-send Stop before submit: overflow retires only the pending intent', async t => {
  const f = await appendEntry(t);
  await f.send(optimistic.id, 'overflow', { create: optimistic, expectOffer: false, afterCreate() {
    for (let i = 0; i < 33; i++) f.interrupt(`other-${i}`);
  } })();
  assert.deepEqual(f.pinArgs, []);
  await f.send('next', 'fresh-after-overflow', { create: { ...optimistic, id: 'next' } })();
  assert.deepEqual(f.pinArgs, [['next', true]]);
});

test('append-pin: an already pinned target makes zero SDK calls and retains its slot', async t => {
  const f = await appendEntry(t);
  await f.send('a', 'existing')();
  assert.deepEqual(f.pinArgs, []);
  assert.deepEqual(f.pins, f.committedRank);
});

test('append-pin: one SDK call omits index and appends after every native slot', async t => {
  const f = await appendEntry(t);
  const accepted = f.send('unpinned', 'new-pin');
  assert.deepEqual(f.pinArgs, []);
  await accepted();
  assert.deepEqual(f.pins, [...f.committedRank, 'unpinned']);
  assert.deepEqual(f.pinArgs, [['unpinned', true]]);
  assert.equal(f.calls.length, 1, 'no extra RPC');
});

test('append-pin: an unpin after offer is read from the live rank at acceptance, not the committed view', async t => {
  const f = await appendEntry(t);
  const accepted = f.send('a', 'accepted-after-unpin');
  f.publishRank(['unloaded-last', 'unloaded-first']);
  await accepted();
  assert.deepEqual(f.pinArgs, [['a', true]]);
  assert.deepEqual(f.pins, ['unloaded-last', 'unloaded-first', 'a']);
});

test('append-pin: entry mounts a sender but no project watcher or grouping view', async t => {
  const f = await appendEntry(t);
  assert.equal(f.rendered, null);
  assert.deepEqual(f.eventTopics, []);
  assert.deepEqual(f.contributions.map(c => c.id), ['send-observer', 'send-adapter']);
});

for (const [name, nextRank] of [['already pinned', ['unloaded-first', 'unpinned', 'unloaded-last']],
  ['unknown', undefined], ['ambiguous', ['unloaded-last', 'unloaded-last']], ['sparse', ['unloaded-last', , 'a']]]) {
  test(`append-pin: final same-stack rank check declines the live value (${name})`, async t => {
    const f = await appendEntry(t);
    const accepted = f.send('unpinned', 'last-read');
    let sdkLookups = 0;
    const pin = f.host.sessions.pin;
    Object.defineProperty(f.host.sessions, 'pin', { get() {
      sdkLookups++;
      // The atom's new value is visible to get(), even if notifications
      // have not drained yet. The committed React rank never updates here.
      f.view.nativeRank.get = () => nextRank;
      if (name === 'already pinned') f.pins.splice(0, f.pins.length, ...nextRank);
      return pin;
    } });
    await accepted();
    assert.equal(sdkLookups, 1, 'the accepted send reached the final SDK lookup');
    assert.deepEqual(f.pinArgs, []);
    assert.deepEqual(f.pins, name === 'already pinned' ? nextRank : f.committedRank);
  });
}

for (const alias of ['tip', 'older-lineage-id']) {
  test(`append-pin alias: an occupied ${alias} slot is not proven unpinned`, async t => {
    const f = await appendEntry(t);
    f.view.nativeRecents.set(f.view.all.map(row => row.id === 'unpinned'
      ? { ...row, id: 'tip', _lineage_root_id: 'unpinned', _lineage_ids: ['older-lineage-id'] }
      : row));
    const rank = ['unloaded-first', alias, 'unloaded-last'];
    f.publishRank(rank);
    await f.send('unpinned', 'aliased')();
    assert.deepEqual(f.pinArgs, []);
    assert.deepEqual(f.pins, rank);
  });
}

test('append-pin alias: an unpinned live ID appends its unique durable ID', async t => {
  const f = await appendEntry(t);
  f.view.nativeRecents.set(f.view.all.map(row => row.id === 'unpinned'
    ? { ...row, id: 'tip', _lineage_root_id: 'unpinned', _lineage_ids: ['older-lineage-id'] }
    : row));
  await f.send('tip', 'live-id')();
  assert.deepEqual(f.pinArgs, [['unpinned', true]]);
  assert.deepEqual(f.pins, [...f.committedRank, 'unpinned']);
});

test('compression: first new send with rotated focus, same runtime and root journal can append after unpin', async t => {
  const f = await appendEntry(t);
  const scope = 'unpinned', runtime = 'runtime-unpinned';
  await f.send(scope, 'original')();
  assert.deepEqual(f.pinArgs, [[scope, true]]);
  f.publishRank(f.committedRank.slice());
  f.view.nativeRecents.set([f.view.a, { ...f.view.all[1], id: 'new-tip', continuation_kind: 'compression',
    _lineage_root_id: scope, _lineage_ids: [scope, 'new-tip'] }]);
  await f.send('new-tip', 'following', { scope, runtime })();
  assert.deepEqual(f.pinArgs, [[scope, true], [scope, true]]);
  assert.deepEqual(f.pins, [...f.committedRank, scope]);
  assert.equal(f.calls.length, 2);
});

test('append-pin alias: an explicitly pinned live row without a rank slot is not proven unpinned', async t => {
  const f = await appendEntry(t);
  const accepted = f.send('unpinned', 'before-rank-hydration');
  f.view.nativeRecents.set(f.view.all.map(row => row.id === 'unpinned' ? { ...row, pinned: true } : row));
  await accepted();
  assert.deepEqual(f.pinArgs, []);
  assert.deepEqual(f.pins, f.committedRank);
});

test('append-pin entry registers nothing when send capability is absent', async () => {
  const f = harness();
  delete f.host.getGateway;
  const p = await evaluatePlugin(f.host);
  p.register(f.ctx);
  assert.deepEqual(f.contributions, []);
  f.dispose(); f.dispose();
  assert.deepEqual(f.contributions, []);
});

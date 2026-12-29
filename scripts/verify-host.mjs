import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { DEADLINE, startHarness } from '../tests/helpers.mjs';

const releases = new Map([
  ['2e0157dd930767521e3f9ed1a7f61a7b59a0576d', 'v1.0.0'],
  ['0d1146454c1f98757ec420f14ab480c29dc8367e', 'v1.0.3'],
  ['a6a705983d77be85fa50121eb5f7768f4f6c321d', 'v1.0.8'],
  ['4f19896848cf7d09d934ec99c12f1c2e6c7de6ec', 'v1.1.1']
]);
assert.equal(process.argv.length, 3, 'usage: node --experimental-vm-modules scripts/verify-host.mjs <v1.0.0, v1.0.3, v1.0.8 or v1.1.1 source root>');
const root = path.resolve(process.argv[2]);
const git = (...args) => {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const commit = git('rev-parse', 'HEAD'), version = releases.get(commit);
assert.ok(version, 'unreviewed host revision');
const v111 = version === 'v1.1.1';
assert.equal(git('rev-parse', `refs/tags/${version}^{commit}`), commit);
git('diff', '--quiet', 'HEAD', '--', 'apps/desktop/src', 'apps/shared/src', 'gateway/session_controls.py',
  'gateway/session_local_inventory.py', 'gateway/session_local.py', 'hermes_cli/web_routers/sessions.py',
  'hermes_cli/web_routers/profiles.py', 'persistence/conversation/sessions.py', 'gateway/session_authority.py',
  'gateway/session_events.py', 'persistence/sqlite/authority/_admission_store.py');
const require = createRequire(path.join(root, 'apps/desktop/package.json'));
const { transform } = require('esbuild');
const { atom, map } = require('nanostores');
const hashes = {}, stubs = new Map(), modules = new Map(), calls = [];
let reply = null, routedSnapshot = null;
const runtime = 'runtime-a';

// Actual HermesGateway, channel and protocol. The peer below never opens a network socket.
class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  constructor(_url, protocols) {
    super();
    Socket.current = this;
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event('open'));
      this.emit({ method: 'event', params: { type: 'gateway.ready', payload: { session_authority: Boolean(protocols) } } });
    });
  }
  emit(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ jsonrpc: '2.0', ...frame }) })); }
  send(text) {
    const { id, method, params } = JSON.parse(text);
    if (id == null) return;
    calls.push({ method, params });
    const snapshot = routedSnapshot ?? { session_id: runtime, stored_session_id: 'stored-a', revision: 1, execution_generation: 1, prompts: [] };
    const answer = method === 'prompt.submit' ? (typeof reply === 'function' ? reply() : reply)
      : { result: method === 'client.hello' ? { open_requests: [], events: [] } : snapshot };
    queueMicrotask(() => this.emit({ id, ...answer }));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: '' }));
  }
}
// Advance wall time only while the connected tab is idle, before any submit.
let idleMs = 0;
class FixtureDate extends Date { static now() { return Date.now() + idleMs; } }
const context = vm.createContext({ Date: FixtureDate, console, URL, DOMException, TextEncoder, TextDecoder, WebSocket: Socket,
  queueMicrotask, setTimeout, clearTimeout, setInterval, clearInterval, window: {}, crypto: globalThis.crypto });
function synthetic(specifier, data) {
  return new vm.SyntheticModule(Object.keys(data), function () {
    for (const [name, value] of Object.entries(data)) this.setExport(name, value);
  }, { context, identifier: `fixture:${specifier}` });
}
async function source(rel) {
  const bytes = await fs.readFile(path.join(root, rel));
  hashes[rel] = createHash('sha256').update(bytes).digest('hex');
  return bytes.toString('utf8');
}
async function load(rel, code) {
  if (modules.has(rel)) return modules.get(rel);
  const transpiled = await transform(code ?? await source(rel), { loader: 'ts', format: 'esm', target: 'es2022' });
  const module = new vm.SourceTextModule(transpiled.code, { context, identifier: rel });
  modules.set(rel, module);
  await module.link(specifier => {
    if (stubs.has(specifier)) return stubs.get(specifier);
    if (v111 && ['@/lib/identity-trace', '@/lib/browser-client-log-redaction', '@/lib/platform'].includes(specifier)) {
      return load(`apps/desktop/src/${specifier.slice(2)}.ts`);
    }
    if (specifier === '@/lib/with-timeout') return load('apps/desktop/src/lib/with-timeout.ts');
    assert.match(specifier, /^\.\.?\//, `Unreviewed import in ${rel}: ${specifier}`);
    const target = path.posix.join(path.posix.dirname(rel), specifier.replace(/\.js$/, ''));
    assert.match(target, /^apps\/(desktop|shared)\/src\//, `Unreviewed source in ${rel}: ${target}`);
    return load(`${target}.ts`);
  });
  return module;
}
const bind = (id, data) => stubs.set(id, synthetic(id, data));
const shared = await load('apps/shared/src/json-rpc-gateway.ts');
const socketUrl = await load('apps/shared/src/websocket-url.ts');
await shared.evaluate(); await socketUrl.evaluate();
const current = version === 'v1.0.8' || v111;
const sharedExports = { ...shared.namespace, BROWSER_NATIVE_DIAL: socketUrl.namespace.BROWSER_NATIVE_DIAL, randomUuid: randomUUID };
if (current) {
  const failure = await load('apps/shared/src/gateway-failure.ts'), channel = await load('apps/shared/src/json-rpc-channel.ts');
  await failure.evaluate(); await channel.evaluate();
  Object.assign(sharedExports, { ...failure.namespace, jsonRpcErrorReason: channel.namespace.jsonRpcErrorReason });
}
if (v111) sharedExports.GatewayReauthRequiredError = socketUrl.namespace.GatewayReauthRequiredError;
bind('@hermes/shared', sharedExports);
bind('nanostores', { atom, map });
bind('@/lib/client-identity', { desktopClientIdentity: () => ({}), desktopClientIdentitySync: () => ({}) });
bind('@/store/connection-registry-state', { $connectionsRegistry: atom(null) });
bind('@/store/user-device', { deviceDeclaration: async () => null, registerDeviceDeclarer() {} });
const native = await load('apps/desktop/src/api/client.ts');
await native.evaluate();
const { HermesGateway, PROMPT_SUBMIT_REQUEST_TIMEOUT_MS } = native.namespace;
assert.equal(PROMPT_SUBMIT_REQUEST_TIMEOUT_MS, DEADLINE);

const busyUtilsPath = 'apps/desktop/src/app/session/hooks/use-prompt-actions/utils.ts';
const utils = (await source(busyUtilsPath)).replaceAll(String.fromCharCode(13), '');
const busyDefinitions = ['SESSION_BUSY_RETRY_TIMEOUT_MS', 'SESSION_BUSY_RETRY_INTERVAL_MS', 'sleep', 'isSessionBusyError', 'withSessionBusyRetry']
  .map(name => {
    const match = utils.match(new RegExp(`^(?:export )?const ${name} = .+$`, 'm'))
      ?? utils.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\b[\\s\\S]+?^}[\\t ]*$`, 'm'));
    assert.ok(match, `Missing v1 busy retry declaration ${name}`);
    return match[0];
  }).join('\n');
const retry = await load(`${busyUtilsPath}#retry`, busyDefinitions);
await retry.evaluate();

const pins = ['unloaded-pin', 'other'], writes = [], rows = [{ id: 'stored-a', profile: 'default', connection_id: 'local',
  source: 'tui', hidden: 0, pinned: false, preview: null, message_count: 2 }];
const sessionPath = 'apps/desktop/src/store/session.ts';
const text = (await source(sessionPath)).replaceAll('\r\n', '\n');
const exact = ['sessionPinId', 'sessionMatchesStoredId'].map(name => {
  const code = text.match(new RegExp(`^export const ${name} = [\\s\\S]*?(?=\\n\\n)`, 'm'))?.[0];
  assert.ok(code, name);
  return code;
}).join('\n\n');
const lineage = await load(`${sessionPath}#selected`, exact);
await lineage.evaluate();
const recents = atom(rows);
bind('@/store/session', { ...lineage.namespace, ownerLookupSessionRows: () => recents.get() });
bind('@/store/session-color', { setSessionColorOverride: assert.fail });
async function declaration(rel, name) {
  const text = (await source(rel)).replaceAll('\r\n', '\n');
  const functionText = text.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\b[\\s\\S]+?^}[\\t ]*$`, 'm'))?.[0];
  assert.ok(functionText, `${name} in ${rel}`);
  return functionText;
}
const layoutPath = 'apps/desktop/src/store/layout.ts', storagePath = 'apps/desktop/src/lib/storage.ts';
const pinLayout = await load(`${layoutPath}#pins`, `
  export function makePinLayout($pinnedSessionIds, log) {
    ${(await declaration(layoutPath, 'pinSession')).replace(/^export /, '')}
    return { pinSession(id: string, rank?: number) { log(id, rank); pinSession(id, rank); } };
  }
  ${await declaration(layoutPath, 'setOrderIds')}
  ${await declaration(storagePath, 'arraysEqual')}
  ${await declaration(storagePath, 'insertUniqueId')}
`);
await pinLayout.evaluate();
const nativePins = atom(pins);
bind('@/store/layout', {
  ...pinLayout.namespace.makePinLayout(nativePins, (id, rank) => writes.push([id, rank])),
  unpinSession: assert.fail, setPinnedSessionOrder: assert.fail, setSidebarSessionOrderIds: assert.fail, setSidebarSessionOrderManual: assert.fail
});
const sdk = await load('apps/desktop/src/sdk/sessions.ts');
await sdk.evaluate();

const createSource = await source('apps/desktop/src/app/session/hooks/use-session-actions/index.ts');
const nativeCreate = createSource.match(/const createBackendSessionForSend = useCallback\([\s\S]*?(?=\n  const [a-zA-Z])/)?.[0];
assert.match(nativeCreate ?? '', /stored = created\.stored_session_id \?\? null[\s\S]*?upsertOptimisticSession\(created, stored, [^\n]+\)/);
if (current) {
  assert.match(nativeCreate, /upsertOptimisticSession\(created, stored,[\s\S]*?publishCreatedSessionView\(view\)[\s\S]*?holdCreatedSessionView\(view,/);
  const publish = await source('apps/desktop/src/app/session/hooks/use-session-actions/publish-created-view.ts');
  assert.match(publish, /function publishCreatedSessionView\([\s\S]*?createOverrides\?\.onComposerScopeAssigned\?\.\(stored\)[\s\S]*?setActiveSessionId\(created.session_id\)/);
} else assert.match(nativeCreate, /upsertOptimisticSession\(created, stored,[\s\S]*?createOverrides\?\.onComposerScopeAssigned\?\.\(stored\)/);
const composer = await source('apps/desktop/src/app/chat/composer/hooks/use-composer-submit.ts');
assert.match(composer, v111
  ? /submittedScope === null\s*\? \{\s*onComposerScopeAssigned: \(scope: string\) => \{\s*if \(heldEnterRef\.current\?\.scope === restoreScope\) \{\s*heldEnterRef\.current\.scope = scope\s*\}\s*restoreScope = scope\s*outgoing\?\.move\(scope\)/
  : /submittedScope === null[\s\S]*?onComposerScopeAssigned: \(scope: string\) => \{\s*restoreScope = scope\s*outgoing\?\.move\(scope\)/);
const checks = ['v1 publishes the native create row before moving that composer submission journal to the durable id'];
const snapshotPath = 'apps/desktop/src/store/sidebar-snapshot.ts';
const snapshotSource = (await source(snapshotPath)).replaceAll('\r\n', '\n');
const parser = snapshotSource.match(/^const number = [\s\S]*?^function parseStoredRow\b[\s\S]*?^}$/m)?.[0];
assert.ok(parser);
const cache = await load(`${snapshotPath}#parser`, `${parser}\nexport { parseStoredRow }`);
await cache.evaluate();
const cached = cache.namespace.parseStoredRow(rows[0]);
assert.equal(cached.pinned, false);
assert.equal(Object.hasOwn(cached, 'hidden'), false);
assert.equal(cached.is_active, false);
checks.push('v1 snapshot parser retains pinned=false but drops the compact list hidden cell');
for (const wire of ['canonical', 'legacy']) {
  const gateway = new HermesGateway({ heartbeatIntervalMs: 0, replay: false });
  const nativeRequest = gateway.request;
  const suffix = wire === 'canonical' ? '?native_dial=fixture&ticket=fixture' : '';
  await gateway.connect(`ws://fixture.invalid/api/ws${suffix}`);
  const f = await startHarness({ gateway, nativeRank: nativePins });
  f.host.sessions = sdk.namespace.sessionsHost;
  try {
    assert.equal(gateway.sessionWire, wire);
    const submit = id => f.submit(id, { session_id: runtime, submission_id: id, text: 'fixture' });
    if (wire === 'canonical') {
      const sequences = new Map();
      const admission = (id, status, session_id) => {
        if (!sequences.has(id)) sequences.set(id, sequences.size + 1);
        return { status, ref: { session_id, profile_id: 'opaque-test-authority' }, admission_id: `admission-${id}`,
          authority_epoch: 1, sequence: sequences.get(id) };
      };
      for (const [status, id, ref, expected] of [
        ['started', 'one', runtime, 1], ['queued', 'two', runtime, 0], ['queued', 'two', runtime, 0],
        ['terminal', 'settled', runtime, 0], ['unknown', 'lost', runtime, 0], ['queued', 'wrong', 'elsewhere', 0]
      ]) {
        if (id === 'two') nativePins.set([...pins, 'stored-a', 'later-native-pin']);
        const previous = writes.length;
        reply = { result: admission(id, status, ref) };
        if (ref !== runtime) await assert.rejects(submit(id), /receipt destination mismatch/);
        else {
          const ack = await submit(id);
          assert.equal(ack.status, status);
          assert.equal(ack.submission_id, id);
          assert.equal(ack.session_id, runtime);
        }
        assert.equal(writes.length - previous, expected, `${status}/${id} pin delta`);
        if (id === 'one') assert.deepEqual(Array.from(nativePins.get()), [...pins, 'stored-a']);
        checks.push(`canonical ${status}/${id} => ${expected}`);
      }
      assert.deepEqual(Array.from(nativePins.get()), [...pins, 'stored-a', 'later-native-pin']);
      for (const status of ['started', 'queued']) {
        nativePins.set([...pins]); // Native unpin before a distinct user's send.
        const submission_id = `busy-${status}`;
        const params = { session_id: runtime, submission_id, text: 'fixture' };
        let attempts = 0;
        reply = () => ++attempts === 1 ? { error: { code: 4009, message: 'session busy' } }
          : { result: admission(submission_id, status, runtime) };
        const before = writes.length;
        f.offer(submission_id);
        const offer = () => gateway.request('prompt.submit', params, DEADLINE);
        const ack = await retry.namespace.withSessionBusyRetry(offer);
        assert.equal(attempts, 2);
        assert.equal(ack.status, status);
        assert.equal(ack.submission_id, submission_id);
        assert.deepEqual(writes.slice(before), [['stored-a', undefined]]);
        assert.deepEqual(Array.from(nativePins.get()), [...pins, 'stored-a']);
        nativePins.set([...pins]);
        await offer();
        assert.equal(writes.length, before + 1);
        assert.deepEqual(Array.from(nativePins.get()), pins);
        checks.push(`v1 busy retry through the real client accepts ${status}, appends once and does not replay after unpin`);
      }
      const before = writes.length;
      reply = { result: { ...admission('stopped', 'started', runtime), execution_generation: 1 } };
      const sending = submit('stopped');
      assert.equal(nativePins.lc, 1, 'submit ticket owns the native rank subscription');
      const stopping = gateway.request('session.interrupt', { session_id: runtime, hold_queue: true });
      assert.equal(nativePins.lc, 0, 'Stop retires it before either Promise settles');
      assert.equal((await sending).status, 'started');
      await stopping;
      const stop = calls.findLast(call => call.method === 'session.interrupt');
      assert.equal(stop.params.execution_generation, 1);
      assert.equal(stop.params.hold_queue, true);
      assert.equal(writes.length, before);
      checks.push('v1 Stop fences the in-flight submit before canonical prepare supplies its execution generation');
    } else {
      const before = writes.length;
      reply = { error: { code: 4000, message: 'unexpected submission_id' } };
      await assert.rejects(submit('legacy-one'), error => error.code === 4000);
      assert.equal(writes.length, before);
      reply = { result: { status: 'streaming' } };
      await gateway.request('prompt.submit', { session_id: runtime, text: 'fixture' }, DEADLINE);
      assert.equal(writes.length, before);
      await gateway.request('prompt.submit', { session_id: runtime, text: 'fixture' }, DEADLINE);
      assert.equal(writes.length, before);
      checks.push('legacy refusal and streaming retry pass through without a pin');
    }
  } finally {
    f.dispose(); gateway.close();
  }
  assert.equal(gateway.request, nativeRequest);
}
assert.ok(calls.some(call => call.method === 'session.resume' || call.method === 'session.attach'), 'canonical client must exercise native session attachment');
assert.equal(writes.length, 3);
assert.ok(writes.every(([id, rank]) => id === 'stored-a' && rank === undefined));
nativePins.set(['unloaded-pin', 'older', 'stored-a', 'last']);
sdk.namespace.sessionsHost.pin('stored-a', true, 1);
assert.deepEqual(Array.from(nativePins.get()), ['unloaded-pin', 'stored-a', 'older', 'last']);
checks.push('v1 SDK inserts once at native index after removing the ID; unloaded pins remain in the rank');
sdk.namespace.sessionsHost.pin('stored-a', true);
assert.deepEqual(Array.from(nativePins.get()), ['unloaded-pin', 'older', 'last', 'stored-a']);
checks.push('v1 SDK append itself moves an existing ID to the end; the plugin must not call it in that case');
const api = await source('apps/desktop/src/api/sessions.ts');
assert.match(api, /const SESSION_LIST_REQUEST_TIMEOUT_MS = 60_000\b/);
checks.push('v1 native session-list request cap is 60 s');
const desktop = 'apps/desktop/src/';
const sidebar = await source(`${desktop}app/chat/sidebar/use-agent-sidebar.ts`);
const dependencies = sidebar.match(/const pinnedBase = useMemo\([\s\S]*?\n\s*\[(all, ambientOwner, [^\]]+)\]/)?.[1];
assert.equal(dependencies, `all, ambientOwner, dotStates, ${version === 'v1.0.0' ? '' : 'hideMessaging, '}pinIds, pinWrites.value, showArchived, statusFilter, unconfirmed`);
const reads = [...sidebar.slice(sidebar.indexOf('const sessions = useStore($sessions)')).matchAll(/useStore\(\$(\w+)\)/g)];
assert.deepEqual(reads.slice(0, 12).map(match => match[1]), ['sessions', 'sessionsLimit', 'sessionWindows', 'messagingSessions',
  'cronSessions', 'removedSessionIds', 'portalCarriedSessions', 'portalProjectSessions', 'portalNonExplicitShelfSessions',
  'portalNoProjectPreviewSessions', 'pinnedSessionIds', 'unconfirmedPinWrites']);
const candidates = sidebar.match(/const allCandidates = useMemo\([\s\S]*?\}, \[\s*(carried,[^\]]+)\]/)?.[1];
assert.equal(candidates?.trim().replace(/\s+/g, ' '), `carried, connectionsRegistry, portalNoProjectPreview, portalNonExplicitShelf, portalProjectSessions, owner, sessions, messaging, cron, removed, ${current ? 'turnActivity, ' : ''}pinWrites.rows`);
checks.push(`${version} sidebar loaded slices, rank atom, unconfirmed atom and exact pinnedBase dependencies`);

if (version === 'v1.0.3' || current) {
  const sdkSource = await source(`${desktop}sdk/index.ts`);
  assert.match(sdkSource, /profile: readonlyAtom<string>\(\$focusedAgentProfile\)/);
  assert.match(sdkSource, /gatewayProfile: readonlyAtom<string>\(\$activeGatewayProfile\)/);
  assert.match(sdkSource, /focusedSessionOwner: readonlyAtom<[^>]+>\(\$focusedAgentOwner\)/);
  const controls = await source('gateway/session_controls.py');
  assert.match(await source('persistence/sqlite/authority/_admission_store.py'),
    /generation = session\['runtime_generation'\] \+ 1[\s\S]*?UPDATE sessions SET runtime_generation=[\s\S]*?SET status='started'[\s\S]*?return holder\._execute_write\(write\)/);
  assert.match(await source('gateway/session_authority.py'),
    /def _stamp_claim\([\s\S]*?'authority_epoch': self.epoch, 'execution_generation': row\['generation'\],[\s\S]*?'admission_id': row\['admission_id'\][\s\S]*?publish\(ref.session_id, start_payload, event_type='message.start'\)/);
  assert.match(await source('gateway/session_events.py'), current
    ? /\*\*\(self.execution if execution is None else execution\), 'type': event_type, 'session_id': session_id,[\s\S]*?'replay_epoch': self.epoch[\s\S]*?'params': frame_params/
    : /\*\*\(self.execution if execution is None else execution\)[\s\S]*?'replay_epoch': self.epoch[\s\S]*?frame\['params'\]\['session_id'\] = session_id/);
  if (v111) {
    assert.match(controls, /async def create\(self, ref, params\):[\s\S]*?return await self\._create\(params, None\)/);
    assert.match(controls, /async def _create\(self, params, title\):[\s\S]*?snapshot = await self\.resume\(ref, \{\}\)[\s\S]*?\n        return snapshot\r?\n/);
    assert.match(controls, /omit = params\.get\('omit_messages'\) is True[\s\S]*?transcript = await _resume_transcript\(self\.authority, ref, snapshot, history, omit\)\s+[\s\S]*?'stored_session_id': ref\.session_id, \*\*transcript/);
  } else assert.match(controls, /return await self\.resume\(ref, \{\}\)/);
  assert.match(controls, /'session_id': ref.session_id, 'stored_session_id': ref.session_id,[\s\S]*?'authority_epoch': snapshot.handle.authority_epoch,[\s\S]*?'info': info/);
  assert.match(await source('gateway/session_local_inventory.py'), /local_session_info\(authority, ref\)[\s\S]*?return \{\*\*inventory, \*\*info\}/);
  assert.match(await source('gateway/session_local.py'), /'profile_id': authority.profile_id,[\s\S]*?'profile_name': served_profile_name\(authority.profile_id\)/);
  checks.push('focused agent vs shown gateway profile; Python local snapshot identity fields (source assertions only)');

  // Execute the pinned shared-routing branch and native optimistic-row producer;
  // the registry decision, local descriptor and wire peer are offline doubles.
  const gatewayPath = `${desktop}store/gateway.ts`, actions = `${desktop}app/session/hooks/use-session-actions/`;
  const pinSync = `${desktop}store/session-pin-sync.ts`;
  const tileActions = `${desktop}app/chat/session-tile-actions.ts`;
  assert.match(await source(`${desktop}app/chat/sidebar/portal/portal-agent-groups.tsx`), /onNewSessionSplit\('center', newSessionSplitTarget\(agent\)\)/);
  const wiring = await source(`${desktop}app/contrib/wiring.tsx`);
  if (current) {
    assert.match(wiring, /onNewSessionSplit: [\s\S]*?if \(dir === 'center'\) \{\s+openNewSessionTabFor\(openNewSessionTile, opts\)/);
    assert.match(await source(`${desktop}app/chat/new-session-tab.ts`), /function openNewSessionTabFor\([\s\S]*?openNewSessionTile\('center', \{ \.\.\.target, listed: false \}\)/);
    assert.match(await source(`${desktop}app/chat/sidebar/simplified-new-session.tsx`), /stackedAsTab\(click, newSessionSplitTarget\(selected\)\)/);
  } else assert.match(wiring, /onNewSessionSplit: [\s\S]*?listed: dir === 'center' \? false : undefined/);
  assert.match(controls, /'message_count': len\(history\)/);
  assert.match(controls, /'running': snapshot.handle.execution_state == 'running'[\s\S]*?'pending': \(pending := \[asdict/);
  assert.match(await source('persistence/conversation/sessions.py'), /"pinned": int\(self.pinned\),\s*"hidden": int\(self.hidden\)/);
  assert.match(await source('hermes_cli/web_routers/sessions.py'), /def get_session_detail\([\s\S]+?session = entry.as_list_row\(\)/);
  assert.match(await source('hermes_cli/web_routers/profiles.py'), /s\["pinned"\] = bool\(s.get\("pinned"\)\)/);
  assert.match(await source(`${actions}utils.ts`), /await getSession\(storedSessionId, scope\)[\s\S]+?session.connection_id = ownerRoute.connectionId\s+upsertResolvedSession\(/);
  assert.match(createSource, /created = await createNewSessionTile\([\s\S]+?upsertUnlistedSessionOwner\(created, stored, capturedRoute\)[\s\S]+?focusOpenSession\(stored, workspaceScope\)/);
  assert.match(await source(tileActions), /listTileSession\(visibleText\)[\s\S]+?return await submitPromptText\(rawText, options\)/);
  if (current) {
    assert.match(await source(pinSync), /const row = loadedRowFor\(id\)\s+if \(!row\) \{\s+continue[\s\S]+?writePin\(id, true, row, intent\)/);
    assert.match(await source(pinSync), /resolvePinWriteRoute\(\s*id,\s*row,\s*intent\s*\)[\s\S]+?setSessionPinnedRemote\(id, pinned, scope\)/);
  } else assert.match(await source(pinSync), /const row = loadedRowFor\(id\)\s+if \(!row\) \{\s+continue[\s\S]+?writePin\(id, true, row.profile, row.connection_id\)/);
  checks.push(`${version} detail integer flags vs profile booleans; tab publication order and pin mirror routing (source assertions)`);
  const pageMerge = v111 ? text.match(/^const profileKeyOf = [^\n]+[\s\S]*?^export function mergeSessionPage\([\s\S]*?^}/m)?.[0] : '';
  if (v111) assert.ok(pageMerge, 'native session page merge and owner carry');
  const producers = await load(`${gatewayPath}#served`, `
    ${await declaration(`${desktop}store/profile.ts`, 'normalizeProfileKey')}
    ${await declaration(`${actions}resume-owner.ts`, 'primaryResumeParams')}
    ${await declaration(`${actions}utils.ts`, 'buildOptimisticSession')}
    ${await declaration(`${actions}utils.ts`, 'upsertOptimisticSession')}
    ${await declaration(tileActions, 'listTileSessionRow')}
    ${await declaration(`${actions}session-create-request.ts`, 'desktopSessionCreateParams')}
    ${await declaration(`${actions}session-create-request.ts`, 'createGatewaySession')}
    ${await declaration(`${actions}pending-project-create.ts`, 'buildNewSessionTileCreate')}
    ${await declaration(`${actions}pending-project-create.ts`, 'createNewSessionTile')}
    ${await declaration(gatewayPath, 'requestOnPrimaryGateway')}
    ${await declaration(gatewayPath, 'requestGatewayForAgent')}
    ${current ? `${await declaration(`${desktop}store/gateway-shared-route.ts`, 'pinStopBeforeLookup')}
      ${await declaration(pinSync, 'primaryConnectionOwner')}
      ${await declaration(pinSync, 'ambientConnectionOwner')}
      ${await declaration(pinSync, 'rowConnectionId')}
      const portalSessionRows = () => [];` : ''}
    ${await declaration(pinSync, 'ownedByPinScope')}
    ${await declaration(pinSync, 'loadedSessionRows')}
    ${await declaration(pinSync, 'loadedRowFor')}
    ${pageMerge}
    ${v111 ? await declaration(`${desktop}lib/session-branch-tree.ts`, 'carrySessionBranchMeta') : ''}
    ${exact}
    const normKey = normalizeProfileKey, registryBackendScopeKey = (id, profile) => id + '::' + profile;
    const isPrimaryRegistryRoute = () => false, refreshServedAgent = () => {}, probePrimaryRider = () => true;
    const traceAgentRoute = () => {}, isOpen = gateway => gateway.connectionState === 'open';
    const g = { dialFailures: new Map() }, $activeGatewayProfile = { get: () => 'default' };
    const $connection = { get: () => ({ connectionId: 'local' }) }, $primaryGatewayRoute = { get: () => ({ mode: 'local' }) };
    let $sessions;
    const $cronSessions = { get: () => [] }, $messagingSessions = { get: () => [] };
    const randomUuid = () => crypto.randomUUID(), ensureGatewayAgent = () => {}, composerPickForCreate = () => ({});
    const $currentCwd = { get: () => '' }, $currentReasoningEffort = $currentCwd, $currentServiceTier = $currentCwd;
    const $currentFastMode = { get: () => false };
    let tileOwner;
    const sessionTileOwnerRoute = () => tileOwner, setSessionOwnerHint = () => {}, broadcastSessionsChanged = () => {};
    const setUnlistedSessionOwnerRows = () => {}, setSessions = fn => $sessions.set(fn($sessions.get()));
    export function selectTile(route) { tileOwner = route; }
    export function connect(gateway, rows) { g.primaryGateway = gateway; $sessions = rows; }
    export { buildOptimisticSession, loadedRowFor };
  `);
  await producers.evaluate();
  const owner = { connectionId: 'local', profile: 'named-fixture' }, id = 'stored-named';
  const descriptor = { mode: 'local', authMode: 'native', connectionId: 'local', profile: 'default', gatewayEndpoint: {
    runtime_protocol: 1, instance_id: 'instance-A', profile_id: 'opaque-primary', authority_epoch: 1 } };
  const gateway = new HermesGateway({ heartbeatIntervalMs: 0, replay: false, dialTarget: () => descriptor });
  await gateway.connect('ws://fixture.invalid/api/ws?native_dial=fixture&ticket=fixture');
  const nativeRequest = gateway.request, before = writes.length;
  const { primaryResumeParams, buildOptimisticSession, requestGatewayForAgent, loadedRowFor } = producers.namespace;
  producers.namespace.connect(gateway, recents);
  const routed = (method, params, timeout) => requestGatewayForAgent('local', owner.profile, method, params, timeout);
  const f = await startHarness({ gateway, nativeRank: nativePins, gatewayProfile: 'default',
    watchPinRows: (_source, changed) => recents.listen(changed),
    context: vm.createContext({ Date: FixtureDate, console, setTimeout, clearTimeout, window: { hermesDesktop: { getConnection: assert.fail } },
      document: { documentElement: {} }, MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } } }),
    pinScope: key => {
      const row = loadedRowFor(key);
      return !row ? undefined : row.profile === owner.profile ? { kind: 'unique_live', id: row.id, liveId: row.id,
        listed: Object.hasOwn(row, 'hidden'), localRecent: row.connection_id === 'local', emptyTile: row.message_count === 0,
        pinState: Object.hasOwn(row, 'pinned') ? 'unpinned' : 'optimistic' } : null;
    } });
  f.host.sessions = sdk.namespace.sessionsHost;
  try {
    const originalPins = Array.from(nativePins.get()), start = calls.length;
    const profile_id = 'opaque-sibling', authority_epoch = 8;
    routedSnapshot = { session_id: id, stored_session_id: id, revision: 1, execution_generation: 1, prompts: [],
      authority_epoch, info: { profile_id, profile_name: owner.profile, cwd: 'fixture' } };
    f.state.profile.set(owner.profile); f.focus(null, null, owner);
    f.offer('new', { draftScope: '__new__:draft' });
    const created = await routed('session.create', { source: 'desktop', cols: 96, request_id: 'create-1' });
    assert.equal(created.info.profile_id, profile_id);
    assert.equal(created.info.profile_name, owner.profile);
    assert.equal(created.info.stored_session_id, id);
    assert.equal(created.authority_epoch, authority_epoch);
    const row = buildOptimisticSession(created, id, null, null, null, undefined, owner);
    assert.equal(row.profile, owner.profile); assert.equal(row.connection_id, 'local');
    assert.ok(!Object.hasOwn(row, 'pinned') && !Object.hasOwn(row, 'hidden'));
    recents.set([...recents.get(), row]);
    f.assignDraft('new', id); f.focus(id, id, owner);
    const submit = async (submission_id, sequence, epoch = authority_epoch) => {
      reply = { result: { status: 'started', ref: { session_id: id, profile_id }, admission_id: `adm-${submission_id}`,
        sequence, authority_epoch: epoch } };
      const result = await routed('prompt.submit', { session_id: id, text: 'fixture', submission_id }, DEADLINE);
      assert.equal(result.submission_id, submission_id); assert.equal(result.session_id, id);
      assert.equal(result.ref.profile_id, profile_id);
    };
    await submit('new', 1);
    assert.deepEqual(writes.slice(before), [[id, undefined]]);
    assert.deepEqual(Array.from(nativePins.get()), [...originalPins, id]);
    Object.assign(row, { hidden: 0, pinned: false });
    const resume = v111 ? primaryResumeParams(id, false, owner.profile) : primaryResumeParams(id, false, false, owner.profile);
    assert.equal(resume.profile, owner.profile);
    await routed('session.resume', resume);
    f.offer('repeat'); await submit('repeat', 2);
    assert.equal(writes.length, before + 1);
    nativePins.set(originalPins);
    await routed('session.activate', { session_id: id, cols: 96, omit_messages: true });
    f.offer('wrong'); await submit('wrong', 3, 1);
    assert.equal(writes.length, before + 1);
    await routed('session.activate', { session_id: id, cols: 96, omit_messages: true });
    f.offer('again'); await submit('again', 4);
    assert.deepEqual(writes.slice(before), [[id, undefined], [id, undefined]]);
    assert.deepEqual(Array.from(nativePins.get()), [...originalPins, id]);
    const wire = calls.slice(start);
    assert.deepEqual(wire.map(call => call.method), ['session.create', 'prompt.submit', 'session.resume', 'prompt.submit',
      'session.resume', 'prompt.submit', 'session.resume', 'prompt.submit']);
    assert.ok(wire.every(call => call.params.profile === owner.profile));
    const { buildNewSessionTileCreate, createNewSessionTile, listTileSessionRow, selectTile } = producers.namespace;
    const tileId = 'tab-sibling', replay = 'tab-replay', tileStart = calls.length;
    const openTab = async (tileId, replay) => {
      f.focus('runtime-a', 'stored-a', { connectionId: 'local', profile: 'default' });
      f.state.profile.set('default'); f.state.gatewayProfile.set(owner.profile);
      selectTile(owner);
      const { params, pendingProject } = await buildNewSessionTileCreate('', owner, owner.profile, { route: owner }, null, 'sessions');
      assert.equal(params.source, 'desktop'); assert.equal(params.profile, owner.profile); assert.ok(params.request_id);
      routedSnapshot = { ...routedSnapshot, session_id: tileId, stored_session_id: tileId, message_count: 0, pending: [],
        replay_epoch: replay, running: false, execution_generation: 0, last_sequence: 0 };
      const tab = await createNewSessionTile(owner, params, assert.fail, pendingProject);
      assert.equal(tab.info.stored_session_id, tileId);
      const binding = gateway.replayProfiles.get(replay);
      assert.equal(binding.sessionId, tileId); assert.equal(binding.profile, owner.profile);
      assert.equal(gateway.profileAliases.get(JSON.stringify([profile_id, tileId])), owner.profile);
      assert.ok(gateway.attached.has(JSON.stringify([owner.profile, tileId])));
      f.state.profile.set(owner.profile); f.focus(tileId, tileId, owner);
      assert.equal(loadedRowFor(tileId), undefined);
      return binding;
    };
    const binding = await openTab(tileId, replay);
    f.offer('tile-first');
    assert.equal(listTileSessionRow({ runtimeId: tileId, storedSessionId: tileId, sessions: recents.get(), preview: 'fixture' }), true);
    const listed = loadedRowFor(tileId);
    assert.equal(listed.connection_id, 'local'); assert.equal(listed.profile, owner.profile);
    assert.equal(listed.message_count, 0); assert.equal(listed.tool_call_count, 0); assert.equal(listed.ended_at, null);
    assert.equal(Object.hasOwn(listed, 'pinned'), false); assert.equal(Object.hasOwn(listed, 'hidden'), false);
    const tileSubmit = async (tileId, submission_id, sequence) => {
      reply = { result: { status: 'queued', ref: { session_id: tileId, profile_id }, admission_id: `adm-${submission_id}`, sequence, authority_epoch } };
      await routed('prompt.submit', { session_id: tileId, text: 'fixture', submission_id }, DEADLINE);
    };
    assert.equal(writes.length, before + 2);
    await tileSubmit(tileId, 'tile-first', 5);
    assert.equal(writes.length, before + 2, 'queued precedes the generation increment');
    // No wire profile: the real client must resolve the replay binding.
    Socket.current.emit({ method: 'event', params: { type: 'message.start', session_id: tileId, replay_epoch: replay,
      seq: 1, authority_epoch, admission_id: 'adm-tile-first', execution_generation: 1, payload: {} } });
    assert.equal(gateway.getSeqWatermarks()[tileId], 1);
    assert.deepEqual(writes.slice(before + 2), [[tileId, undefined]]);
    checks.push(`${version} claim producer and live HermesGateway message.start → normalized owner and queued first append`);
    assert.deepEqual(Array.from(nativePins.get()), [...originalPins, id, tileId]);
    f.focus('runtime-a', 'stored-a', { connectionId: 'local', profile: 'default' }); f.state.profile.set('default');
    Object.assign(listed, { hidden: 0, pinned: false });
    nativePins.set([...originalPins, id]);
    f.state.profile.set(owner.profile); f.focus(tileId, tileId, owner);
    assert.equal(gateway.replayProfiles.get(replay), binding);
    f.offer('tile-again'); await tileSubmit(tileId, 'tile-again', 6);
    assert.deepEqual(writes.slice(before + 2), [[tileId, undefined], [tileId, undefined]]);
    assert.deepEqual(calls.slice(tileStart).map(c => c.method), ['session.create', 'prompt.submit', 'prompt.submit']);
    checks.push(`${version} real tab params → create before Enter → listTileSessionRow → routed submit/SDK append → still attached on return, no extra RPC`);
    if (v111) {
      const late = 'overnight', epoch = 'overnight-replay', start = calls.length, prior = writes.length;
      // Use the plugin's gesture timestamp and the host's key formatter with an in-memory outbox.
      const outbox = await source(`${desktop}store/composer-outbox.ts`);
      const prefix = outbox.match(/^const PREFIX = .+$/m)?.[0], entryKey = outbox.match(/^const entryKey = .+$/m)?.[0];
      assert.ok(prefix && entryKey);
      const keys = await load('composer-outbox#key', `${prefix}\nexport ${entryKey}`);
      await keys.evaluate();
      const handlers = new Map(), journal = [];
      const doc = { visibilityState: 'visible', addEventListener: (name, fn) => handlers.set(name, fn),
        removeEventListener: name => handlers.delete(name), defaultView: { setTimeout, clearTimeout, getComputedStyle: () => ({}),
          localStorage: { get length() { return journal.length; }, key: i => journal[i] } } };
      const form = { isConnected: true, ownerDocument: doc, matches: () => false, getClientRects: () => [{}], contains: el => el === editor };
      const editor = { textContent: 'fixture', closest: selector => selector.startsWith('form') ? form : editor };
      f.observer.stop();
      f.observer.start(f.module.createComposerOrigin(doc, () => ({ runtimeId: f.state.focusedSessionId.get(),
        storedId: f.state.focusedStoredSessionId.get(), owner: f.state.focusedSessionOwner.get() }),
        () => ({ gateway: f.state.gateway.get(), profile: f.state.profile.get(), connectionId: f.state.connectionId.get() }),
        f.observer.prepareGesture));
      const attached = await openTab(late, epoch);
      idleMs += 12 * 60 * 60 * 1000;
      assert.equal(gateway.replayProfiles.get(epoch), attached);
      assert.equal(loadedRowFor(late), undefined);
      handlers.get('keydown')({ type: 'keydown', key: 'Enter', isTrusted: true, target: editor });
      journal.push(keys.namespace.entryKey(late, 'morning'));
      f.observer.beforeSubmit({ text: 'fixture' });
      assert.equal(listTileSessionRow({ runtimeId: late, storedSessionId: late, sessions: recents.get(), preview: 'fixture' }), true);
      const preview = loadedRowFor(late);
      assert.ok(!Object.hasOwn(preview, 'hidden') && !Object.hasOwn(preview, 'pinned'));
      await tileSubmit(late, 'morning', 7);
      assert.equal(recents.lc, 1, 'queued awaits execution and detail');
      assert.equal(writes.length, prior, 'queued alone cannot pin an overnight tab');
      Socket.current.emit({ method: 'event', params: { type: 'message.start', session_id: late, replay_epoch: epoch,
        seq: 1, authority_epoch, admission_id: 'adm-morning', execution_generation: 1, payload: {} } });
      assert.equal(gateway.getSeqWatermarks()[late], 1);
      assert.equal(recents.lc, 1, 'started awaits detail');
      assert.equal(writes.length, prior, 'execution alone cannot authorize an expired preview');
      // Simulate an untagged profile page, letting the real merge carry the connection from the preview.
      const incoming = { id: late, profile: owner.profile, source: 'local', message_count: 1, hidden: 0, pinned: false };
      const refresh = () => recents.set(producers.namespace.mergeSessionPage(recents.get(), [incoming, row, listed], []));
      refresh();
      assert.equal(loadedRowFor(late).connection_id, 'local');
      assert.deepEqual(writes.slice(prior), [[late, undefined]]);
      refresh();
      assert.deepEqual(Array.from(nativePins.get()), [...originalPins, id, tileId, late]);
      assert.equal(writes.length, prior + 1);
      assert.equal(gateway.replayProfiles.get(epoch), attached);
      assert.deepEqual(calls.slice(start).map(c => c.method), ['session.create', 'prompt.submit']);
      checks.push('v1.1.1 tab idle 12h, queued, message.start, then native page merge appends once without reattach');
    }
    recents.set([{ ...row, profile: 'default' }, ...recents.get()]);
    assert.equal(loadedRowFor(id).profile, 'default');
    checks.push('shared requestGatewayForAgent → HermesGateway → create / resume / activate, optimistic row, SDK rank; repeated pin and wrong epoch skipped');
    checks.push('native loadedRowFor resolves the gateway profile first on a synthetic collision (no pin attempted)');
  } finally { f.dispose(); gateway.close(); }
  assert.equal(gateway.request, nativeRequest);
}
const pluginSha256 = createHash('sha256').update(await fs.readFile(new URL('../plugin.js', import.meta.url))).digest('hex');
console.log(JSON.stringify({ verdict: 'PASS', version, commit, pluginSha256, checks, sources: hashes,
  boundaries: [...(v111 ? ['12h wall-clock advance and profile page input are fixtures'] : []),
    'in-memory wire peer, SDK layout store, render/gesture and owner context fixtures', 'not native composer, routed Electron, or persistence acceptance'] }, null, 2));

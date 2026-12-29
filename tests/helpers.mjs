import fs from 'node:fs/promises';
import vm from 'node:vm';

export function atom(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return;
      const previous = value;
      value = next;
      for (const listener of [...listeners]) listener(next, previous);
    },
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount: () => listeners.size
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function evaluatePlugin(host, { source, context = vm.createContext({ console, queueMicrotask, setTimeout, clearTimeout }), bindings = {}, namespace = false } = {}) {
  const code = source ?? await fs.readFile(new URL('../plugin.js', import.meta.url), 'utf8');
  const unavailable = () => { throw new Error('UI was not mounted in this fixture'); };
  const values = {
    '@hermes/plugin-sdk': { host, TITLEBAR_AREAS: { center: 'titleBar.center' }, COMPOSER_AREAS: { middleware: 'composer.middleware' }, Codicon: unavailable,
      DisclosureCaret: unavailable, SidebarRowLead: unavailable, Button: unavailable, Popover: unavailable, PopoverContent: unavailable, PopoverTrigger: unavailable, useI18n: unavailable, usePortalShell: () => false },
    react: { createElement: unavailable, useLayoutEffect: unavailable, useRef: unavailable, useState: unavailable, Component: class {} },
    ...bindings
  };
  const module = new vm.SourceTextModule(code, { context, identifier: 'better-session-panel/plugin.js' });
  await module.link(specifier => {
    if (!Object.hasOwn(values, specifier)) throw new Error(`Unsupported plugin import: ${specifier}`);
    const exports = values[specifier];
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return namespace ? module.namespace : module.namespace.default;
}

export const DEADLINE = 1_800_000;
let fixtureSequence = 0;
export const receipt = (submissionId, runtimeId = 'runtime-a', status = 'started', admissionId = `admission-${submissionId}`) => ({
  status, session_id: runtimeId, ref: { session_id: runtimeId, profile_id: 'fixture-authority' },
  submission_id: submissionId, admission_id: admissionId, authority_epoch: 1, sequence: ++fixtureSequence
});
export const frame = (id, extra = {}) => ({ session_id: 'runtime-a', text: 'fixture', submission_id: id, ...extra });

export function harness({ request, pins: initialPins = [], gateway: providedGateway, wire = 'canonical' } = {}) {
  const calls = [];
  class Gateway {
    connectionState = 'open';
    sessionWire = wire;
    stateListeners = new Set();
    onState(fn) { this.stateListeners.add(fn); return () => this.stateListeners.delete(fn); }
    transitionSocket(state) {
      this.connectionState = state;
      for (const fn of [...this.stateListeners]) fn(state);
    }
    request(...args) {
      calls.push({ receiver: this, args });
      return request ? Reflect.apply(request, this, args) : Promise.resolve(receipt(args[1]?.submission_id, args[1]?.session_id));
    }
  }
  const gateway = providedGateway === undefined ? new Gateway() : providedGateway;
  let activeGateway = gateway;
  const pins = [...initialPins];
  const pinCalls = [];
  const notices = [];
  const state = {
    gateway: atom(gateway ? 'open' : 'closed'),
    connectionId: atom('local'),
    profile: atom('default'),
    focusedSessionId: atom('runtime-a'),
    focusedStoredSessionId: atom('stored-a'),
    focusedSessionOwner: atom({ connectionId: 'local', profile: 'default' })
  };
  const host = {
    state,
    getGateway: () => activeGateway,
    notify: notice => notices.push(notice),
    sessions: {
      pin(id, pinned = true, index) {
        pinCalls.push({ id, pinned, index });
        const old = pins.indexOf(id);
        if (old >= 0) pins.splice(old, 1);
        // v1 SDK -> store/layout.ts pinSession -> lib/storage.ts insertUniqueId:
        // an omitted index appends, even when the SDK was called for an existing pin.
        if (pinned) pins.splice(Math.min(Math.max(index ?? pins.length, 0), pins.length), 0, id);
      }
    }
  };
  const cleanups = [];
  const contributions = [];
  let disposed = false;
  const ctx = {
    register(contribution) {
      contributions.push(contribution);
      cleanups.push(() => {
        const index = contributions.indexOf(contribution);
        if (index >= 0) contributions.splice(index, 1);
      });
    },
    onDispose: cleanup => cleanups.push(cleanup)
  };
  return {
    host, state, ctx, gateway, calls, pins, pinCalls, notices, contributions,
    focus(runtimeId, storedId, owner = state.focusedSessionOwner.get()) {
      state.focusedSessionId.set(runtimeId);
      state.focusedStoredSessionId.set(storedId);
      state.focusedSessionOwner.set(owner);
    },
    publishGateway(next) { activeGateway = next; },
    setGateway(next, { connectionId = state.connectionId.get(), profile = state.profile.get() } = {}) {
      state.gateway.set('closed');
      activeGateway = next;
      state.connectionId.set(connectionId);
      state.profile.set(profile);
      state.gateway.set(next ? 'open' : 'closed');
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups.reverse()) cleanup();
    }
  };
}

export async function startHarness(options = {}) {
  const fixture = harness(options);
  if (options.gatewayProfile) fixture.state.gatewayProfile = atom(options.gatewayProfile);
  const module = await evaluatePlugin(fixture.host, { namespace: true, context: options.context });
  const { state, host, ctx } = fixture;
  let portal = true, next = null, journalPresent = true;
  const assigned = new Map();
  const proof = {
    take() { const picked = next; next = null; return picked; },
    scopeFor: id => journalPresent ? assigned.get(id) : undefined,
    present: () => journalPresent,
    dispose() { next = null; }
  };
  const pinScope = options.pinScope ?? (id => id);
  const rank = options.nativeRank ?? atom(fixture.pins.slice());
  const sdkPin = host.sessions.pin;
  host.sessions.pin = (...args) => {
    sdkPin(...args);
    rank.set(fixture.pins.slice());
  };
  const observer = module.createV1SendObserver({ isPortal: () => portal, bindPinIndex: source => ({
    lookup(id) {
      const resolved = pinScope(id, source);
      return resolved === undefined ? { kind: 'verified_absent' } : resolved === null ? { kind: 'invalid' }
        : typeof resolved === 'string' ? { kind: 'unique_live', id: resolved, liveId: resolved, pinState: 'unpinned' } : resolved;
    }, order: () => rank.get(), watch(callback, rankChanged) {
      const offRows = options.watchPinRows?.(source, callback);
      const offRank = rank.listen(rankChanged);
      return () => { offRows?.(); offRank(); };
    }
  }) });
  observer.start(proof);
  ctx.onDispose(observer.stop);
  return {
    ...fixture, module, observer,
    setNativeRank(ids) { fixture.pins.splice(0, fixture.pins.length, ...ids); rank.set(ids.slice()); },
    rankListenerCount: rank.listenerCount,
    setPortal(value) { portal = value; if (!value) observer.stop(); else observer.start(proof); },
    setJournalPresent(value) { journalPresent = value; },
    assignDraft(id, scope) { assigned.set(id, scope); },
    offer(submissionId, { draftScope = state.focusedStoredSessionId.get(), startedStoredId = state.focusedStoredSessionId.get(), draft = { text: 'fixture' } } = {}) {
      assigned.set(submissionId, draftScope);
      next = { submissionId, draftScope, startedStoredId, startedRuntimeId: state.focusedSessionId.get(),
        source: Object.fromEntries(['gateway', 'connectionId', 'profile'].map(k => [k, state[k].get()])) };
      return observer.beforeSubmit(draft);
    },
    submit(submissionId, params = frame(submissionId)) {
      this.offer(submissionId);
      return host.getGateway().request('prompt.submit', params, DEADLINE);
    }
  };
}

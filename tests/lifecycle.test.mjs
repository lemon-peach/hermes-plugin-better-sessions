import assert from 'node:assert/strict';
import test from 'node:test';
import { DEADLINE, deferred, evaluatePlugin, frame, harness, receipt, startHarness } from './helpers.mjs';

const native = () => ({ connectionState: 'open', sessionWire: 'canonical', onState: () => () => {},
  request: (_, p) => Promise.resolve(receipt(p.submission_id, p.session_id)) });

test('same-scope focus changes between request and receipt never move the new tab', async t => {
  const reply = deferred();
  const f = await startHarness({ request: () => reply.promise });
  t.after(f.dispose);
  const pending = f.submit('send');
  f.focus('runtime-b', 'stored-b');
  reply.resolve(receipt('send'));
  await pending;
  assert.deepEqual(f.pins, ['stored-a']);
});

for (const [name, change] of Object.entries({
  connection: f => { f.state.connectionId.set('other'); f.state.connectionId.set('local'); },
  profile: f => { f.state.profile.set('other'); f.state.profile.set('default'); },
  disconnect: f => { f.state.gateway.set('closed'); f.state.gateway.set('open'); },
  replace: f => f.publishGateway(native()),
  classic: f => { f.setPortal(false); f.setPortal(true); },
  disable: f => f.dispose()
})) {
  test(`late receipt cannot survive ${name}`, async t => {
    const reply = deferred();
    const f = await startHarness({ request: () => reply.promise });
    t.after(f.dispose);
    const pending = f.submit('send');
    change(f);
    reply.resolve(receipt('send'));
    await pending;
    assert.deepEqual(f.pins, []);
  });
}

for (const [name, change] of Object.entries({
  unknown: f => f.state.focusedSessionOwner.set(null), foreignConnection: f => f.focus('runtime-a', 'stored-a', { connectionId: 'other', profile: 'default' }),
  foreignProfile: f => f.focus('runtime-a', 'stored-a', { connectionId: 'local', profile: 'other' }), noStored: f => f.state.focusedStoredSessionId.set(null)
})) {
  test(`declines ${name} owner before request`, async t => {
    const f = await startHarness();
    t.after(f.dispose);
    change(f);
    await f.submit('send');
    assert.deepEqual(f.pins, []);
  });
}

test('writable scope is checked again at receipt, independently of current focus', async t => {
  let blocked = false;
  const reply = deferred();
  const f = await startHarness({ request: () => reply.promise, pinScope: id => blocked ? null : id });
  t.after(f.dispose);
  const pending = f.submit('send');
  blocked = true;
  reply.resolve(receipt('send'));
  await pending;
  assert.deepEqual(f.pins, []);
});

test('first composer preflight attaches a gateway published after open, preserving draft references', async t => {
  const f = await startHarness({ gateway: null });
  t.after(f.dispose);
  f.state.gateway.set('open');
  const gateway = native();
  f.publishGateway(gateway);
  const draft = { text: 'fixture', attachments: [{ id: 'image' }] };
  assert.equal(f.offer('send', { draft }), draft);
  await gateway.request('prompt.submit', frame('send'), DEADLINE);
  assert.deepEqual(f.pins, ['stored-a']);
});

test('same-gateway preflight keeps wrapper and already pending sends; a replacement restores the old descriptor', async t => {
  const reply = deferred(), f = await startHarness({ request: () => reply.promise });
  t.after(f.dispose);
  const pending = f.submit('old');
  const wrapper = f.gateway.request;
  f.observer.beforeSubmit({ text: 'not a native gesture' });
  assert.equal(f.gateway.request, wrapper);
  const next = native();
  f.publishGateway(next);
  f.offer('new');
  assert.equal(Object.hasOwn(f.gateway, 'request'), false);
  await next.request('prompt.submit', frame('new'), DEADLINE);
  reply.resolve(receipt('old'));
  await pending;
  assert.equal(f.pinCalls.length, 1);
});

for (const configurable of [true, false]) {
  test(`owned request descriptor restored exactly (configurable=${configurable})`, async t => {
    const gateway = native();
    Object.defineProperty(gateway, 'request', { value: gateway.request, writable: true, enumerable: false, configurable });
    const original = Object.getOwnPropertyDescriptor(gateway, 'request');
    const f = await startHarness({ gateway });
    await f.submit('send');
    assert.equal(f.pinCalls.length, 1);
    f.dispose();
    assert.deepEqual(Object.getOwnPropertyDescriptor(gateway, 'request'), original);
    for (const value of Object.values(f.state)) assert.equal(value.listenerCount(), 0);
  });
}

test('accessor, unreplaceable property and non-extensible instance preserve the native method', async () => {
  for (const kind of ['accessor', 'readonly', 'not-extensible']) {
    const gateway = native(), original = gateway.request;
    if (kind === 'accessor') Object.defineProperty(gateway, 'request', { get: () => original, configurable: true });
    if (kind === 'readonly') Object.defineProperty(gateway, 'request', { value: original, writable: false, configurable: false });
    if (kind === 'not-extensible') {
      delete gateway.request;
      Object.setPrototypeOf(gateway, { request: original });
      Object.preventExtensions(gateway);
    }
    const f = await startHarness({ gateway });
    try {
      assert.equal(gateway.request, original);
      await f.submit('s');
      assert.deepEqual(f.pins, []);
    } finally { f.dispose(); }
  }
});

test('a later third-party wrapper is not replaced on preflight or removed on disable', async () => {
  const f = await startHarness();
  const inner = f.gateway.request;
  function outer(...args) { return Reflect.apply(inner, this, args); }
  f.gateway.request = outer;
  f.offer('s');
  assert.equal(f.gateway.request, outer);
  await f.gateway.request('prompt.submit', frame('s'), DEADLINE);
  f.dispose();
  assert.equal(f.gateway.request, outer);
  await f.gateway.request('prompt.submit', frame('later'), DEADLINE);
  assert.equal(f.pinCalls.length, 1);
});

test('classic cold registers inert contributions, without subscribing or wrapping', async () => {
  const f = harness();
  const original = f.gateway.request;
  const plugin = await evaluatePlugin(f.host, { bindings: { react: { createElement() { throw Error('classic renders no plugin view'); }, useLayoutEffect: effect => effect(), useRef() {}, useState() {}, Component: class {} } } });
  plugin.register(f.ctx);
  const titlebar = f.contributions.find(c => c.area === 'titleBar.center');
  const middleware = f.contributions.find(c => c.area === 'composer.middleware');
  assert.equal(titlebar.id, 'send-observer');
  assert.equal(titlebar.render(), null);
  assert.equal(middleware.id, 'send-adapter');
  const draft = { text: 'fixture' };
  assert.equal(middleware.data.handler(draft), draft);
  assert.equal(f.gateway.request, original);
  await f.gateway.request('prompt.submit', frame('spontaneous'), DEADLINE);
  assert.deepEqual(f.pins, []);
  for (const value of Object.values(f.state)) assert.equal(value.listenerCount(), 0);
  f.dispose();
  assert.deepEqual(f.contributions, []);
  f.host.getGateway = () => { throw Error('disposed middleware must not look up gateway'); };
  assert.equal(middleware.data.handler(draft), draft);
});

test('redesign/classic round trip restores inherited request and does not duplicate subscribers', async t => {
  const f = await startHarness({ pins: ['existing'] });
  t.after(f.dispose);
  for (let i = 0; i < 3; i += 1) {
    f.setPortal(false);
    assert.equal(Object.hasOwn(f.gateway, 'request'), false);
    await f.submit(`off-${i}`);
    assert.equal(f.pinCalls.length, i);
    for (const value of Object.values(f.state)) assert.equal(value.listenerCount(), 0);
    f.setPortal(true);
    f.setNativeRank(['existing']);
    await f.submit(`on-${i}`);
    assert.equal(f.pinCalls.length, i + 1);
    assert.equal(f.state.gateway.listenerCount(), 1);
  }
  assert.deepEqual(f.pins, ['existing', 'stored-a']);
});

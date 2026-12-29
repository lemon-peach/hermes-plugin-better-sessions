import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { DEADLINE, deferred, evaluatePlugin, frame, receipt, startHarness } from './helpers.mjs';

const append = id => ({ id, pinned: true, index: undefined });

for (const status of ['started', 'queued']) {
  test(`canonical ${status} preserves an existing pin and the original send`, async t => {
    const reply = deferred();
    const f = await startHarness({ request: () => reply.promise, pins: ['first', 'stored-a', 'third'] });
    t.after(f.dispose);
    const params = frame('send', { attachments: [{ path: 'fixture.png', mime: 'image/png' }] });
    const pending = f.submit('send', params);
    assert.equal(pending, reply.promise);
    assert.deepEqual(f.pins, ['first', 'stored-a', 'third']);
    const accepted = receipt('send', 'runtime-a', status);
    reply.resolve(accepted);
    assert.equal(await pending, accepted);
    assert.deepEqual(f.pinCalls, []);
    assert.deepEqual(f.pins, ['first', 'stored-a', 'third']);
    assert.equal(f.calls[0].receiver, f.gateway);
    assert.deepEqual(f.calls[0].args, ['prompt.submit', params, DEADLINE]);
    assert.equal(f.calls[0].args[1], params);
    assert.equal(f.calls[0].args[1].attachments, params.attachments);
  });
}

for (const status of ['started', 'queued']) {
  test(`same native busy retry ending in ${status} pins the original durable chat exactly once`, async t => {
    const refusal = Object.assign(new Error('session busy'), { code: 4009 });
    const f = await startHarness({ request: (_, params) => f.calls.length === 1
      ? Promise.reject(refusal) : Promise.resolve(receipt(params.submission_id, params.session_id, status, 'one-admission')),
    pins: ['first', 'third'] });
    t.after(f.dispose);
    await assert.rejects(f.submit('one'), error => error === refusal);
    assert.deepEqual(f.pinCalls, []);
    f.focus('runtime-b', 'stored-b');
    const retry = frame('one');
    assert.equal((await f.gateway.request('prompt.submit', retry, DEADLINE)).status, status);
    assert.equal(f.calls[1].args[1], retry);
    assert.deepEqual(f.pinCalls, [append('stored-a')]);
    assert.deepEqual(f.pins, ['first', 'third', 'stored-a']);
    f.setNativeRank(['manual', ...f.pins]);
    await f.gateway.request('prompt.submit', retry, DEADLINE);
    f.focus('runtime-a', 'stored-a');
    await f.submit('same-admission-other-rpc');
    assert.equal(f.pinCalls.length, 1);
    assert.deepEqual(f.pins, ['manual', 'first', 'third', 'stored-a']);
  });
}

for (const reason of ['refusal', 'abort', 'terminal-on-retry', 'busy-then-refusal', 'different-runtime', 'restored-or-cancelled', 'switch-away-and-back', 'disconnect-and-reconnect']) {
  test(`busy association does not pin after ${reason}`, async t => {
    const busy = Object.assign(new Error('session_busy'), { code: 4009 });
    const refused = Object.assign(new Error('no admission'), { code: -32089 });
    const abort = new DOMException('session busy', 'AbortError');
    const f = await startHarness({ request: (_, params) => {
      if (f.calls.length === 1) return Promise.reject(reason === 'abort' ? abort : reason === 'refusal' ? refused : busy);
      if (f.calls.length === 2 && reason === 'busy-then-refusal') return Promise.reject(refused);
      return Promise.resolve(receipt(params.submission_id, params.session_id,
        f.calls.length === 2 && reason === 'terminal-on-retry' ? 'terminal' : 'queued'));
    } });
    t.after(f.dispose);
    await assert.rejects(f.submit('one'));
    if (reason === 'restored-or-cancelled') f.setJournalPresent(false);
    if (reason === 'switch-away-and-back') { f.state.profile.set('other'); f.state.profile.set('default'); }
    if (reason === 'disconnect-and-reconnect') { f.state.gateway.set('closed'); f.state.gateway.set('open'); }
    const offer = extra => f.gateway.request('prompt.submit', frame('one', extra), DEADLINE);
    if (reason === 'busy-then-refusal') await assert.rejects(offer(), error => error === refused);
    else await offer(reason === 'different-runtime' ? { session_id: 'runtime-other' } : undefined);
    f.setJournalPresent(true);
    await offer();
    assert.deepEqual(f.pinCalls, []);
  });
}

test('later busy refusals cannot extend the original native retry deadline', async t => {
  let now = 0;
  const refusal = Object.assign(new Error('session busy'), { code: 4009 });
  const f = await startHarness({ context: vm.createContext({ Date: { now: () => now }, setTimeout, clearTimeout }),
    request: () => f.calls.length < 3 ? Promise.reject(refusal) : Promise.resolve(receipt('one')) });
  t.after(f.dispose);
  await assert.rejects(f.submit('one'), error => error === refusal);
  now = 5900;
  await assert.rejects(f.gateway.request('prompt.submit', frame('one'), DEADLINE), error => error === refusal);
  now = 6151;
  assert.equal((await f.gateway.request('prompt.submit', frame('one'), DEADLINE)).status, 'started');
  assert.deepEqual(f.pinCalls, []);
});

for (const [name, change] of Object.entries({
  terminal: { status: 'terminal' }, unknown: { status: 'unknown' }, redirected: { status: 'redirected' },
  voice: { voice_stopped: true }, forwarded: { forwarded: true }, cancelled: { cancelled: true },
  legacyName: { status: 'streaming' }, missingAdmission: { admission_id: '' }, wrongSubmission: { submission_id: 'other' },
  wrongRuntime: { session_id: 'other' }, wrongRef: { ref: { session_id: 'other' } }, missingRef: { ref: undefined }
})) {
  test(`does not pin a ${name} receipt`, async t => {
    const value = { ...receipt('s'), ...change };
    const f = await startHarness({ request: () => Promise.resolve(value) });
    t.after(f.dispose);
    assert.equal(await f.submit('s'), value);
    assert.deepEqual(f.pinCalls, []);
  });
}

for (const [name, extra] of Object.entries({
  hidden: { display_kind: 'hidden' }, queueDrain: { queued: true }, voice: { voice_turn: true }, hud: { surface: 'hud' },
  interrupted: { interrupted: true }, foreignProfile: { profile: 'foreign' }, wrongRuntime: { session_id: 'other' }, emptyId: { submission_id: '' }
})) {
  test(`does not observe the ${name} request`, async t => {
    const f = await startHarness();
    t.after(f.dispose);
    await f.submit('s', frame('s', extra));
    assert.deepEqual(f.pinCalls, []);
  });
}

test('background, SDK-shaped and borrowed requests cannot use an unrelated gesture', async t => {
  const f = await startHarness();
  t.after(f.dispose);
  await f.gateway.request('prompt.submit', frame('no-origin'), DEADLINE);
  f.offer('different');
  await f.gateway.request('prompt.submit', frame('background'), DEADLINE);
  const receiver = {};
  await Reflect.apply(f.gateway.request, receiver, ['prompt.submit', frame('different'), DEADLINE]);
  const signal = new AbortController().signal;
  await f.gateway.request('prompt.submit', frame('different'), DEADLINE, signal);
  await f.gateway.request('session.info', frame('different'), DEADLINE);
  assert.equal(f.calls[2].receiver, receiver);
  assert.equal(f.calls[3].args[3], signal);
  assert.deepEqual(f.pinCalls, []);
});

test('new draft uses the scope published by native create, not a stale selected ID', async t => {
  const f = await startHarness();
  t.after(f.dispose);
  f.focus(null, null);
  const draft = { text: 'fixture', attachments: [{ id: 'asset' }] };
  assert.equal(f.offer('fresh', { draftScope: '__new__:one', draft }), draft);
  f.assignDraft('fresh', 'stored-new');
  f.focus('runtime-new', 'stored-new');
  await f.gateway.request('prompt.submit', frame('fresh', { session_id: 'runtime-new' }), DEADLINE);
  assert.deepEqual(f.pinCalls, [append('stored-new')]);
});

test('a new draft uses its exact native journal handoff while same-owner focus is still stale', async t => {
  const f = await startHarness();
  t.after(f.dispose);
  f.offer('wrong', { draftScope: '__new__:one' });
  f.assignDraft('wrong', 'new-id');
  await f.gateway.request('prompt.submit', frame('wrong'), DEADLINE);
  assert.deepEqual(f.pinCalls, []);

  f.offer('right', { draftScope: '__new__:one' });
  f.assignDraft('right', 'new-id');
  await f.gateway.request('prompt.submit', frame('right', { session_id: 'new-id' }), DEADLINE);
  assert.deepEqual(f.pinCalls, [append('new-id')]);

  f.offer('foreign', { draftScope: '__new__:one' });
  f.assignDraft('foreign', 'new-id');
  f.focus('other', 'other', { connectionId: 'foreign', profile: 'default' });
  await f.gateway.request('prompt.submit', frame('foreign', { session_id: 'new-id' }), DEADLINE);
  assert.equal(f.pinCalls.length, 1);
});

// QA-01: the native create has already proven the destination, but an older
// recents page replaces the optimistic row *before* the single real ACK.
for (const situation of ['recents-republishes', 'conflict-at-ack', 'conflict-before-return', 'switch-away-and-back', 'disconnect-and-reconnect', 'not-fresh']) {
  test(`accepted fresh chat uses verified live row publication: ${situation}`, async t => {
    const pending = deferred(), callbacks = new Set();
    let writable = 'fresh-id';
    const f = await startHarness({ request: () => pending.promise, pins: ['first', 'second'], pinScope: () => writable,
      watchPinRows: (_, fn) => { callbacks.add(fn); return () => callbacks.delete(fn); } });
    t.after(f.dispose);
    f.focus('fresh-id', 'fresh-id');
    if (situation === 'not-fresh') f.offer('one');
    else {
      f.offer('one', { draftScope: '__new__:draft', startedStoredId: null });
      f.assignDraft('one', 'fresh-id');
    }
    const original = f.gateway.request('prompt.submit', frame('one', { session_id: 'fresh-id' }), DEADLINE);
    assert.equal(original, pending.promise);
    // `undefined` means the verified owner lookup has no matching row; `null`
    // includes a conflicting owner/untrusted lookup and must never be retried.
    writable = situation === 'conflict-at-ack' ? null : undefined;
    pending.resolve(receipt('one', 'fresh-id', 'queued'));
    assert.equal((await original).status, 'queued');
    assert.deepEqual(f.pinCalls, []);
    assert.equal(callbacks.size, ['conflict-at-ack', 'not-fresh'].includes(situation) ? 0 : 1);
    if (situation === 'conflict-before-return') { writable = null; for (const callback of callbacks) callback(); }
    if (situation === 'switch-away-and-back') { f.state.connectionId.set('other'); f.state.connectionId.set('local'); }
    if (situation === 'disconnect-and-reconnect') { f.state.gateway.set('closed'); f.state.gateway.set('open'); }
    // The journal retires after the real ACK. There is no more submit or reply hook.
    f.setJournalPresent(false);
    writable = 'fresh-id';
    for (const callback of callbacks) callback();
    assert.equal(callbacks.size, 0);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.pinCalls, situation === 'recents-republishes' ? [append('fresh-id')] : []);
    assert.deepEqual(f.pins, situation === 'recents-republishes' ? ['first', 'second', 'fresh-id'] : ['first', 'second']);
  });
}

for (const situation of ['row-before-ack', 'row-after-ack', 'wrong-handoff', 'conflict-at-request', 'legacy', 'no-handoff']) {
  test(`QA-01: an older page evicts the native create row before the single RPC (${situation})`, async t => {
    const pending = deferred(), callbacks = new Set();
    let writable = 'fresh-id';
    const f = await startHarness({ request: () => pending.promise, pins: ['first', 'second'],
      wire: situation === 'legacy' ? 'legacy' : 'canonical', pinScope: () => writable,
      watchPinRows: (_, fn) => { callbacks.add(fn); return () => callbacks.delete(fn); } });
    t.after(f.dispose);
    f.focus(null, null);
    f.offer('fresh', { draftScope: '__new__:draft' });
    if (situation !== 'no-handoff') f.assignDraft('fresh', situation === 'wrong-handoff' ? 'other-id' : 'fresh-id');
    f.focus('fresh-id', 'fresh-id');
    // Native create has assigned the journal key; the old page removes the
    // optimistic row before the RPC rather than just before its ACK.
    writable = situation === 'conflict-at-request' ? null : undefined;
    const original = f.gateway.request('prompt.submit', frame('fresh', { session_id: 'fresh-id' }), DEADLINE);
    assert.equal(original, pending.promise);
    assert.deepEqual(f.pinCalls, []);
    if (situation === 'row-before-ack') writable = 'fresh-id';
    pending.resolve(receipt('fresh', 'fresh-id', 'queued'));
    await original;
    if (situation === 'row-after-ack') assert.deepEqual(f.pinCalls, []);
    f.setJournalPresent(false);
    writable = 'fresh-id';
    for (const callback of callbacks) callback();
    assert.equal(callbacks.size, 0);
    assert.equal(f.calls.length, 1);
    const expected = situation === 'row-before-ack' || situation === 'row-after-ack';
    assert.deepEqual(f.pinCalls, expected ? [append('fresh-id')] : []);
    assert.deepEqual(f.pins, expected ? ['first', 'second', 'fresh-id'] : ['first', 'second']);
  });
}

test('no fresh-row waiter survives the v1 native list request bound', async t => {
  let alarm, now = 0, removed = 0, duration;
  const context = vm.createContext({ Date: { now: () => now }, setTimeout: (fn, ms) => { alarm = fn; duration = ms; return 1; },
    clearTimeout: () => { alarm = undefined; } });
  const ack = deferred();
  let writable = 'fresh-id', callback;
  const f = await startHarness({ context, request: () => ack.promise, pinScope: () => writable,
    watchPinRows: (_, fn) => { callback = fn; return () => { removed++; }; } });
  t.after(f.dispose);
  f.focus('fresh-id', 'fresh-id');
  f.offer('one', { draftScope: '__new__:draft', startedStoredId: null });
  f.assignDraft('one', 'fresh-id');
  const original = f.gateway.request('prompt.submit', frame('one', { session_id: 'fresh-id' }), DEADLINE);
  writable = undefined;
  ack.resolve(receipt('one', 'fresh-id', 'queued'));
  await original;
  assert.equal(duration, 60_000, 'v1 api/sessions.ts SESSION_LIST_REQUEST_TIMEOUT_MS');
  assert.equal(typeof alarm, 'function');
  now = duration;
  alarm();
  assert.equal(removed, 1);
  writable = 'fresh-id';
  callback();
  assert.deepEqual(f.pinCalls, []);
  assert.equal(f.rankListenerCount(), 0);
});

async function temporalHarness(t, initialPins = ['older-1', 'older-2']) {
  let now = 0;
  const clock = new Map(), replies = new Map(), rows = new Map(), listeners = new Set();
  const context = vm.createContext({ Date: { now: () => now },
    setTimeout(fn, ms) { const key = {}; clock.set(key, { at: now + ms, fn }); return key; },
    clearTimeout(key) { clock.delete(key); } });
  const f = await startHarness({ context, pins: initialPins, request: (method, p) => method === 'prompt.submit'
    ? replies.get(p.submission_id).promise : Promise.resolve({ status: 'terminal', outcome: 'cancelled', admission_id: p.admission_id }),
  pinScope: id => rows.get(id), watchPinRows: (_, fn) => { listeners.add(fn); return () => listeners.delete(fn); } });
  t.after(f.dispose);
  const publish = (id, value = id) => { rows.set(id, value); for (const fn of [...listeners]) fn(); };
  const send = (id, submission, { absent = false, admission = `admission-${submission}`, status = 'queued', fresh = true } = {}) => {
    if (absent) rows.delete(id); // A verified journal handoff may outlive the optimistic row.
    else rows.set(id, id);
    f.focus(id, id);
    if (fresh) {
      f.offer(submission, { draftScope: `__new__:${submission}`, startedStoredId: null });
      f.assignDraft(submission, id);
    } else f.offer(submission);
    const ack = deferred(); replies.set(submission, ack);
    const promise = f.gateway.request('prompt.submit', frame(submission, { session_id: id }), DEADLINE);
    return async () => {
      const payload = receipt(submission, id, status, admission);
      ack.resolve(payload);
      assert.equal(await promise, payload);
    };
  };
  return { ...f, send, publish, clock, listeners, advance(ms) {
    now += ms;
    for (const [key, { at, fn }] of clock) if (at <= now) { clock.delete(key); fn(); }
  } };
}

test('accepted fresh admission is written once on a native publication well after five seconds', async t => {
  const f = await temporalHarness(t);
  await f.send('a', 'first', { absent: true })();
  f.advance(26_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.clock.size, 1);
  assert.deepEqual(f.pinCalls, []);
  f.publish('a'); f.publish('a');
  assert.deepEqual(f.pinCalls, [append('a')]);
  assert.deepEqual(f.pins, ['older-1', 'older-2', 'a']);
  assert.equal(f.clock.size, 0);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.rankListenerCount(), 0);
});

for (const order of [['a', 'b'], ['b', 'a']]) {
  test(`independent waiters append in native row publication order ${order.join('→')}`, async t => {
    const f = await temporalHarness(t, ['unloaded-pin', 'older-1', 'older-2']);
    // The RPC for B starts first, but A is actually accepted first.
    const acceptB = f.send('b', 'second', { absent: true });
    await f.send('a', 'first', { absent: true })();
    await acceptB();
    await f.send('c', 'third')();
    assert.deepEqual(f.pins, ['unloaded-pin', 'older-1', 'older-2', 'c'], 'C must not wait for A or B');
    for (const id of order) f.publish(id);
    assert.deepEqual(f.pins, ['unloaded-pin', 'older-1', 'older-2', 'c', ...order]);
    assert.deepEqual(f.pinCalls, ['c', ...order].map(append));
    assert.equal(f.calls.length, 3);
    assert.equal(f.rankListenerCount(), 0);
  });
}

test('a newer ordinary acceptance of the same ID replaces the old pending write, not its admission', async t => {
  const f = await temporalHarness(t);
  await f.send('a', 'old', { absent: true })();
  // Repeated receipt is not the latest acceptance and cannot replace or flush the old waiter.
  await f.send('a', 'duplicate', { absent: true, admission: 'admission-old' })();
  assert.deepEqual(f.pinCalls, []);
  await f.send('b', 'middle')();
  await f.send('a', 'new', { absent: true })();
  assert.deepEqual(f.pins, ['older-1', 'older-2', 'b']);
  f.publish('a'); f.publish('b');
  assert.deepEqual(f.pinCalls, [append('b'), append('a')]);
  assert.deepEqual(f.pins, ['older-1', 'older-2', 'b', 'a']);
  assert.equal(f.clock.size, 0);
});

for (const [name, amended, expected] of [
  ['unpin B', ['older-1', 'older-2'], ['older-1', 'older-2', 'a']],
  ['move B between existing pins', ['older-1', 'b', 'older-2'], ['older-1', 'b', 'older-2', 'a']]
]) {
  test(`late A appends to the rank after a native operation: ${name}`, async t => {
    const f = await temporalHarness(t);
    await f.send('a', 'first', { absent: true })();
    await f.send('b', 'second')();
    f.setNativeRank(amended);
    f.publish('a');
    assert.deepEqual(f.pins, expected);
    assert.deepEqual(f.pinCalls.map(({ id }) => id), ['b', 'a']);
  });
}

for (const [name, order] of [
  ['manual unpin', ['older-1', 'older-2']],
  ['manual reorder', ['older-2', 'older-1', 'a']]
]) {
  test(`accepting a still-pinned absent A leaves no waiter to undo a later ${name}`, async t => {
    const f = await temporalHarness(t, ['older-1', 'a', 'older-2']);
    await f.send('a', 'first', { absent: true })();
    assert.equal(f.listeners.size, 0);
    f.setNativeRank(order);
    f.publish('a');
    assert.deepEqual(f.pins, order);
    assert.deepEqual(f.pinCalls, []);
    assert.equal(f.clock.size, 0);
    assert.equal(f.rankListenerCount(), 0);
  });
}

test('matching native cancel retires only that pending admission, including before the cancel reply', async t => {
  const f = await temporalHarness(t);
  await f.send('a', 'first', { absent: true })();
  await f.send('b', 'second', { absent: true })();
  const cancelling = f.gateway.request('prompt.cancel', { session_id: 'a', admission_id: 'admission-first' });
  f.publish('a'); f.publish('b');
  assert.equal((await cancelling).outcome, 'cancelled');
  assert.deepEqual(f.pinCalls, [append('b')]);
  assert.equal(f.clock.size, 0);
});

test('a cancel for an exact native admission can arrive before its original submit receipt', async t => {
  const f = await temporalHarness(t);
  const accept = f.send('a', 'first', { absent: true });
  const cancel = f.gateway.request('prompt.cancel', { session_id: 'a', admission_id: 'admission-first' });
  await accept();
  f.publish('a');
  assert.equal((await cancel).outcome, 'cancelled');
  assert.deepEqual(f.pinCalls, []);
  assert.equal(f.clock.size, 0);
  await f.send('a', 'fresh', { fresh: false })();
  assert.deepEqual(f.pinCalls, [append('a')], 'a later distinct acceptance can still pin');
});

test('a late row appends after native hydration, preserving the full current rank', async t => {
  const f = await temporalHarness(t);
  await f.send('a', 'first', { absent: true })();
  await f.send('b', 'second', { absent: true })();
  f.publish('a');
  f.setNativeRank([...f.pins, 'hydrated-late']);
  f.publish('b');
  assert.deepEqual(f.pinCalls, [append('a'), append('b')]);
  assert.deepEqual(f.pins, ['older-1', 'older-2', 'a', 'hydrated-late', 'b']);
});

for (const boundary of ['classic', 'disable', 'same gateway redial', 'profile round trip']) {
  test(`no pending admission survives ${boundary}`, async t => {
    const f = await temporalHarness(t);
    await f.send('a', 'first', { absent: true })();
    if (boundary === 'classic') { f.setPortal(false); f.setPortal(true); }
    if (boundary === 'disable') f.dispose();
    if (boundary === 'same gateway redial') f.setGateway(f.gateway);
    if (boundary === 'profile round trip') { f.state.profile.set('away'); f.state.profile.set('default'); }
    f.publish('a');
    assert.deepEqual(f.pinCalls, []);
    assert.equal(f.clock.size, 0);
    assert.equal(f.rankListenerCount(), 0);
  });
}

test('repeated or no-op admissions cannot undo unpin; a new send appends again', async t => {
  const ids = { new: 'new-adm', 'no-op': 'no-op-adm', 'replay-no-op': 'no-op-adm' };
  const f = await startHarness({ request: (_, p) => Promise.resolve(receipt(p.submission_id, 'runtime-a', 'queued', ids[p.submission_id] ?? 'one-adm')) });
  t.after(f.dispose);
  await f.submit('first');
  f.setNativeRank(['moved-ahead', ...f.pins]);
  await f.submit('no-op');
  await f.submit('first');
  await f.submit('same-admission');
  assert.deepEqual(f.pins, ['moved-ahead', 'stored-a']);
  assert.equal(f.pinCalls.length, 1);
  f.setNativeRank(['moved-ahead']);
  await f.gateway.request('session.info', {});
  await f.submit('first');
  await f.submit('replay-no-op');
  assert.deepEqual(f.pins, ['moved-ahead']);
  assert.deepEqual(f.pinCalls, [append('stored-a')]);
  await f.submit('new');
  assert.deepEqual(f.pins, ['moved-ahead', 'stored-a']);
  assert.deepEqual(f.pinCalls, [append('stored-a'), append('stored-a')]);
});

for (const status of ['streaming', 'queued', 'steered']) {
  test(`out-of-scope legacy ${status} after refusal/retry is unchanged and never pins`, async t => {
    const refusal = Object.assign(new Error('pre-admission refusal'), { code: 4094 });
    const result = { status };
    const f = await startHarness({ wire: 'legacy', request: (_, p) => p.submission_id ? Promise.reject(refusal) : Promise.resolve(result) });
    t.after(f.dispose);
    const retry = { session_id: 'runtime-a', text: 'fixture' };
    await f.gateway.request('prompt.submit', retry, DEADLINE);
    assert.deepEqual(f.pinCalls, []);
    await assert.rejects(f.submit('s'), value => value === refusal);
    assert.equal(await f.gateway.request('prompt.submit', retry, DEADLINE), result);
    assert.equal(f.calls.at(-1).args[1], retry);
    assert.deepEqual(f.pins, []);
    await f.gateway.request('prompt.submit', retry, DEADLINE);
    assert.equal(f.pinCalls.length, 0);
  });
}

test('legacy mixed canonical shape and absent journal proof are rejected', async t => {
  const refusal = Object.assign(new Error('submission_id not supported'), { code: 4000 });
  const f = await startHarness({ wire: 'legacy', request: (_, p) => p.submission_id ? Promise.reject(refusal) : Promise.resolve({ status: 'queued', ref: null }) });
  t.after(f.dispose);
  await assert.rejects(f.submit('s'), value => value === refusal);
  await f.gateway.request('prompt.submit', { session_id: 'runtime-a', text: 'fixture' }, DEADLINE);
  assert.deepEqual(f.pins, []);
  f.setJournalPresent(false);
  await assert.rejects(f.submit('s2'), value => value === refusal);
  assert.deepEqual(f.pins, []);
});

test('rejection, synchronous exception and non-promise result retain native identity', async t => {
  const error = new DOMException('fixture cancellation', 'AbortError'), value = receipt('s');
  for (const [request, verify] of [
    [() => Promise.reject(error), f => assert.rejects(f.submit('s'), e => e === error)],
    [() => { throw error; }, f => assert.throws(() => f.submit('s'), e => e === error)],
    [() => value, f => assert.equal(f.submit('s'), value)]
  ]) {
    const f = await startHarness({ request });
    t.after(f.dispose);
    await verify(f);
    assert.deepEqual(f.pinCalls, []);
  }
});

test('pin or notice errors preserve native acceptance without leaking payload', async t => {
  const f = await startHarness();
  t.after(f.dispose);
  f.host.sessions.pin = () => { throw new Error('fixture private error'); };
  assert.equal((await f.submit('s')).status, 'started');
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(JSON.stringify(f.notices), /fixture private error/);
  f.host.notify = () => { throw new Error('fixture notification error'); };
  assert.equal((await f.submit('s2')).status, 'started');
});

test('pin ownership uses live native slice stores before the next React commit', async () => {
  const { livePinSlices, writablePinId } = await evaluatePlugin({}, { namespace: true });
  const recents = [], messaging = [], cron = [], removed = new Set(), carried = {}, projectCache = {};
  const connectionId = 'local', profile = 'default', source = { connectionId, profile, gateway: 'open' };
  const own = { id: 'new', profile, connection_id: connectionId };
  const foreign = { ...own, connection_id: 'remote' };
  let liveRecents = [own], liveCron = [];
  const reads = [recents, 50, {}, messaging, cron, removed, carried, projectCache].map(value => ({ value, store: { get: () => value } }));
  reads[0].store.get = () => liveRecents;
  reads[4].store.get = () => liveCron;
  const context = { reads, slices: [recents, messaging, cron], carried, removed, projectCache, owner: connectionId, registry: { primary: connectionId } };
  const pin = () => writablePinId({ ...context, slices: livePinSlices(context) }, 'new', source);
  assert.equal(pin(), 'new', 'newly created row is available before rendering');
  liveCron = [foreign];
  assert.equal(pin(), null, 'a collision reaching a different slice before rendering blocks the pin');
  liveCron = []; liveRecents = [];
  assert.equal(pin(), null, 'a removed row is not kept alive by a committed view');
  assert.equal(livePinSlices({ ...context, reads: [...reads, ...reads] }), null);
  assert.equal(livePinSlices({ ...context, reads: reads.slice(1) }), null);
});

test('SDK write fails closed for unknown owners and cross-owner/lineage collisions', async () => {
  const { writablePinId } = await evaluatePlugin({}, { namespace: true });
  const source = { gateway: 'open', connectionId: 'local', profile: 'default' };
  const a = { id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['mid'], profile: 'default' };
  const context = { owner: 'local', registry: { primary: 'local' }, slices: [[a], [], []] };
  assert.equal(writablePinId(context, 'mid', source), 'root');
  assert.equal(writablePinId(context, 'missing', source), null);
  assert.equal(writablePinId({ ...context, registry: null }, 'tip', source), null);
  for (const twin of [{ id: 'root', profile: 'other' }, { id: 'root', profile: 'default', connection_id: 'remote' },
    { id: 'root', profile: 'default', _lineage_root_id: 'different' }]) {
    assert.equal(writablePinId({ ...context, slices: [[a], [twin], []] }, 'mid', source), null);
  }
});

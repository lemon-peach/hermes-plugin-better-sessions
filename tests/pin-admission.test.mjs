import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { DEADLINE, deferred, frame, startHarness } from './helpers.mjs';

const A = 'stored-A', B = 'stored-B';
const runtime = id => `runtime-${id}`;
const existing = ['unloaded-pin', 'older-pin'];
const pin = id => ({ id, pinned: true, index: undefined });
const onRow = (id, submission) => `publish:${id}:${submission}`;

async function admissionFixture(t, pins = existing, options = {}) {
  const rows = new Map(), replies = new Map(), watchers = new Map();
  let edge, offering;
  const f = await startHarness({ ...options, pins, pinScope: id => rows.get(id),
    watchPinRows: (_, fn) => { watchers.set(fn, offering); return () => watchers.delete(fn); },
    request: (method, params) => method === 'prompt.submit' ? replies.get(params.submission_id).promise
      : method === 'session.interrupt' ? options.stop() : Promise.resolve({ outcome: 'cancelled' }) });
  t.after(f.dispose);
  const offers = [], admissions = [], deliveries = [], attempts = [];
  const rowCount = id => Number(rows.get(id) === id || (rows.get(id)?.kind === 'unique_live' && rows.get(id).id === id));
  const nativePin = f.host.sessions.pin;
  f.host.sessions.pin = function (...args) {
    const [id, pinned, index] = args;
    const liveRows = rowCount(id);
    attempts.push({ id, pinned, index, arity: args.length, liveRows, edge });
    assert.equal(liveRows, 1, 'even an attempted SDK write must see the unique live row');
    return Reflect.apply(nativePin, this, args);
  };
  function publish(id) {
    for (const [fn, submission] of [...watchers]) {
      edge = onRow(id, submission);
      fn();
    }
  }
  return {
    ...f, watchers, offers, admissions, deliveries, attempts, rowCount,
    row(id, value = id) {
      rows.set(id, value);
      publish(id);
    },
    offerSend(id, submissionId, { fresh = false, targetRuntime = runtime(id), journal = id } = {}) {
      f.focus(targetRuntime, id);
      if (fresh) f.offer(submissionId, { draftScope: `__new__:${submissionId}`, startedStoredId: null });
      else f.offer(submissionId, { draftScope: journal });
      f.assignDraft(submissionId, journal);
      const reply = deferred(); replies.set(submissionId, reply);
      const args = frame(submissionId, { session_id: targetRuntime });
      offering = submissionId;
      let native;
      try { native = f.gateway.request('prompt.submit', args, DEADLINE); }
      finally { offering = undefined; }
      assert.equal(native, reply.promise);
      assert.equal(f.calls.at(-1).receiver, f.gateway);
      assert.equal(f.calls.at(-1).args[1], args);
      offers.push([submissionId, rowCount(id)]);
      let value;
      const admit = (sequence, changes = {}) => {
        assert.equal(value, undefined, 'one host stamp per offer');
        value = { status: 'queued', session_id: targetRuntime, ref: { session_id: targetRuntime, profile_id: 'opaque-native-owner' },
          submission_id: submissionId, admission_id: `admission-${submissionId}`, authority_epoch: 8, sequence, ...changes };
        admissions.push([submissionId, value.sequence]);
      };
      const deliver = async () => {
        assert.ok(value, 'deliver the original committed receipt');
        deliveries.push([submissionId, rowCount(id)]);
        edge = `ack:${submissionId}`;
        reply.resolve(value);
        assert.equal(await native, value);
      };
      return {
        admit, deliver,
        async accept(sequence, changes) { admit(sequence, changes); await deliver(); },
        async reject() {
          const reason = new Error('native refusal');
          reply.reject(reason);
          await assert.rejects(native, e => e === reason);
        }
      };
    },
    absent(id) { rows.delete(id); publish(id); }
  };
}

for (const phase of ['capture', 'ACK']) {
  test(`QA-01 same target: ${phase} missing row, later independently accepted existing A takes over A1`, async t => {
    const f = await admissionFixture(t);
    f.row(A);
    const first = f.offerSend(A, 'a1', { fresh: true });
    // In the ACK branch A2 is offered BEFORE B. A1 and A2 both saw the
    // native mapping, but A1's receipt arrives after the row has gone away.
    let second = phase === 'ACK' ? f.offerSend(A, 'a2') : null;
    f.absent(A);
    await first.accept(21);
    f.row(B);
    await f.offerSend(B, 'b1').accept(22);
    assert.deepEqual(f.pinCalls, [pin(B)], 'B must not wait for the unavailable A');
    second ??= f.offerSend(A, 'a2');
    await second.accept(23);
    assert.deepEqual(f.pinCalls, [pin(B)], 'neither capture nor ACK absence authorizes a bare-ID write');
    f.row(A); f.row(A);
    assertSingleWrites(f, [[B, 'ack:b1'], [A, onRow(A, 'a2')]]);
    assert.deepEqual(f.pins, [...existing, B, A]);
    assert.equal(f.calls.length, 3);
    assert.equal(f.watchers.size, 0);
  });
}

function assertSingleWrites(f, expected) {
  assert.deepEqual(f.pinCalls, expected.map(([id]) => pin(id)));
  assert.deepEqual(f.attempts, expected.map(([id, edge]) => ({ ...pin(id), arity: 2, liveRows: 1, edge })));
}

function assertFinalRank(f) {
  assert.deepEqual(f.pins, [...existing, B, A]);
  assert.equal(f.pins.filter(id => id === A).length, 1);
  assert.equal(f.rowCount(existing[0]), 0, 'the first old slot is not loaded in the native lookup');
  assert.equal(f.rowCount(existing[1]), 1, 'the other old slot is loaded');
  assert.equal(f.watchers.size, 0);
}

test('QA-01-RECOVER-BEFORE-ACK: A1 may write before the independently captured A2 gets its ACK', async t => {
  const f = await admissionFixture(t);
  f.row(existing[1]); f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'a1', { fresh: true });
  f.absent(A); await a1.accept(21);
  await f.offerSend(B, 'b').accept(22);
  const a2 = f.offerSend(A, 'a2'); a2.admit(23);
  assert.equal(f.rowCount(A), 0);
  assertSingleWrites(f, [[B, 'ack:b']]);
  f.row(A);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a1')]]);
  assert.deepEqual(f.pins, [...existing, B, A]);
  assert.deepEqual(f.deliveries, [['a1', 0], ['b', 1]], 'A1 wrote without seeing A2 ACK');
  await a2.deliver(); f.row(A);
  assert.deepEqual(f.offers, [['a1', 1], ['b', 1], ['a2', 0]]);
  assert.deepEqual(f.admissions, [['a1', 21], ['b', 22], ['a2', 23]]);
  assert.deepEqual(f.deliveries, [['a1', 0], ['b', 1], ['a2', 1]]);
  assert.deepEqual(f.calls.map(call => call.args[1].submission_id), ['a1', 'b', 'a2']);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a1')]]);
  assertFinalRank(f);
});

test('QA-01-ACK-REORDER: native offer A1/B/A2, original ACKs B/A2/A1, only A2 writes on restore', async t => {
  const f = await admissionFixture(t);
  f.row(existing[1]); f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'a1', { fresh: true }); a1.admit(21);
  const b = f.offerSend(B, 'b'); b.admit(22);
  const a2 = f.offerSend(A, 'a2'); a2.admit(23);
  f.absent(A);
  await b.deliver(); await a2.deliver();
  assertSingleWrites(f, [[B, 'ack:b']]);
  await a1.deliver();
  assertSingleWrites(f, [[B, 'ack:b']]);
  assert.deepEqual(f.offers, [['a1', 1], ['b', 1], ['a2', 1]]);
  assert.deepEqual(f.admissions, [['a1', 21], ['b', 22], ['a2', 23]]);
  assert.deepEqual(f.deliveries, [['b', 1], ['a2', 0], ['a1', 0]]);
  assert.deepEqual(f.calls.map(call => call.args[1].submission_id), ['a1', 'b', 'a2']);
  f.row(A); f.row(A);
  // Writer identity comes from the live publication callback, not a rank index.
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a2')]]);
  assertFinalRank(f);
});

test('an exact existing 0→0 capture needs no earlier offer or live waiter', async t => {
  const f = await admissionFixture(t);
  const first = f.offerSend(A, 'first-existing');
  await first.accept(21);
  assert.deepEqual(f.attempts, []);
  f.row(A);
  assertSingleWrites(f, [[A, onRow(A, 'first-existing')]]);
  assert.deepEqual(f.pins, [...existing, A]);
});

test('earlier malformed ACK reserves neither the sequence nor the admission tombstone', async t => {
  const f = await admissionFixture(t);
  f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'a1', { fresh: true }), a2 = f.offerSend(A, 'a2');
  f.absent(A);
  await f.offerSend(B, 'b').accept(22);
  await a2.accept(21, { admission_id: 'admission-a1', session_id: 'incompatible' });
  assertSingleWrites(f, [[B, 'ack:b']]);
  await a1.accept(21); f.row(A);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a1')]]);
  assert.deepEqual(f.pins, [...existing, B, A]);
});

test('exact cancel of already-proven A2 does not allow the older ACK, equal sequence, or replay to revive', async t => {
  const f = await admissionFixture(t);
  f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'a1'), a2 = f.offerSend(A, 'a2');
  f.absent(A);
  await f.offerSend(B, 'b').accept(22);
  await a2.accept(23);
  await f.gateway.request('prompt.cancel', { session_id: runtime(A), admission_id: 'admission-a2' });
  await a1.accept(21);
  f.row(A);
  await f.offerSend(A, 'equal').accept(23);
  await f.offerSend(A, 'replay').accept(24, { admission_id: 'admission-a2' });
  assertSingleWrites(f, [[B, 'ack:b']]);
  assert.deepEqual(f.pins, [...existing, B]);
  assert.equal(f.watchers.size, 0);
  await f.offerSend(A, 'new').accept(24);
  assertSingleWrites(f, [[B, 'ack:b'], [A, 'ack:new']]);
});

for (const [phase, extra] of [['before ACK', {}], ['waiting', { hold_queue: true }],
  ['explicit generation', { profile: 'default', execution_generation: 7 }], ['unknown generation', {}]]) {
  test(`Portal interrupt fences only this runtime at offer: ${phase}`, async t => {
    const stop = deferred();
    const f = await admissionFixture(t, existing, { stop: () => stop.promise });
    const submit = f.offerSend(A, 'stopped');
    submit.admit(21, phase === 'unknown generation' ? { execution_generation: null } : { status: 'started', execution_generation: 7 });
    if (phase !== 'before ACK') await submit.deliver();
    await f.offerSend(B, 'other').accept(22);
    assert.equal(f.watchers.size, 2);
    const params = Object.freeze({ session_id: runtime(A), ...extra });
    const native = f.gateway.request('session.interrupt', params);
    assert.equal(native, stop.promise);
    assert.equal(f.calls.at(-1).receiver, f.gateway);
    assert.equal(f.calls.at(-1).args[1], params);
    assert.deepEqual(f.calls.at(-1).args, ['session.interrupt', params]);
    if (phase === 'before ACK') await submit.deliver();
    f.row(A); f.row(B);
    assertSingleWrites(f, [[B, onRow(B, 'other')]]);
    assert.equal(f.watchers.size, 0);
    const next = f.offerSend(A, 'new');
    const error = new Error('native interrupt refusal');
    stop.reject(error);
    await assert.rejects(native, e => e === error);
    await next.accept(23, { status: 'started', execution_generation: 8 });
    assertSingleWrites(f, [[B, onRow(B, 'other')], [A, 'ack:new']]);
    assert.equal(f.calls.length, 4);
  });
}

test('Portal interrupt for another owner or explicit older execution cannot stop a newer waiter', async t => {
  const f = await admissionFixture(t, existing, { stop: () => Promise.resolve({}) });
  await f.offerSend(A, 'current').accept(21, { status: 'started', execution_generation: 8 });
  await f.gateway.request('session.interrupt', { session_id: runtime(A), profile: 'other' });
  await f.gateway.request('session.interrupt', { session_id: runtime(A), execution_generation: 7 });
  f.row(A);
  await f.gateway.request('session.interrupt', { session_id: runtime(A) });
  assertSingleWrites(f, [[A, onRow(A, 'current')]]);
  assert.deepEqual(f.pins, [...existing, A]);
});

test('reentrant rank notifications do not spawn another SDK call after the one append', async t => {
  const f = await admissionFixture(t);
  f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'a1', { fresh: true });
  f.absent(A); await a1.accept(21);
  await f.offerSend(B, 'b').accept(22);
  const a2 = f.offerSend(A, 'a2');
  const apply = f.host.sessions.pin;
  f.host.sessions.pin = function (...args) {
    Reflect.apply(apply, this, args);
    f.setNativeRank([...existing, B]);      // A host listener temporarily removes A.
    f.setNativeRank([...existing, B, A]);
  };
  f.row(A);
  await a2.accept(23);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a1')]]);
  assert.deepEqual(f.pins, [...existing, B, A]);
  assert.equal(f.watchers.size, 0);
});

for (const edge of ['ACK gap', 'waiting rank change', 'shorter live lineage']) {
  test(`old tip in native rank terminates the accepted ticket: ${edge}`, async t => {
    const f = await admissionFixture(t);
    const live = { kind: 'unique_live', id: A, liveId: 'tip', pinState: 'unpinned' };
    f.row(A, { ...live, pinAliases: new Set([A, 'older-tip', 'tip']) });
    const held = [existing[0], 'older-tip', existing[1]];
    f.setNativeRank(held);
    await f.offerSend(A, 'known').accept(21);
    if (edge === 'waiting rank change') f.setNativeRank(existing);
    const second = f.offerSend(A, 'second');
    if (edge === 'shorter live lineage') f.row(A, live);
    else f.absent(A);
    await second.accept(22);
    if (edge === 'waiting rank change') f.setNativeRank(held);
    f.setNativeRank(existing);
    f.row(A, live);
    assertSingleWrites(f, []);
    assert.equal(f.watchers.size, 0);
    await f.offerSend(A, 'next').accept(23);
    assertSingleWrites(f, [[A, 'ack:next']]);
    assert.deepEqual(f.pins, [...existing, A]);
  });
}

test('a returned row cannot change the already proven native live ID of a durable target', async t => {
  const f = await admissionFixture(t);
  f.row(A, { kind: 'unique_live', id: A, pinState: 'unpinned', liveId: 'original-tip' });
  const a = f.offerSend(A, 'a1', { fresh: true });
  f.absent(A); await a.accept(21);
  f.row(A, { kind: 'unique_live', id: A, pinState: 'unpinned', liveId: 'other-tip' });
  f.row(A, { kind: 'unique_live', id: A, pinState: 'unpinned', liveId: 'original-tip' });
  assert.deepEqual(f.attempts, []);
  assert.equal(f.watchers.size, 0);
});

test('compression: rotated row retires old offers but keeps the high-water mark and replay memory', async t => {
  const f = await admissionFixture(t);
  f.row(A);
  await f.offerSend(A, 'first').accept(21);
  f.setNativeRank(existing);
  const old = f.offerSend(A, 'old'), pending = f.offerSend(A, 'pending');
  f.absent(A);
  await old.accept(24);
  assert.equal(f.watchers.size, 2);
  f.row(A, { kind: 'unique_live', id: A, liveId: 'new-tip', pinState: 'unpinned', pinAliases: new Set([A, 'new-tip']) });
  assert.equal(f.watchers.size, 0, 'neither pre-rotation ticket may follow the new row');
  await pending.accept(25);
  await f.offerSend(A, 'lower').accept(23);
  await f.offerSend(A, 'replay').accept(26, { admission_id: 'admission-old' });
  assertSingleWrites(f, [[A, 'ack:first']]);
  await f.offerSend(A, 'next').accept(27);
  assertSingleWrites(f, [[A, 'ack:first'], [A, 'ack:next']]);
  assert.deepEqual(f.pins, [...existing, A]);
  assert.equal(f.watchers.size, 0);
});

test('a different focus runtime without a changed native mapping does not suppress a valid older ticket', async t => {
  const f = await admissionFixture(t);
  const row = { kind: 'unique_live', id: A, pinState: 'unpinned', liveId: 'unchanged-tip' };
  f.row(A, row); f.row(B);
  const a1 = f.offerSend(A, 'a1', { fresh: true });
  await f.offerSend(A, 'wrong-runtime-live', { targetRuntime: 'not-the-proven-runtime' }).accept(23);
  await f.offerSend(B, 'b').accept(22);
  f.absent(A); await a1.accept(21);
  assertSingleWrites(f, [[B, 'ack:b']]);
  f.row(A, row);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'a1')]]);
});

function desktopFences() {
  const listeners = new Map(), attributes = [];
  const view = {
    addEventListener(type, fn, capture) { assert.equal(capture, true); listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); }
  };
  const document = { defaultView: view, documentElement: { hasAttribute: () => false } };
  const context = vm.createContext({ document, setTimeout, clearTimeout, MutationObserver: class {
    observe(target, config) {
      assert.equal(target, document.documentElement);
      attributes.push(...config.attributeFilter);
    }
    disconnect() {}
    takeRecords() { return []; }
  } });
  return { context, attributes, listeners };
}

async function launchFixture(t) {
  const ui = desktopFences();
  // Exercise the packaged branch without asking the bridge for any IPC or
  // allowing an ACK to substitute for an actual launch descriptor.
  ui.context.window = { hermesDesktop: { getConnection: assert.fail } };
  const f = await admissionFixture(t, existing, { context: ui.context });
  const launch = { profile: 'default', connectionId: 'local', mode: 'local', authMode: 'native',
    gatewayEndpoint: { instance_id: 'instance-1', profile_id: 'opaque-native-owner', authority_epoch: 8, runtime_protocol: 1 } };
  let descriptor = launch;
  f.gateway.dialTarget = () => descriptor;
  f.gateway.isDesktopLocal = () => true;
  f.gateway.connectionGeneration = 1;
  return { ...f, ui, launch, setDescriptor(value) { descriptor = value; } };
}

test('append-pin observer retains shell and route fences without guessing row gestures', async t => {
  const f = await launchFixture(t);
  assert.deepEqual(f.ui.attributes, ['data-route-covered', 'data-shell']);
  assert.equal(f.ui.listeners.size, 0);
  f.row(A);
  await f.offerSend(A, 'ordinary').accept(21);
  assertSingleWrites(f, [[A, 'ack:ordinary']]);
});

test('native launch descriptor, not first ACK, attests the opaque owner and authority epoch', async t => {
  const f = await launchFixture(t);
  f.row(A); f.row(B);
  const a1 = f.offerSend(A, 'valid-a1', { fresh: true }), a2 = f.offerSend(A, 'unattested-a2');
  f.absent(A);
  await a2.accept(99, { authority_epoch: 9 });
  await f.offerSend(B, 'b').accept(22);
  await a1.accept(21); f.row(A);
  assertSingleWrites(f, [[B, 'ack:b'], [A, onRow(A, 'valid-a1')]]);
  assert.deepEqual(f.pins, [...existing, B, A]);
});

for (const kind of ['missing', 'served-secondary', 'new-instance', 'new-dial']) {
  test(`an open renderer socket with ${kind} authority evidence cannot renew an old write`, async t => {
    const f = await launchFixture(t);
    await f.offerSend(A, 'a1').accept(21);
    assert.equal(f.watchers.size, 1);
    if (kind === 'missing') f.setDescriptor(null);
    if (kind === 'served-secondary') f.setDescriptor({ ...f.launch, gatewayEndpoint: { ...f.launch.gatewayEndpoint, control_home: 'other-owner' } });
    if (kind === 'new-instance') f.setDescriptor({ ...f.launch, gatewayEndpoint: { ...f.launch.gatewayEndpoint, instance_id: 'replaced' } });
    if (kind === 'new-dial') f.gateway.connectionGeneration = 2;
    f.row(A);
    f.setDescriptor(f.launch);
    f.gateway.connectionGeneration = 1;
    f.row(A);
    await f.offerSend(A, 'not-a-new-dial').accept(22);
    assert.deepEqual(f.attempts, []);
    assert.equal(f.watchers.size, 0);
  });
}

for (const [name, change] of Object.entries({
  rejected: null, duplicate: { admission_id: 'admission-a1' }, terminal: { status: 'terminal' }, cancelled: { cancelled: true },
  forwarded: { forwarded: true }, oldSequence: { sequence: 20 }, usedSequence: { sequence: 22 }, noSequence: { sequence: undefined },
  noEpoch: { authority_epoch: undefined }, differentEpoch: { authority_epoch: 9 },
  differentOpaqueOwner: { ref: { session_id: runtime(A), profile_id: 'default' } }
})) {
  test(`new-looking ${name} result cannot supersede a separately valid pending A1`, async t => {
    const f = await admissionFixture(t);
    await f.offerSend(A, 'a1', { fresh: true }).accept(21);
    f.row(B);
    await f.offerSend(B, 'b1').accept(22);
    const a2 = f.offerSend(A, 'a2');
    if (change) await a2.accept(23, change);
    else await a2.reject();
    assertSingleWrites(f, [[B, 'ack:b1']]);
    f.row(A);
    assertSingleWrites(f, [[B, 'ack:b1'], [A, onRow(A, 'a1')]]);
    assert.deepEqual(f.pins, [...existing, B, A]);
    assert.equal(f.watchers.size, 0);
  });
}

test('the existing absent-path requires its own exact journal and runtime mapping', async t => {
  const f = await admissionFixture(t);
  await f.offerSend(A, 'a1', { fresh: true }).accept(21);
  f.row(B);
  await f.offerSend(B, 'b1').accept(22);
  await f.offerSend(A, 'wrong-journal', { journal: B }).accept(23);
  await f.offerSend(A, 'wrong-runtime', { targetRuntime: 'other-runtime' }).accept(24);
  f.row(A);
  assertSingleWrites(f, [[B, 'ack:b1'], [A, onRow(A, 'a1')]]);
});

test('with two live targets each receipt appends at its write time, regardless of cross-target sequence', async t => {
  const f = await admissionFixture(t);
  f.row(A); f.row(B);
  const a = f.offerSend(A, 'a1'), b = f.offerSend(B, 'b1');
  await b.accept(22); await a.accept(21);
  assertSingleWrites(f, [[B, 'ack:b1'], [A, 'ack:a1']]);
  assert.deepEqual(f.pins, [...existing, B, A]);
});

test('late older ACK cannot execute or replace a newer same-target intent', async t => {
  const f = await admissionFixture(t);
  f.row(A);
  const a1 = f.offerSend(A, 'a1'), a2 = f.offerSend(A, 'a2');
  await a2.accept(23);
  f.setNativeRank([...existing]); // Not pinned when the obsolete ACK arrives.
  await a1.accept(21);
  assertSingleWrites(f, [[A, 'ack:a2']]);
  assert.equal(f.watchers.size, 0);
});

test('a new send after unpin may wait through ACK absence with its own live capture', async t => {
  const f = await admissionFixture(t);
  f.row(A); f.row(B);
  await f.offerSend(A, 'a1').accept(21);
  await f.offerSend(B, 'b1').accept(22);
  f.setNativeRank([...existing, B]);
  const a2 = f.offerSend(A, 'a2');
  f.absent(A);
  await a2.accept(23);
  assertSingleWrites(f, [[A, 'ack:a1'], [B, 'ack:b1']]);
  assert.equal(f.watchers.size, 1);
  f.row(A);
  assertSingleWrites(f, [[A, 'ack:a1'], [B, 'ack:b1'], [A, onRow(A, 'a2')]]);
  assert.deepEqual(f.pins, [...existing, B, A]);
  assert.equal(f.watchers.size, 0);
});

for (const phase of ['before ACK', 'after ACK']) {
  for (const movement of ['unpin', 'reorder']) {
    test(`absent A uses the rank at its acceptance: native ${movement} ${phase}`, async t => {
      const f = await admissionFixture(t, [existing[0], A, existing[1]]);
      await f.offerSend(A, 'a1', { fresh: true }).accept(21);
      f.row(B);
      await f.offerSend(B, 'b1').accept(22);
      const a2 = f.offerSend(A, 'a2');
      if (phase === 'after ACK') await a2.accept(23);
      const manual = movement === 'unpin' ? [B, ...existing] : [B, ...existing, A];
      f.setNativeRank(manual);
      if (phase === 'before ACK') await a2.accept(23);
      const pendingAppend = phase === 'before ACK' && movement === 'unpin';
      assertSingleWrites(f, [[B, 'ack:b1']]);
      assert.equal(f.watchers.size, Number(pendingAppend));
      f.row(A);
      const writes = [[B, 'ack:b1']];
      if (pendingAppend) writes.push([A, onRow(A, 'a2')]);
      assertSingleWrites(f, writes);
      assert.deepEqual(f.pins, pendingAppend ? [...manual, A] : manual);
      assert.equal(f.watchers.size, 0);
      await f.offerSend(A, 'a3').accept(24);
      if (phase === 'after ACK' && movement === 'unpin') writes.push([A, 'ack:a3']);
      assertSingleWrites(f, writes);
      assert.deepEqual(f.pins, manual.includes(A) ? manual : [...manual, A]);
    });
  }
}

for (const cancelled of ['a1', 'a2']) {
  test(`exact cancel of ${cancelled} after takeover never reactivates a retired ticket`, async t => {
    const f = await admissionFixture(t);
    await f.offerSend(A, 'a1', { fresh: true }).accept(21);
    f.row(B);
    await f.offerSend(B, 'b1').accept(22);
    await f.offerSend(A, 'a2').accept(23);
    const res = await f.gateway.request('prompt.cancel', { session_id: runtime(A), admission_id: `admission-${cancelled}` });
    assert.equal(res.outcome, 'cancelled');
    f.row(A);
    await f.offerSend(A, 'replay-a1').accept(21, { admission_id: 'admission-a1' });
    await f.offerSend(A, 'replay-a2').accept(23, { admission_id: 'admission-a2' });
    assertSingleWrites(f, cancelled === 'a2' ? [[B, 'ack:b1']] : [[B, 'ack:b1'], [A, onRow(A, 'a2')]]);
    assert.equal(f.watchers.size, 0);
  });
}

for (const [name, breakProof] of Object.entries({
  'read index becomes unknown': f => f.row(A, { kind: 'unknown' }),
  'write index becomes ambiguous': f => f.row(A, null),
  'durable resolution changes': f => f.row(A, 'other-root'),
  'rank becomes ambiguous': f => f.setNativeRank([B, B]),
  'socket-only redial': f => { f.gateway.transitionSocket('closed'); f.gateway.transitionSocket('open'); },
  'profile round trip': f => { f.state.profile.set('other'); f.state.profile.set('default'); },
  'connection round trip': f => { f.state.connectionId.set('elsewhere'); f.state.connectionId.set('local'); },
  'dispose': f => f.dispose(),
  'classic round trip': f => { f.setPortal(false); f.setPortal(true); }
})) {
  test(`an accepted A2 cannot survive when ${name}`, async t => {
    const f = await admissionFixture(t);
    await f.offerSend(A, 'a1', { fresh: true }).accept(21);
    f.row(B);
    await f.offerSend(B, 'b1').accept(22);
    await f.offerSend(A, 'a2').accept(23);
    breakProof(f);
    f.setNativeRank([...existing, B]); f.row(A);
    assertSingleWrites(f, [[B, 'ack:b1']]);
    assert.equal(f.watchers.size, 0);
  });
}

test('the kept Portal chat cannot execute A2 after a cover/uncover round trip', async t => {
  let hasCover = false, publishRoute;
  const context = vm.createContext({ setTimeout, clearTimeout, document: { documentElement: { hasAttribute: () => hasCover } },
    MutationObserver: class { constructor(notify) { publishRoute = notify; } observe() {} disconnect() {} } });
  const f = await admissionFixture(t, existing, { context });
  await f.offerSend(A, 'a1', { fresh: true }).accept(21);
  await f.offerSend(A, 'a2').accept(22);
  hasCover = true; publishRoute();
  hasCover = false; publishRoute();
  f.row(A);
  assert.deepEqual(f.pinCalls, []);
  assert.equal(f.watchers.size, 0);
});

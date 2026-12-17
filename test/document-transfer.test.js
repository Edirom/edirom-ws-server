const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransferRegistry, MAX_PENDING_PER_SENDER } = require('../src/document-transfer');
const { getProtocol } = require('./helpers');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const client = (id, status = 'connected') => ({ id, status, ws: status === 'connected' ? {} : null, metadata: { name: id } });

async function registry({ timeoutMs = 1000, onTimeout = () => {} } = {}) {
    const protocol = await getProtocol();
    const reasons = protocol.TRANSFER_FAILURE_REASONS;
    const transfers = createTransferRegistry({ timeoutMs, onTimeout, limits: protocol.TRANSFER_LIMITS, reasons });
    return { transfers, reasons, limits: protocol.TRANSFER_LIMITS };
}

test('a valid transfer is registered and resolved once by its target', async (t) => {
    const { transfers } = await registry();
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    const { transfer, error } = transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 't1', link: 'xmldb:exist:///db/doc.xml#m1' });
    assert.equal(error, undefined);
    assert.equal(transfer.target, bob);
    assert.equal(transfers.size(), 1);

    assert.equal(transfers.resolve('t1', alice, { opened: true }), null, 'the sender cannot answer its own transfer');
    const result = transfers.resolve('t1', bob, { opened: true, returnLink: 'xmldb:exist:///db/other.xml' });
    assert.equal(result.opened, true);
    assert.equal(result.returnLink, 'xmldb:exist:///db/other.xml');
    assert.equal(transfers.size(), 0);
    assert.equal(transfers.resolve('t1', bob, { opened: true }), null, 'answered only once');
});

test('start refuses malformed requests, unknown/own/reconnecting targets and reused ids', async (t) => {
    const { transfers, reasons, limits } = await registry();
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    const base = { sessionId: 'S', sender: alice, target: bob, transferId: 't', link: 'xmldb:exist:///db/doc.xml' };

    assert.equal(transfers.start({ ...base, link: '' }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, link: 42 }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, link: 'x'.repeat(limits.maxLinkLength + 1) }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, transferId: 'x'.repeat(limits.maxTransferIdLength + 1) }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, transferId: undefined }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, target: undefined }).error, reasons.targetNotFound);
    assert.equal(transfers.start({ ...base, target: alice }).error, reasons.invalid);
    assert.equal(transfers.start({ ...base, target: client('carol', 'reconnecting') }).error, reasons.targetUnavailable);
    assert.equal(transfers.size(), 0);

    assert.ok(transfers.start(base).transfer);
    assert.equal(transfers.start(base).error, reasons.invalid, 'a transferId in use is refused');
});

test('a sender cannot pile up unlimited pending transfers', async (t) => {
    const { transfers, reasons } = await registry();
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    for (let i = 0; i < MAX_PENDING_PER_SENDER; i++) {
        assert.ok(transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: `t${i}`, link: 'xmldb:exist:///d.xml' }).transfer);
    }
    assert.equal(transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 'one-more', link: 'xmldb:exist:///d.xml' }).error, reasons.invalid);
});

test('a rejection keeps the target reason but never exchanges a document', async (t) => {
    const { transfers } = await registry();
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 't', link: 'xmldb:exist:///d.xml' });
    const result = transfers.resolve('t', bob, { opened: false, reason: 'notReady', returnLink: 'xmldb:exist:///other.xml' });
    assert.equal(result.opened, false);
    assert.equal(result.reason, 'notReady');
    assert.equal(result.returnLink, null);
});

test('oversized or non-string answer fields are dropped', async (t) => {
    const { transfers, limits } = await registry();
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 't', link: 'xmldb:exist:///d.xml' });
    const result = transfers.resolve('t', bob, { opened: true, returnLink: 'x'.repeat(limits.maxLinkLength + 1) });
    assert.equal(result.returnLink, null);
    transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 'u', link: 'xmldb:exist:///d.xml' });
    assert.equal(transfers.resolve('u', bob, { opened: 'yes', reason: { evil: true } }).reason, null);
});

test('an unanswered transfer times out exactly once', async () => {
    const timedOut = [];
    const { transfers } = await registry({ timeoutMs: 20, onTimeout: (transfer) => timedOut.push(transfer.transferId) });
    const alice = client('alice');
    const bob = client('bob');
    transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 't', link: 'xmldb:exist:///d.xml' });
    await sleep(60);
    assert.deepEqual(timedOut, ['t']);
    assert.equal(transfers.size(), 0);
    assert.equal(transfers.resolve('t', bob, { opened: true }), null, 'a late answer is ignored');
});

test('endFor returns the transfers a gone client was the target of and drops the ones it sent', async (t) => {
    const timedOut = [];
    const { transfers } = await registry({ timeoutMs: 30, onTimeout: (transfer) => timedOut.push(transfer.transferId) });
    t.after(() => transfers.clear());
    const alice = client('alice');
    const bob = client('bob');
    const carol = client('carol');
    transfers.start({ sessionId: 'S', sender: alice, target: bob, transferId: 'toBob', link: 'xmldb:exist:///d.xml' });
    transfers.start({ sessionId: 'S', sender: bob, target: carol, transferId: 'fromBob', link: 'xmldb:exist:///d.xml' });
    transfers.start({ sessionId: 'S', sender: alice, target: carol, transferId: 'aliceCarol', link: 'xmldb:exist:///d.xml' });

    const ended = transfers.endFor(bob);
    assert.deepEqual(ended.map(tr => tr.transferId), ['toBob']);
    assert.equal(transfers.size(), 1, 'only the transfer bob takes no part in is left');
    await sleep(60);
    assert.deepEqual(timedOut, ['aliceCarol'], 'ended transfers never time out later');
});

test('dropSession and clear remove transfers without reporting them', async () => {
    const timedOut = [];
    const { transfers } = await registry({ timeoutMs: 20, onTimeout: (transfer) => timedOut.push(transfer.transferId) });
    const [a, b] = [client('a'), client('b')];
    transfers.start({ sessionId: 'S1', sender: a, target: b, transferId: 's1', link: 'xmldb:exist:///d.xml' });
    transfers.start({ sessionId: 'S2', sender: a, target: b, transferId: 's2', link: 'xmldb:exist:///d.xml' });
    transfers.dropSession('S1');
    assert.equal(transfers.size(), 1);
    transfers.clear();
    assert.equal(transfers.size(), 0);
    await sleep(50);
    assert.deepEqual(timedOut, []);
});

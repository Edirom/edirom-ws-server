const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/app');
const { listen, connectClient } = require('./helpers');

const LINK = 'xmldb:exist:///db/apps/edition/sources/source1.xml#measure12';

async function startServer(t, limits = {}) {
    const { server, wss, messageRouter } = await createServer({ limits: { reconnectGraceMs: 5000, ...limits } });
    const port = await listen(server);
    t.after(() => {
        wss.clients.forEach((ws) => ws.terminate());
        server.close();
    });
    return { port, messageRouter };
}

// Waits for the next message of the given `response`, skipping others (member list updates, toasts' triggers).
async function nextResponse(client, response) {
    for (;;) {
        const msg = await client.next();
        if (msg.response === response) return msg;
    }
}

async function trio(port) {
    const alice = await connectClient(port, '/?clientName=Alice&deviceType=desktop');
    const joinedAlice = await alice.next();
    const sessionId = joinedAlice.sessionId;
    const bob = await connectClient(port, `/?sessionId=${sessionId}&clientName=Bob&deviceType=mobile`);
    const joinedBob = await nextResponse(bob, 'sessionJoined');
    const carol = await connectClient(port, `/?sessionId=${sessionId}&clientName=Carol&deviceType=tablet`);
    const joinedCarol = await nextResponse(carol, 'sessionJoined');
    return { alice, bob, carol, sessionId, ids: { alice: joinedAlice.clientId, bob: joinedBob.clientId, carol: joinedCarol.clientId }, joinedBob };
}

const send = (client, obj) => client.ws.send(JSON.stringify(obj));

test('a delivered document reaches its target and the sender learns it with the exchanged document', async (t) => {
    const { port, messageRouter } = await startServer(t);
    const { alice, bob, ids } = await trio(port);

    send(alice, { message: 'sendDocument', transferId: 'tr-1', targetClientId: ids.bob, link: LINK });
    const incoming = await nextResponse(bob, 'incomingDocument');
    assert.deepEqual(incoming, { response: 'incomingDocument', transferId: 'tr-1', fromClientId: ids.alice, fromName: 'Alice', link: LINK });
    assert.equal(messageRouter.pendingTransfers(), 1);

    send(bob, { message: 'documentResult', transferId: 'tr-1', opened: true, returnLink: 'xmldb:exist:///db/apps/edition/texts/t.xml#p3' });
    const result = await nextResponse(alice, 'documentTransferResult');
    assert.equal(result.transferId, 'tr-1');
    assert.equal(result.delivered, true);
    assert.equal(result.reason, null);
    assert.equal(result.returnLink, 'xmldb:exist:///db/apps/edition/texts/t.xml#p3');
    assert.equal(result.targetName, 'Bob');
    assert.equal(messageRouter.pendingTransfers(), 0);
});

test('a target that cannot open the document makes the transfer fail as rejected', async (t) => {
    const { port } = await startServer(t);
    const { alice, bob, ids } = await trio(port);
    send(alice, { message: 'sendDocument', transferId: 'tr-2', targetClientId: ids.bob, link: LINK });
    await nextResponse(bob, 'incomingDocument');
    send(bob, { message: 'documentResult', transferId: 'tr-2', opened: false, reason: 'notReady' });
    const result = await nextResponse(alice, 'documentTransferResult');
    assert.equal(result.delivered, false);
    assert.equal(result.reason, 'rejected');
    assert.equal(result.detail, 'notReady');
});

test('only the target can answer a transfer', async (t) => {
    const { port, messageRouter } = await startServer(t);
    const { alice, bob, carol, ids } = await trio(port);
    send(alice, { message: 'sendDocument', transferId: 'tr-3', targetClientId: ids.bob, link: LINK });
    await nextResponse(bob, 'incomingDocument');
    send(carol, { message: 'documentResult', transferId: 'tr-3', opened: true });
    send(alice, { message: 'documentResult', transferId: 'tr-3', opened: true });
    // Give the server time to (not) act on them, then let the real target answer.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(messageRouter.pendingTransfers(), 1);
    send(bob, { message: 'documentResult', transferId: 'tr-3', opened: true });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).delivered, true);
});

test('unknown targets, the sender itself and malformed requests are refused right away', async (t) => {
    const { port } = await startServer(t);
    const { alice, ids } = await trio(port);

    send(alice, { message: 'sendDocument', transferId: 'a', targetClientId: 'nobody', link: LINK });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).reason, 'targetNotFound');
    send(alice, { message: 'sendDocument', transferId: 'b', targetClientId: ids.alice, link: LINK });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).reason, 'invalid');
    send(alice, { message: 'sendDocument', transferId: 'c', targetClientId: ids.bob, link: 'x'.repeat(5000) });
    const oversized = await nextResponse(alice, 'documentTransferResult');
    assert.equal(oversized.transferId, 'c');
    assert.equal(oversized.reason, 'invalid');
});

test('a member of another session is not a valid target', async (t) => {
    const { port } = await startServer(t);
    const { alice } = await trio(port);
    const dave = await connectClient(port, '/?clientName=Dave&deviceType=desktop');
    const joinedDave = await dave.next();
    send(alice, { message: 'sendDocument', transferId: 'x', targetClientId: joinedDave.clientId, link: LINK });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).reason, 'targetNotFound');
});

test('a reconnecting target is refused, and a target dropping mid-transfer fails it as targetLeft', async (t) => {
    const { port } = await startServer(t);
    const { alice, bob, carol, ids } = await trio(port);

    send(alice, { message: 'sendDocument', transferId: 'mid', targetClientId: ids.carol, link: LINK });
    await nextResponse(carol, 'incomingDocument');
    carol.ws.close(); // e.g. a page reload: carol becomes 'reconnecting'
    const left = await nextResponse(alice, 'documentTransferResult');
    assert.equal(left.transferId, 'mid');
    assert.equal(left.reason, 'targetLeft');

    send(alice, { message: 'sendDocument', transferId: 'later', targetClientId: ids.carol, link: LINK });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).reason, 'targetUnavailable');

    // A target leaving on purpose fails its transfers the same way.
    send(alice, { message: 'sendDocument', transferId: 'leave', targetClientId: ids.bob, link: LINK });
    await nextResponse(bob, 'incomingDocument');
    send(bob, { message: 'removeClient', clientId: ids.bob });
    assert.equal((await nextResponse(alice, 'documentTransferResult')).reason, 'targetLeft');
});

test('a target that never answers makes the transfer time out', async (t) => {
    const { port, messageRouter } = await startServer(t, { documentTransferTimeoutMs: 80 });
    const { alice, bob, ids } = await trio(port);
    send(alice, { message: 'sendDocument', transferId: 'slow', targetClientId: ids.bob, link: LINK });
    await nextResponse(bob, 'incomingDocument');
    const result = await nextResponse(alice, 'documentTransferResult');
    assert.equal(result.reason, 'timeout');
    assert.equal(result.targetName, 'Bob');
    assert.equal(messageRouter.pendingTransfers(), 0);

    // A late answer changes nothing and reaches nobody.
    send(bob, { message: 'documentResult', transferId: 'slow', opened: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(messageRouter.pendingTransfers(), 0);
});

test('dissolving the session drops its pending transfers', async (t) => {
    const { port, messageRouter } = await startServer(t);
    const { alice, bob, ids } = await trio(port);
    send(alice, { message: 'sendDocument', transferId: 'd', targetClientId: ids.bob, link: LINK });
    await nextResponse(bob, 'incomingDocument');
    send(alice, { message: 'dissolveSession' });
    await nextResponse(alice, 'sessionDissolved');
    assert.equal(messageRouter.pendingTransfers(), 0);
});

test('a client speaking protocol version 2 is refused', async (t) => {
    const { port } = await startServer(t);
    const old = await connectClient(port, '/?clientName=Old&deviceType=desktop', { protocolVersion: 2 });
    const msg = await old.next();
    assert.equal(msg.response, 'error');
    assert.equal(msg.reason, 'protocolMismatch');
    assert.equal(msg.serverVersion, 3);
});

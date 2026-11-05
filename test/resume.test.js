const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/app');
const { listen, connectClient } = require('./helpers');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Boots a real server; `graceMs` is how long a dropped member's place is held.
async function startServer(t, graceMs, extraLimits = {}) {
    const { server, wss, sessionStore } = await createServer({ limits: { reconnectGraceMs: graceMs, ...extraLimits } });
    const port = await listen(server);
    // Sockets a test leaves open would keep server.close() (and the test run) waiting.
    t.after(() => {
        wss.clients.forEach((ws) => ws.terminate());
        server.close();
    });
    return { port, sessionStore };
}

// Alice creates a session and Bob joins it; both initial message queues are drained.
async function aliceAndBob(port) {
    const alice = await connectClient(port, '/?clientName=Alice&deviceType=desktop');
    const joinedAlice = await alice.next();
    const bob = await connectClient(port, `/?sessionId=${joinedAlice.sessionId}&clientName=Bob&deviceType=mobile`);
    const joinedBob = await bob.next();
    await bob.next(); // syncState
    await alice.next(); // clientConnected
    return { alice, bob, sessionId: joinedAlice.sessionId, joinedAlice, joinedBob };
}

const statusOf = (msg, clientId) => msg.sessionData.sessionMembers.find((m) => m.id === clientId)?.status;

test('sessionJoined hands every member a private resume token', async (t) => {
    const { port } = await startServer(t, 5000);
    const { joinedAlice, joinedBob } = await aliceAndBob(port);
    assert.equal(typeof joinedAlice.resumeToken, 'string');
    assert.equal(typeof joinedBob.resumeToken, 'string');
    assert.notEqual(joinedAlice.resumeToken, joinedBob.resumeToken);
    assert.equal(joinedAlice.resumed, false);
    // The token is private: it is not part of what other members get to see.
    assert.ok(!JSON.stringify(joinedBob.sessionData).includes(joinedAlice.resumeToken));
});

test('a member returning within the grace period resumes silently', async (t) => {
    const { port } = await startServer(t, 5000);
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    const reconnecting = await alice.next();
    assert.equal(reconnecting.response, 'sessionDataUpdated');
    assert.equal(statusOf(reconnecting, joinedBob.clientId), 'reconnecting');

    const bob2 = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Bob&deviceType=mobile`);
    const resumed = await bob2.next();
    assert.equal(resumed.response, 'sessionJoined');
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.clientId, joinedBob.clientId, 'same member, not a new one');
    assert.notEqual(resumed.resumeToken, joinedBob.resumeToken, 'the token is renewed on every connection');
    assert.equal(resumed.sessionData.sessionMembers.length, 2);

    const back = await alice.next();
    assert.equal(back.response, 'sessionDataUpdated');
    assert.equal(statusOf(back, joinedBob.clientId), 'connected');

    // The resumed page gets its initial syncState (nothing was ever set for it, so empty).
    assert.deepEqual(await bob2.next(), { type: 'syncState', payload: { patch: {} } });

    // Neither a leave nor a join was announced: the very next thing each side sees is the state change that follows.
    bob2.ws.send(JSON.stringify({ type: 'updateState', payload: { patch: { edition: 'ed-1' }, cause: 'user' } }));
    assert.deepEqual(await alice.next(), { type: 'syncState', payload: { patch: { edition: 'ed-1' } } });
    alice.ws.send(JSON.stringify({ type: 'updateState', payload: { patch: { work: 'w-1' }, cause: 'user' } }));
    assert.deepEqual(await bob2.next(), { type: 'syncState', payload: { patch: { work: 'w-1' } } });

    alice.ws.close();
    bob2.ws.close();
});

test('state changed by others while a member is away is kept for it', async (t) => {
    const { port, sessionStore } = await startServer(t, 5000);
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    await alice.next(); // reconnecting
    alice.ws.send(JSON.stringify({ type: 'updateState', payload: { patch: { edition: 'ed-2' }, cause: 'user' } }));
    await sleep(50);

    // Nothing could be sent to the absent member, but its stored state follows the session ...
    assert.equal(sessionStore.findClient(sessionId, joinedBob.clientId).state.edition, 'ed-2');

    // ... and it is what the returning page is brought back to.
    const bob2 = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Bob&deviceType=mobile`);
    assert.equal((await bob2.next()).resumed, true);
    assert.deepEqual(await bob2.next(), { type: 'syncState', payload: { patch: { edition: 'ed-2' } } });
    alice.ws.close();
});

test('a member that does not return is removed once the grace period is over', async (t) => {
    const { port } = await startServer(t, 150);
    const { alice, bob, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    const reconnecting = await alice.next();
    assert.equal(statusOf(reconnecting, joinedBob.clientId), 'reconnecting');

    const left = await alice.next();
    assert.equal(left.response, 'clientDisconnected');
    assert.equal(left.clientData.id, joinedBob.clientId);
    assert.equal(left.sessionData.sessionMembers.length, 1);
    alice.ws.close();
});

test('a session whose only member is reloading survives the grace period and is then removed', async (t) => {
    const { port, sessionStore } = await startServer(t, 200);
    const alice = await connectClient(port, '/?clientName=Alice&deviceType=desktop');
    const joined = await alice.next();
    alice.ws.close();
    await sleep(60);
    assert.equal(sessionStore.count(), 1, 'the session is still there while the place is held');

    // A returning page with its token resumes the session ...
    const alice2 = await connectClient(port, `/?sessionId=${joined.sessionId}&resumeToken=${joined.resumeToken}&clientName=Alice&deviceType=desktop`);
    const resumed = await alice2.next();
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.clientId, joined.clientId);
    assert.equal(sessionStore.count(), 1);
    await sleep(300);
    assert.equal(sessionStore.count(), 1, 'the pending timer was cancelled by the resume');

    // ... and one that never returns takes the session with it.
    alice2.ws.close();
    await sleep(60);
    assert.equal(sessionStore.count(), 1);
    await sleep(300);
    assert.equal(sessionStore.count(), 0);
});

test('without a valid token the connection joins as a new member', async (t) => {
    const { port } = await startServer(t, 5000);
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    // Token of a member that is still connected (e.g. a duplicated tab): no takeover.
    const dup = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Dup&deviceType=mobile`);
    const dupJoined = await dup.next();
    assert.equal(dupJoined.response, 'sessionJoined');
    assert.equal(dupJoined.resumed, false);
    assert.notEqual(dupJoined.clientId, joinedBob.clientId);
    assert.equal(dupJoined.sessionData.sessionMembers.length, 3);
    assert.equal((await dup.next()).type, 'syncState');
    assert.equal((await alice.next()).response, 'clientConnected');
    assert.equal((await bob.next()).response, 'clientConnected');

    // A wrong token and a missing token are no errors either.
    bob.ws.close();
    assert.equal(statusOf(await alice.next(), joinedBob.clientId), 'reconnecting');
    for (const query of [`resumeToken=nope`, ``]) {
        const stranger = await connectClient(port, `/?sessionId=${sessionId}&${query}&clientName=Eve&deviceType=mobile`);
        const joined = await stranger.next();
        assert.equal(joined.response, 'sessionJoined');
        assert.equal(joined.resumed, false);
        assert.notEqual(joined.clientId, joinedBob.clientId);
        stranger.ws.close();
    }
    alice.ws.close();
    dup.ws.close();
});

test('a used-up resume token cannot be replayed', async (t) => {
    const { port } = await startServer(t, 5000);
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    await alice.next(); // reconnecting
    const bob2 = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Bob&deviceType=mobile`);
    assert.equal((await bob2.next()).resumed, true);
    await bob2.next(); // syncState
    await alice.next(); // connected again
    bob2.ws.close();
    await alice.next(); // reconnecting again

    // The first token is stale now; only the renewed one works.
    const replay = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Bob&deviceType=mobile`);
    assert.equal((await replay.next()).resumed, false);
    alice.ws.close();
    replay.ws.close();
});

test('leaving or being removed on purpose is immediate, with no grace period', async (t) => {
    const { port } = await startServer(t, 5000);
    const { alice, bob, joinedBob } = await aliceAndBob(port);

    bob.ws.send(JSON.stringify({ message: 'removeClient', clientId: joinedBob.clientId }));
    assert.deepEqual(await bob.next(), { response: 'clientRemoved' });
    const left = await alice.next();
    assert.equal(left.response, 'clientDisconnected', 'no reconnecting phase for a deliberate leave');
    assert.equal(left.clientData.id, joinedBob.clientId);
    alice.ws.close();
});

test('a member waiting to return still counts towards the session capacity', async (t) => {
    const { port } = await startServer(t, 5000, { maxClientsPerSession: 2 });
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    await alice.next(); // reconnecting

    const third = await connectClient(port, `/?sessionId=${sessionId}&clientName=Carl&deviceType=mobile`);
    assert.deepEqual(await third.next(), { response: 'error', reason: 'sessionFull' });

    // Bob's place was kept for him all along.
    const bob2 = await connectClient(port, `/?sessionId=${sessionId}&resumeToken=${joinedBob.resumeToken}&clientName=Bob&deviceType=mobile`);
    assert.equal((await bob2.next()).resumed, true);
    alice.ws.close();
    bob2.ws.close();
});

test('dissolving a session cancels the pending grace timers', async (t) => {
    const { port, sessionStore } = await startServer(t, 5000);
    const { alice, bob, sessionId, joinedBob } = await aliceAndBob(port);

    bob.ws.close();
    await alice.next(); // reconnecting
    const pending = sessionStore.findClient(sessionId, joinedBob.clientId);
    assert.ok(pending.graceTimer, 'a timer is running for the absent member');

    alice.ws.send(JSON.stringify({ message: 'dissolveSession' }));
    assert.deepEqual(await alice.next(), { response: 'sessionDissolved' });
    assert.equal(pending.graceTimer, null);
    assert.equal(sessionStore.count(), 0);
});

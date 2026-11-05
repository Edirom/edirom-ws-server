const WebSocket = require('ws');
const sessionLogger = require('./session-logger');
const { sanitizeLabel } = require('./client');
const { MAX_CLIENT_NAME_LENGTH } = require('./limits');
const defaultLog = require('./logger');
const { createActivityLog, describeClient, formatDuration, plural } = require('./activity-log');

// One handler per protocol.MESSAGES_TO_SERVER entry, keyed by the same
// name. Dispatch iterates the registry (in declaration order) instead of
// hardcoding which wire field ('message' vs 'type') each one uses, so the
// registry stays the single source of truth for both shape and dispatch.
function createMessageRouter({ sessionStore, broadcast, state, protocol, log = defaultLog, activity = createActivityLog({ sessionStore, log }) }) {
    const handlers = {
        updateClientName(ctx, messageJson) {
            ctx.client.metadata.name = sanitizeLabel(messageJson.clientName, MAX_CLIENT_NAME_LENGTH);
            const sessionData = sessionStore.getSessionData(ctx.sessionId);
            broadcast.broadcastToSession(sessionStore.get(ctx.sessionId), protocol.build('sessionDataUpdated', { sessionData }), ctx.ws);
        },

        removeClient(ctx, messageJson) {
            const target = sessionStore.findClient(ctx.sessionId, messageJson.clientId);
            // A member that is waiting for its page to come back has no
            // socket to notify; it is simply left to the grace period.
            if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
                // Removed on purpose (also used to leave): no grace period.
                target.leaving = true;
                broadcast.closeWithMessage([target.ws], protocol.build('clientRemoved'));
            }
        },

        // The session is guaranteed to exist here: connection.js only forwards
        // messages after confirming sessionStore.get(sessionId) succeeded.
        dissolveSession(ctx) {
            const { sockets, summary } = sessionStore.dissolve(ctx.sessionId);
            if (summary) {
                sessionLogger.logSessionTerminated(summary);
                activity.event(`${describeClient(ctx.client)} dissolved session ${ctx.sessionId}; session ended after ${formatDuration(summary.durationMs)} (${plural(sockets.length, 'member')} disconnected)`, {
                    event: 'session_ended', sessionId: ctx.sessionId, reason: summary.reason, durationMs: summary.durationMs, clientId: ctx.client.id
                });
            }
            broadcast.closeWithMessage(sockets, protocol.build('sessionDissolved'));
        },

        updateState(ctx, messageJson) {
            const session = sessionStore.get(ctx.sessionId);
            const ops = state.applyStateUpdate(ctx.client, session, messageJson.payload);
            ops.forEach(({ client, patch }) => broadcast.safeSend(client.ws, protocol.build('syncState', { patch })));
        }
    };

    // In registry declaration order — this order is what gives
    // `message`-channel messages precedence over `type`-channel ones when
    // (hypothetically) both fields were present on the same payload.
    const toServerEntries = Object.entries(protocol.MESSAGES_TO_SERVER);

    // Fail fast at startup if the handler map and the registry drift apart,
    // rather than silently dropping a message in production.
    for (const [name] of toServerEntries) {
        if (!handlers[name]) {
            throw new Error(`message-router: protocol message "${name}" (toServer) has no handler`);
        }
    }
    for (const name of Object.keys(handlers)) {
        if (!protocol.MESSAGES_TO_SERVER[name]) {
            throw new Error(`message-router: handler "${name}" is not a registered toServer protocol message`);
        }
    }

    function handleMessage(ctx, messageJson) {
        if (messageJson === null || typeof messageJson !== 'object' || Array.isArray(messageJson)) {
            log.warn('Ignored message: payload is not a JSON object', {}, { throttle: 'bad-payload' });
            return;
        }
        for (const [name, def] of toServerEntries) {
            if (messageJson[def.channel] === name) {
                handlers[name](ctx, messageJson);
                return;
            }
        }
        if (messageJson.type) {
            log.warn(`Ignored message of unknown type ${JSON.stringify(String(messageJson.type).slice(0, 50))}`, {}, { throttle: 'unknown-type' });
        }
    }

    return { handleMessage };
}

module.exports = { createMessageRouter };

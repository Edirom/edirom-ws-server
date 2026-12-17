const WebSocket = require('ws');
const sessionLogger = require('./session-logger');
const { sanitizeLabel } = require('./client');
const { MAX_CLIENT_NAME_LENGTH, DEFAULT_LIMITS } = require('./limits');
const { createTransferRegistry } = require('./document-transfer');
const defaultLog = require('./logger');
const { createActivityLog, describeClient, formatDuration, plural } = require('./activity-log');

// One handler per protocol.MESSAGES_TO_SERVER entry, keyed by the same
// name. Dispatch iterates the registry (in declaration order) instead of
// hardcoding which wire field ('message' vs 'type') each one uses, so the
// registry stays the single source of truth for both shape and dispatch.
function createMessageRouter({ sessionStore, broadcast, state, protocol, limits = DEFAULT_LIMITS, log = defaultLog, activity = createActivityLog({ sessionStore, log }) }) {
    const reasons = protocol.TRANSFER_FAILURE_REASONS;

    // Tells a sender how its document transfer ended. Links are user content:
    // never part of an info-level line.
    const reportTransfer = (transfer, { delivered, reason = null, detail = null, returnLink = null }) => {
        broadcast.safeSend(transfer.sender.ws, protocol.build('documentTransferResult', {
            transferId: transfer.transferId, delivered, reason, detail, returnLink, targetName: transfer.target.metadata.name
        }));
        const outcome = delivered ? 'delivered' : `failed (${reason}${detail ? `: ${detail}` : ''})`;
        activity.event(`Document from ${describeClient(transfer.sender)} to ${describeClient(transfer.target)} in session ${transfer.sessionId} ${outcome}${returnLink ? ', one sent back in exchange' : ''}`, {
            event: delivered ? 'document_delivered' : 'document_failed', sessionId: transfer.sessionId,
            clientId: transfer.sender.id, targetClientId: transfer.target.id, reason, exchanged: !!returnLink
        });
    };

    const transfers = createTransferRegistry({
        timeoutMs: limits.documentTransferTimeoutMs ?? DEFAULT_LIMITS.documentTransferTimeoutMs,
        onTimeout: (transfer) => reportTransfer(transfer, { delivered: false, reason: reasons.timeout }),
        limits: protocol.TRANSFER_LIMITS,
        reasons
    });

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
            transfers.dropSession(ctx.sessionId);
            broadcast.closeWithMessage(sockets, protocol.build('sessionDissolved'));
        },

        sendDocument(ctx, messageJson) {
            const target = typeof messageJson.targetClientId === 'string' ? sessionStore.findClient(ctx.sessionId, messageJson.targetClientId) : undefined;
            const result = transfers.start({
                sessionId: ctx.sessionId, sender: ctx.client, target, transferId: messageJson.transferId, link: messageJson.link
            });
            if (result.error) {
                // A transferId that isn't a bounded string can't be echoed back; the sender then never hears of it.
                const transferId = typeof messageJson.transferId === 'string' ? messageJson.transferId.slice(0, protocol.TRANSFER_LIMITS.maxTransferIdLength) : null;
                broadcast.safeSend(ctx.ws, protocol.build('documentTransferResult', {
                    transferId, delivered: false, reason: result.error, targetName: target?.metadata?.name ?? null
                }));
                log.info(`Refused document transfer from ${describeClient(ctx.client)} in session ${ctx.sessionId}: ${result.error}`, { sessionId: ctx.sessionId, clientId: ctx.client.id, reason: result.error }, { throttle: 'transfer-refused' });
                return;
            }
            const { transfer } = result;
            log.debug(`Document link of transfer ${transfer.transferId}: ${transfer.link.slice(0, 500)}`);
            activity.event(`${describeClient(ctx.client)} sent a document to ${describeClient(target)} in session ${ctx.sessionId}`, {
                event: 'document_sent', sessionId: ctx.sessionId, clientId: ctx.client.id, targetClientId: target.id
            });
            broadcast.safeSend(target.ws, protocol.build('incomingDocument', {
                transferId: transfer.transferId, fromClientId: ctx.client.id, fromName: ctx.client.metadata.name, link: transfer.link
            }));
        },

        documentResult(ctx, messageJson) {
            const result = transfers.resolve(messageJson.transferId, ctx.client, messageJson);
            if (!result) return; // unknown, already ended (e.g. timed out) or not this client's to answer
            if (result.opened) {
                reportTransfer(result.transfer, { delivered: true, returnLink: result.returnLink });
            } else {
                reportTransfer(result.transfer, { delivered: false, reason: reasons.rejected, detail: result.reason });
            }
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

    // The client left the session or lost its connection: transfers it was
    // the target of fail with targetLeft, those it sent are dropped.
    function clientGone(client) {
        transfers.endFor(client).forEach(transfer => reportTransfer(transfer, { delivered: false, reason: reasons.targetLeft }));
    }

    // The session ended for everyone (its last member left).
    function sessionEnded(sessionId) {
        transfers.dropSession(sessionId);
    }

    return { handleMessage, clientGone, sessionEnded, pendingTransfers: () => transfers.size() };
}

module.exports = { createMessageRouter };

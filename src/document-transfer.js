// ---------------------------------------------------------------------------
// Document transfer
//
// Keeps track of documents one member has sent to another and that the
// target hasn't answered for yet (see DOCUMENT TRANSFER in ws-protocol.js).
// The sender only closes its document once the target confirmed it opened
// it, so every transfer ends in exactly one answer to the sender: delivered,
// rejected, targetLeft or timeout.
//
// Like state.js, nothing in here touches a WebSocket: functions take and
// return plain data, and the one thing that happens on its own (a timeout)
// is handed to the `onTimeout` callback for the caller to send.
// ---------------------------------------------------------------------------

// A sender has one transfer running at a time in practice (its UI waits for
// the answer); the cap only bounds memory against a misbehaving client.
const MAX_PENDING_PER_SENDER = 10;

const isBoundedString = (value, maxLength) => typeof value === 'string' && value.length > 0 && value.length <= maxLength;

/**
 * @param {Object} options
 * @param {number} options.timeoutMs - How long the target has to answer
 * @param {(transfer) => void} options.onTimeout - Called with a transfer the
 *   target didn't answer in time; it is already removed from the registry
 * @param {Object} options.limits - protocol.TRANSFER_LIMITS
 * @param {Object} options.reasons - protocol.TRANSFER_FAILURE_REASONS
 */
function createTransferRegistry({ timeoutMs, onTimeout, limits, reasons }) {
    // transferId -> { transferId, sessionId, sender, target, link, startedAt, timer }
    const pending = new Map();

    function remove(transfer) {
        clearTimeout(transfer.timer);
        pending.delete(transfer.transferId);
    }

    /**
     * Checks a sendDocument request and, if it is acceptable, registers it.
     * @param {Object} request
     * @param {string} request.sessionId - The sender's session
     * @param {Object} request.sender - The sending client
     * @param {Object|undefined} request.target - The client with targetClientId in that session, if any
     * @param {*} request.transferId
     * @param {*} request.link
     * @returns {{ error: string } | { transfer: Object }}
     */
    function start({ sessionId, sender, target, transferId, link }) {
        if (!isBoundedString(transferId, limits.maxTransferIdLength) || !isBoundedString(link, limits.maxLinkLength)) {
            return { error: reasons.invalid };
        }
        if (pending.has(transferId)) return { error: reasons.invalid };
        if (!target) return { error: reasons.targetNotFound };
        if (target === sender) return { error: reasons.invalid };
        if (target.status !== 'connected' || !target.ws) return { error: reasons.targetUnavailable };
        let fromSender = 0;
        pending.forEach(t => { if (t.sender === sender) fromSender++; });
        if (fromSender >= MAX_PENDING_PER_SENDER) return { error: reasons.invalid };

        const transfer = { transferId, sessionId, sender, target, link, startedAt: Date.now(), timer: null };
        transfer.timer = setTimeout(() => {
            if (pending.get(transferId) !== transfer) return;
            remove(transfer);
            onTimeout(transfer);
        }, timeoutMs);
        transfer.timer.unref?.();
        pending.set(transferId, transfer);
        return { transfer };
    }

    /**
     * Takes the target's documentResult. Only the target of the transfer may
     * answer it, and only once; anything else returns null and changes nothing.
     * @returns {{ transfer: Object, opened: boolean, reason: string|null, returnLink: string|null } | null}
     */
    function resolve(transferId, fromClient, { opened, reason, returnLink } = {}) {
        const transfer = typeof transferId === 'string' ? pending.get(transferId) : undefined;
        if (!transfer || transfer.target !== fromClient) return null;
        remove(transfer);
        const didOpen = opened === true;
        return {
            transfer,
            opened: didOpen,
            reason: !didOpen && isBoundedString(reason, limits.maxReasonLength) ? reason : null,
            // Only an opened document is exchanged for another one.
            returnLink: didOpen && isBoundedString(returnLink, limits.maxLinkLength) ? returnLink : null
        };
    }

    /**
     * Ends every transfer the client takes part in, because it left or lost
     * its connection. Transfers it was the target of are returned, so the
     * caller can tell their senders; those it sent are simply dropped (there
     * is nobody left to tell).
     * @returns {Object[]} The transfers whose target was `client`
     */
    function endFor(client) {
        const targeted = [];
        [...pending.values()].forEach(transfer => {
            if (transfer.target === client) {
                remove(transfer);
                targeted.push(transfer);
            } else if (transfer.sender === client) {
                remove(transfer);
            }
        });
        return targeted;
    }

    /** Drops every transfer of a session that ended (all its sockets are being closed anyway). */
    function dropSession(sessionId) {
        [...pending.values()].forEach(transfer => {
            if (transfer.sessionId === sessionId) remove(transfer);
        });
    }

    function clear() {
        [...pending.values()].forEach(remove);
    }

    function size() {
        return pending.size;
    }

    return { start, resolve, endFor, dropSession, clear, size };
}

module.exports = { createTransferRegistry, MAX_PENDING_PER_SENDER };

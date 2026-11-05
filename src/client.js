const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { createDefaultState } = require('./state');

// Control chars, line/paragraph separators and bidi override/isolate marks
// (which can visually reorder surrounding text). Zero-width joiners are kept
// on purpose so emoji sequences survive.
const UNWANTED_CHARS = /[\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]/gu;

// Cleans a client-supplied free-text field (name, device type). Truncates by
// code point, not UTF-16 unit, so an emoji at the cut isn't split in half.
function sanitizeLabel(raw, maxLength, fallback = 'unknown') {
    if (typeof raw !== 'string') return fallback;
    const cleaned = Array.from(raw.replace(UNWANTED_CHARS, '').trim()).slice(0, maxLength).join('').trim();
    return cleaned === '' ? fallback : cleaned;
}

// The secret a page presents after a reload to take over the place its
// predecessor kept in the session. Unlike client.id (which every member
// learns through sessionData) only the owning client ever receives it.
function issueResumeToken() {
    return crypto.randomBytes(16).toString('hex');
}

function createClient({ name, deviceType }) {
    return {
        id: uuidv4(),
        ws: null,
        metadata: { name, deviceType },
        // 'connected', or 'reconnecting' while the socket is gone and the
        // place is being held (ws is null then). Part of sessionData.
        status: 'connected',
        resumeToken: issueResumeToken(),
        // Pending "did not come back" timer while status is 'reconnecting'.
        graceTimer: null,
        // Set when the client is being removed on purpose (kicked, left): its
        // socket closing must then not start a grace period.
        leaving: false,
        state: createDefaultState(),
        // 0 = this client never reported a state (joining alone doesn't count)
        stateUpdatedAt: 0,
        joinedAt: Date.now()
    };
}

module.exports = { createClient, sanitizeLabel, issueResumeToken };

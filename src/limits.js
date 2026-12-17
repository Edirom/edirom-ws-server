const log = require('./logger');

// Resource caps that keep one misbehaving (or malicious) client from taking
// the relay down. Every value can be overridden through an env var; tests
// pass their own (tiny) limits to createServer() instead.
const DEFAULT_LIMITS = {
    maxConnections: 1000,
    maxSessions: 1000,
    maxClientsPerSession: 100,
    // Token bucket: `messageBurst` messages may arrive back to back, then the
    // sustained rate is `messageRatePerSec`.
    messageRatePerSec: 40,
    messageBurst: 80,
    // How long a member's place is kept after their socket dropped without
    // them leaving on purpose (page reload, switching between the Desktop
    // and Mobile UI, a network blip). 0 disables the grace period.
    reconnectGraceMs: 10000,
    // How long the target of a document transfer has to report whether it
    // opened the document, before the sender is told it timed out.
    documentTransferTimeoutMs: 15000
};

const ENV_VARS = {
    maxConnections: 'MAX_CONNECTIONS',
    maxSessions: 'MAX_SESSIONS',
    maxClientsPerSession: 'MAX_CLIENTS_PER_SESSION',
    messageRatePerSec: 'MESSAGE_RATE_PER_SEC',
    messageBurst: 'MESSAGE_BURST',
    reconnectGraceMs: 'RECONNECT_GRACE_MS',
    documentTransferTimeoutMs: 'DOCUMENT_TRANSFER_TIMEOUT_MS'
};

// Max lengths of the free-text fields a client controls.
const MAX_CLIENT_NAME_LENGTH = 64;
const MAX_DEVICE_TYPE_LENGTH = 32;

// Unset, empty or non-positive-integer values fall back to the default, so a
// typo in .env can never silently disable a limit.
function loadLimits(env = process.env) {
    const limits = { ...DEFAULT_LIMITS };
    for (const [key, envName] of Object.entries(ENV_VARS)) {
        const raw = env[envName];
        if (raw === undefined || raw === '') continue;
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed > 0) {
            limits[key] = parsed;
        } else {
            log.warn(`Ignored ${envName}=${JSON.stringify(raw)}: not a positive integer, using default ${DEFAULT_LIMITS[key]}`);
        }
    }
    return limits;
}

module.exports = { DEFAULT_LIMITS, MAX_CLIENT_NAME_LENGTH, MAX_DEVICE_TYPE_LENGTH, loadLimits };

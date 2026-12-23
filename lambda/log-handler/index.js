const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { PutCommand, DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const crypto = require('crypto');
const { takeSlot, rateKey } = require('./rate-limit');

const client = new DynamoDBClient({ maxAttempts: 2 });
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.DYNAMODB_TABLE || 'terminal-site-logs';
const MAX_BODY_BYTES = 32 * 1024;

// Ceilings on stored events, per caller and in total, so the table cannot
// be filled by one sender.
const EVENTS_PER_IP_PER_DAY = 1000;
const EVENTS_PER_DAY = 30000;

// Stored events expire after this long (takes effect once time-to-live is
// enabled on the table for the attribute "ttl").
const RETENTION_DAYS = 400;

// Allowed origins for CORS and security
const ALLOWED_ORIGINS = [
    'https://alfonso.ridao.ar',
    'https://term.ridao.ar',
    'https://win.ridao.ar',
    'https://feature-chat-analytics.dmscxbysbp31y.amplifyapp.com',
    'http://localhost:5182',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175',
    'http://localhost:5176',
    'http://localhost:5000'
];

// The only fields a client may store, per event type. Anything else in the
// request body is dropped. Strings are cut to the given length.
const str = (max) => ({ kind: 'string', max });
const num = () => ({ kind: 'number' });

const COMMON_FIELDS = { sessionId: str(64) };

const FIELDS_BY_TYPE = {
    'visit': {},
    'command': { command: str(1100) },
    'win-visit': { userAgent: str(400), referrer: str(300), screenWidth: num(), screenHeight: num() },
    'win-click': { element: str(100), target: str(200), action: str(100) },
    'win-window': { appName: str(100), action: str(100) },
    'win-cv': { action: str(100), pageNumber: num() },
    'win-session': { durationMs: num(), duration: num(), durationFormatted: str(40) }
};

// Chat transcripts are written by the chat Lambda itself. A browser reporting
// one is acknowledged and ignored, so nobody can forge a conversation.
const SERVER_ONLY_TYPES = new Set(['chat', 'win-chat']);

const LOCATION_FIELDS = ['country', 'countryCode', 'city', 'region'];

function cleanValue(value, spec) {
    if (spec.kind === 'string') {
        if (typeof value !== 'string') return undefined;
        // Control characters carry no meaning here and bloat the stored record.
        return value.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '').slice(0, spec.max);
    }
    if (spec.kind === 'number') {
        const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

function cleanLocation(location) {
    if (!location || typeof location !== 'object' || Array.isArray(location)) return undefined;
    const out = {};
    for (const key of LOCATION_FIELDS) {
        if (typeof location[key] === 'string') out[key] = location[key].replace(/[\u0000-\u001F\u007F-\u009F]/g, '').slice(0, 80);
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function pickFields(type, body) {
    const out = {};
    const specs = { ...COMMON_FIELDS, ...FIELDS_BY_TYPE[type] };
    for (const [name, spec] of Object.entries(specs)) {
        if (body[name] === undefined || body[name] === null) continue;
        const value = cleanValue(body[name], spec);
        if (value !== undefined) out[name] = value;
    }
    if (type === 'visit') {
        const location = cleanLocation(body.location);
        if (location) out.location = location;
    }
    return out;
}

// The caller's address as API Gateway saw it. The value in the request body
// is not trusted.
function sourceIp(event) {
    const ip = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp;
    return typeof ip === 'string' && ip.length > 0 && ip.length <= 45 ? ip : 'unknown';
}

function getCorsHeaders(origin) {
    const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
    return {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Vary': 'Origin',
        'Content-Type': 'application/json'
    };
}

// The Origin header, or the origin part of Referer, must be exactly one of
// the allowed origins.
function isAllowedOrigin(event) {
    const origin = event.headers?.origin || event.headers?.Origin || '';
    if (origin) return ALLOWED_ORIGINS.includes(origin);

    const referer = event.headers?.referer || event.headers?.Referer || '';
    if (!referer) return false;
    try {
        return ALLOWED_ORIGINS.includes(new URL(referer).origin);
    } catch {
        return false;
    }
}

function readBody(event) {
    const raw = event.body || '';
    const text = event.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return { tooLarge: true };
    try {
        const body = JSON.parse(text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return { invalid: true };
        return { body };
    } catch {
        return { invalid: true };
    }
}

exports.handler = async (event) => {
    const origin = event.headers?.origin || event.headers?.Origin || ALLOWED_ORIGINS[0];
    const headers = getCorsHeaders(origin);

    if (event.httpMethod === 'OPTIONS' || event.requestContext?.http?.method === 'OPTIONS') {
        return { statusCode: 200, headers, body: '' };
    }

    if (!isAllowedOrigin(event)) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'Forbidden: Invalid origin' }) };
    }

    const parsed = readBody(event);
    if (parsed.tooLarge) {
        return { statusCode: 413, headers, body: JSON.stringify({ error: 'Request too large' }) };
    }
    if (parsed.invalid) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid request' }) };
    }

    const { body } = parsed;
    const type = body.type;
    if (SERVER_ONLY_TYPES.has(type)) {
        return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(FIELDS_BY_TYPE, type)) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid log type' }) };
    }

    try {
        const now = Date.now();
        const ip = sourceIp(event);

        // Over the ceiling the event is acknowledged and dropped. If the
        // counter itself fails the event is still stored.
        let allowed = true;
        try {
            allowed = (await takeSlot(`log#${rateKey(ip)}`, EVENTS_PER_IP_PER_DAY, 86400))
                && (await takeSlot('log#all', EVENTS_PER_DAY, 86400));
        } catch (error) {
            console.error('Rate counter failed:', error.name, error.message);
        }
        if (!allowed) {
            return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
        }

        // Server-set fields come last so a client can never replace them.
        const item = {
            ...pickFields(type, body),
            pk: `${type}#${now}#${crypto.randomBytes(4).toString('hex')}`,
            sk: ip,
            type,
            ip,
            timestamp: new Date(now).toISOString(),
            ttl: Math.floor(now / 1000) + RETENTION_DAYS * 86400
        };

        await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));

        return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    } catch (error) {
        console.error('Error:', error);
        return { statusCode: 500, headers, body: JSON.stringify({ error: 'Internal server error' }) };
    }
};

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, GetCommand } = require('@aws-sdk/lib-dynamodb');
const crypto = require('crypto');
const { takeSlot, rateKey } = require('./rate-limit');

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 }));

const TABLE_NAME = process.env.DYNAMODB_TABLE || 'terminal-site-guestbook';
const TOKEN_SECRET = process.env.TOKEN_SECRET;
const REQUIRE_APPROVAL = process.env.REQUIRE_APPROVAL === 'true';

const MAX_BODY_BYTES = 4 * 1024;
const NAME_MIN = 2;
const NAME_MAX = 50;
const MESSAGE_MIN = 3;
const MESSAGE_MAX = 500;
const PUBLIC_ENTRIES = 50;

// Limits on writes. Counters live in the same table and expire on their own.
const ENTRIES_PER_IP_PER_DAY = 3;
// The daily total only has to stop a flood.
const ENTRIES_PER_DAY = 300;
const VISITS_PER_IP_PER_HOUR = 1;

// Sites that may sign the guestbook or count a visit
const VISITOR_ORIGINS = [
    'https://win.ridao.ar',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175'
];

// Sites that may moderate (the analytics dashboard)
const ADMIN_ORIGINS = [
    'https://alfonso.ridao.ar',
    'https://term.ridao.ar',
    'https://feature-chat-analytics.dmscxbysbp31y.amplifyapp.com',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175'
];

const ALL_ORIGINS = [...new Set([...VISITOR_ORIGINS, ...ADMIN_ORIGINS])];

function corsHeaders(origin) {
    return {
        'Access-Control-Allow-Origin': ALL_ORIGINS.includes(origin) ? origin : VISITOR_ORIGINS[0],
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Vary': 'Origin',
        'Content-Type': 'application/json'
    };
}

// The Origin header, or the origin part of Referer, must be exactly one of
// the given origins.
function requestOrigin(event) {
    const origin = event.headers?.origin || event.headers?.Origin || '';
    if (origin) return origin;
    const referer = event.headers?.referer || event.headers?.Referer || '';
    try {
        return referer ? new URL(referer).origin : '';
    } catch {
        return '';
    }
}

// The caller's address as API Gateway saw it. Forwarding headers are not
// trusted because the caller can set them.
function sourceIp(event) {
    const ip = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp;
    return typeof ip === 'string' && ip.length > 0 && ip.length <= 45 ? ip : 'unknown';
}

function verifyToken(token) {
    if (!token || typeof token !== 'string' || !TOKEN_SECRET) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payloadBase64, signature] = parts;
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadBase64).digest('base64url');
    const given = crypto.createHash('sha256').update(signature).digest();
    const wanted = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(given, wanted)) return false;
    try {
        const payload = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString());
        return payload.type === 'analytics_access' && typeof payload.exp === 'number' && Date.now() <= payload.exp;
    } catch {
        return false;
    }
}

// Plain text only: control characters removed, whitespace collapsed. The
// text is stored as written; the pages that show it escape it on output.
function cleanText(value, { multiline = false } = {}) {
    if (typeof value !== 'string') return null;
    let text = value.normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
    text = multiline
        ? text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n')
        : text.replace(/\s+/g, ' ');
    return text.trim();
}

function formatTimestamp(isoString) {
    const date = new Date(isoString);
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    let hours = date.getUTCHours();
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${month}/${day}/${date.getUTCFullYear()} ${hours}:${minutes} ${ampm}`;
}

async function getVisitorCount() {
    const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { pk: 'counter', sk: 'visitors' }
    }));
    return Number(result.Item?.count) || 0;
}

async function incrementVisitorCount() {
    const result = await docClient.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { pk: 'counter', sk: 'visitors' },
        UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :inc',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':zero': 0, ':inc': 1 },
        ReturnValues: 'UPDATED_NEW'
    }));
    return Number(result.Attributes?.count) || 1;
}

function publicEntry(item) {
    return {
        id: item.id,
        name: item.name,
        message: item.message,
        timestamp: item.timestamp,
        formattedDate: formatTimestamp(item.timestamp)
    };
}

// Newest public entries. Hidden ones, and any held back for approval, are
// never returned here.
async function getPublicEntries() {
    const entries = [];
    let ExclusiveStartKey;
    do {
        const result = await docClient.send(new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'pk = :pk',
            // "hidden" is a reserved word in DynamoDB, so both names go through placeholders
            FilterExpression: '(attribute_not_exists(#approved) OR #approved = :yes) AND (attribute_not_exists(#hidden) OR #hidden = :no)',
            ExpressionAttributeNames: { '#approved': 'approved', '#hidden': 'hidden' },
            ExpressionAttributeValues: { ':pk': 'entry', ':yes': true, ':no': false },
            ScanIndexForward: false,
            Limit: 100,
            ExclusiveStartKey
        }));
        entries.push(...(result.Items || []));
        ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey && entries.length < PUBLIC_ENTRIES);
    return entries.slice(0, PUBLIC_ENTRIES).map(publicEntry);
}

async function addEntry(name, message, ip) {
    const timestamp = new Date().toISOString();
    const item = {
        pk: 'entry',
        sk: timestamp,
        id: crypto.randomUUID(),
        name,
        message,
        timestamp,
        ip,
        // Entries are public straight away. One can be hidden afterwards from
        // the dashboard. Set REQUIRE_APPROVAL=true to hold them back first.
        approved: !REQUIRE_APPROVAL,
        hidden: false
    };
    await docClient.send(new PutCommand({
        TableName: TABLE_NAME,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk)'
    }));
    return publicEntry(item);
}

async function moderate(key, decision) {
    try {
        await docClient.send(new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { pk: 'entry', sk: key },
            UpdateExpression: 'SET #approved = :approved, #hidden = :hidden, moderatedAt = :now',
            ExpressionAttributeNames: { '#approved': 'approved', '#hidden': 'hidden' },
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeValues: {
                ':approved': decision === 'approve',
                ':hidden': decision === 'hide',
                ':now': new Date().toISOString()
            }
        }));
        return true;
    } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') return false;
        throw error;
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
    const origin = requestOrigin(event);
    const headers = corsHeaders(origin);
    const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
    const method = event.httpMethod || event.requestContext?.http?.method;

    if (method === 'OPTIONS') return { statusCode: 200, headers, body: '' };

    try {
        if (method === 'GET') {
            const [entries, visitorCount] = await Promise.all([getPublicEntries(), getVisitorCount()]);
            return reply(200, { entries, visitorCount });
        }

        if (method !== 'POST') return reply(405, { error: 'Method not allowed' });

        const parsed = readBody(event);
        if (parsed.tooLarge) return reply(413, { error: 'Request too large' });
        if (parsed.invalid) return reply(400, { error: 'Invalid request' });
        const { body } = parsed;

        // Moderation, from the dashboard, with its login token
        if (body.action === 'moderate') {
            if (!ADMIN_ORIGINS.includes(origin)) return reply(403, { error: 'Forbidden' });
            const auth = event.headers?.authorization || event.headers?.Authorization || '';
            if (!auth.startsWith('Bearer ') || !verifyToken(auth.slice(7))) return reply(401, { error: 'Authorization required' });
            if (typeof body.key !== 'string' || body.key.length > 40 || !['approve', 'hide'].includes(body.decision)) {
                return reply(400, { error: 'Invalid request' });
            }
            const found = await moderate(body.key, body.decision);
            return found ? reply(200, { success: true }) : reply(404, { error: 'Entry not found' });
        }

        if (!VISITOR_ORIGINS.includes(origin)) return reply(403, { error: 'Forbidden' });
        const ip = sourceIp(event);
        const who = rateKey(ip);

        // Hit counter: one count per address per hour
        if (body.action === 'visit') {
            const counted = await takeSlot(`visit#${who}`, VISITS_PER_IP_PER_HOUR, 3600);
            const visitorCount = counted ? await incrementVisitorCount() : await getVisitorCount();
            return reply(200, { visitorCount });
        }
        if (body.action !== undefined) return reply(400, { error: 'Invalid request' });

        const name = cleanText(body.name);
        const message = cleanText(body.message, { multiline: true });
        if (name === null || message === null) return reply(400, { error: 'Name and message are required' });
        if (name.length < NAME_MIN || name.length > NAME_MAX) return reply(400, { error: `Name must be ${NAME_MIN}-${NAME_MAX} characters` });
        if (message.length < MESSAGE_MIN || message.length > MESSAGE_MAX) return reply(400, { error: `Message must be ${MESSAGE_MIN}-${MESSAGE_MAX} characters` });

        if (!(await takeSlot(`entry#${who}`, ENTRIES_PER_IP_PER_DAY, 86400))) {
            return reply(429, { error: 'You have signed enough for today. Come back tomorrow!' });
        }
        if (!(await takeSlot('entry#all', ENTRIES_PER_DAY, 86400))) {
            return reply(429, { error: 'The guestbook is taking a break. Try again tomorrow!' });
        }

        const entry = await addEntry(name, message, ip);
        return reply(201, { success: true, pending: REQUIRE_APPROVAL, entry });
    } catch (error) {
        console.error('Guestbook error:', error.name, error.message);
        return reply(500, { error: 'Internal server error' });
    }
};

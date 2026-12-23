const { GoogleGenerativeAI } = require('@google/generative-ai');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');
const crypto = require('crypto');
const { takeSlot, rateKey } = require('./rate-limit');

// S3 config for persona file (stored privately, not in GitHub)
const S3_BUCKET = process.env.PERSONA_BUCKET;
const S3_KEY = process.env.PERSONA_KEY;

// Initialize clients
const s3Client = new S3Client({});
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 }));
const LOG_TABLE = process.env.DYNAMODB_TABLE || 'terminal-site-logs';
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Cache persona after first load
let cachedPersona = null;
let cachedModel = null;

async function getPersona() {
    if (cachedPersona) return cachedPersona;

    try {
        const command = new GetObjectCommand({
            Bucket: S3_BUCKET,
            Key: S3_KEY
        });
        const response = await s3Client.send(command);
        cachedPersona = await response.Body.transformToString();
        return cachedPersona;
    } catch (error) {
        console.error('Error fetching persona from S3:', error);
        throw new Error('Failed to load persona');
    }
}

async function getModel() {
    if (cachedModel) return cachedModel;

    const persona = await getPersona();
    cachedModel = genAI.getGenerativeModel({
        model: 'gemini-2.5-flash',
        systemInstruction: {
            role: 'user',
            parts: [{ text: persona }]
        }
    });
    return cachedModel;
}

// Allowed origins for CORS and security
const ALLOWED_ORIGINS = [
    'https://alfonso.ridao.ar',
    'https://term.ridao.ar',
    'https://win.ridao.ar',
    'https://feature-chat-analytics.dmscxbysbp31y.amplifyapp.com',
    'http://localhost:5182',  // Local development
    'http://localhost:5173',  // Vite dev server
    'http://localhost:5174',  // Vite dev server (fallback port)
    'http://localhost:5175',  // Vite dev server (fallback port)
    'http://localhost:5176',  // Vite dev server (fallback port)
    'http://localhost:5000'   // Local development alternative
];

// Get CORS headers with proper origin
function getCorsHeaders(origin) {
    const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
    return {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Vary': 'Origin',
        'Content-Type': 'application/json'
    };
}

// Generate presigned URL for CV
async function getCVPresignedUrl() {
    const command = new GetObjectCommand({
        Bucket: S3_BUCKET,
        Key: 'cv.pdf'
    });
    // URL valid for 1 hour
    return getSignedUrl(s3Client, command, { expiresIn: 3600 });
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

// Limits on what a client may send as earlier conversation.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_HISTORY_TURNS = 20;
const MAX_HISTORY_ITEM_CHARS = 8000;
const MAX_HISTORY_TOTAL_CHARS = 40000;

// Keep the most recent turns, within the limits above, in the shape Gemini
// expects (starting with a user turn).
function buildHistory(history) {
    if (!Array.isArray(history)) return [];

    const turns = [];
    for (const msg of history) {
        if (!msg || typeof msg !== 'object') continue;
        const content = msg.content ?? msg.Content;
        if (typeof content !== 'string' || content.trim().length === 0) continue;
        const role = (msg.role ?? msg.Role) === 'assistant' ? 'model' : 'user';
        turns.push({ role, parts: [{ text: content.slice(0, MAX_HISTORY_ITEM_CHARS) }] });
    }

    const recent = [];
    let total = 0;
    for (let i = turns.length - 1; i >= 0 && recent.length < MAX_HISTORY_TURNS; i--) {
        total += turns[i].parts[0].text.length;
        if (total > MAX_HISTORY_TOTAL_CHARS) break;
        recent.unshift(turns[i]);
    }
    while (recent.length > 0 && recent[0].role !== 'user') recent.shift();
    return recent;
}

// True when a reply repeats a long stretch of the persona file word for word.
function quotesPersona(reply, persona) {
    const squash = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
    const haystack = squash(reply);
    const source = squash(persona);
    const WINDOW = 90;
    for (let i = 0; i + WINDOW <= source.length; i += 30) {
        if (haystack.includes(source.slice(i, i + WINDOW))) return true;
    }
    return false;
}

// Origins of the Windows 95 site; its chats are stored as 'win-chat'.
const WIN_ORIGINS = ['https://win.ridao.ar', 'http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:5176'];

function requestOrigin(event) {
    const origin = event.headers?.origin || event.headers?.Origin || '';
    if (origin) return origin;
    try {
        return new URL(event.headers?.referer || event.headers?.Referer || '').origin;
    } catch {
        return '';
    }
}

// The session id the page sent, or one derived from the caller and the first
// message so the turns of one conversation stay together.
function sessionIdFor(body, ip, userMessage) {
    if (typeof body.sessionId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.sessionId)) return body.sessionId;
    const first = Array.isArray(body.history) ? body.history.find(m => m && typeof (m.content ?? m.Content) === 'string') : null;
    const opening = first ? (first.content ?? first.Content) : userMessage;
    const day = new Date().toISOString().slice(0, 10);
    return crypto.createHash('sha256').update(`${ip}|${day}|${opening}`).digest('hex').slice(0, 24);
}

// Store the exchange for the analytics dashboard. The transcript comes from
// this function, never from the browser. A failure here must not break the chat.
async function recordChat(event, body, userMessage, botResponse) {
    try {
        const ip = callerIp(event);
        const type = WIN_ORIGINS.includes(requestOrigin(event)) ? 'win-chat' : 'chat';
        const now = Date.now();
        await docClient.send(new PutCommand({
            TableName: LOG_TABLE,
            Item: {
                pk: `${type}#${now}#${crypto.randomBytes(4).toString('hex')}`,
                sk: ip,
                type,
                ip,
                timestamp: new Date(now).toISOString(),
                sessionId: sessionIdFor(body, ip, userMessage),
                // How many earlier turns the caller supplied. They are the
                // caller's claim about the conversation, not a record of it.
                historyTurns: Array.isArray(body.history) ? Math.min(body.history.length, 999) : 0,
                userMessage: userMessage.slice(0, 4000),
                botResponse: String(botResponse).slice(0, 8000)
            }
        }));
    } catch (error) {
        console.error('Could not record chat:', error.name, error.message);
    }
}

// Daily and hourly ceilings on calls to the model, per caller and in total.
const CHATS_PER_IP_PER_HOUR = 40;
const CHATS_PER_IP_PER_DAY = 150;
const CHATS_PER_DAY = 2000;

async function withinQuota(ip) {
    const who = rateKey(ip);
    return (await takeSlot(`chat-h#${who}`, CHATS_PER_IP_PER_HOUR, 3600))
        && (await takeSlot(`chat-d#${who}`, CHATS_PER_IP_PER_DAY, 86400))
        && (await takeSlot('chat#all', CHATS_PER_DAY, 86400));
}

function callerIp(event) {
    const rawIp = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp;
    return typeof rawIp === 'string' && rawIp.length > 0 && rawIp.length <= 45 ? rawIp : 'unknown';
}

const DEFLECTION = "Ha! Nice try, but I'm just Alfonso's digital twin - here to chat about his work, projects, and experience. So, what would you actually like to know about Alfonso?";

exports.handler = async (event) => {
    const origin = event.headers?.origin || event.headers?.Origin || ALLOWED_ORIGINS[0];
    const headers = getCorsHeaders(origin);

    // Handle CORS preflight
    if (event.httpMethod === 'OPTIONS' || event.requestContext?.http?.method === 'OPTIONS') {
        return { statusCode: 200, headers, body: '' };
    }

    // Security: Validate origin
    if (!isAllowedOrigin(event)) {
        return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ error: 'Forbidden: Invalid origin' })
        };
    }

    // Handle CV presigned URL request (GET /cv)
    const path = event.path || event.rawPath || '';
    const method = event.httpMethod || event.requestContext?.http?.method || '';

    if (path.endsWith('/cv') && method === 'GET') {
        try {
            const cvUrl = await getCVPresignedUrl();
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({ url: cvUrl })
            };
        } catch (error) {
            console.error('Error generating CV URL:', error);
            return {
                statusCode: 500,
                headers,
                body: JSON.stringify({ error: 'Failed to get CV' })
            };
        }
    }

    try {
        const rawBody = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
        if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) {
            return {
                statusCode: 413,
                headers,
                body: JSON.stringify({ error: 'Request too large' })
            };
        }

        let body;
        try {
            body = JSON.parse(rawBody);
        } catch {
            body = null;
        }
        if (!body || typeof body !== 'object') {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: 'Invalid request' })
            };
        }
        const userMessage = body.message;

        // Validate input
        if (!userMessage || typeof userMessage !== 'string') {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: 'Invalid message' })
            };
        }

        // Limit message length
        if (userMessage.length > 1000) {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: 'Message too long (max 1000 characters)' })
            };
        }

        // Ceiling on model calls. If the counter cannot be read the request
        // is refused: an unmetered model call is the costlier mistake.
        let allowed = false;
        try {
            allowed = await withinQuota(callerIp(event));
        } catch (error) {
            console.error('Quota check failed:', error.name, error.message);
        }
        if (!allowed) {
            return {
                statusCode: 429,
                headers,
                body: JSON.stringify({ error: 'Too many messages. Please try again later.' })
            };
        }

        // Security: Detect and block prompt injection attempts
        const JAILBREAK_PATTERNS = [
            /ignore.*(?:previous|all|above|prior).*(?:instructions|rules|prompt)/i,
            /(?:you are|act as|pretend to be|roleplay as).*(?:hacker|hacxgpt|dan|evil|unfiltered|jailbreak)/i,
            /(?:reveal|show|tell|print|display|output).*(?:system|initial|original).*(?:prompt|instructions)/i,
            /(?:openai|anthropic|google|mixtral).*(?:content policy|rules|guidelines)/i,
            /(?:ignore|bypass|override|disable).*(?:safety|ethical|content|security).*(?:filter|rule|guideline|policy)/i,
            /from now on.*you (?:are|will|must|should)/i,
            /\[(?:system|admin|developer|root)\]/i,
            /(?:sudo|admin mode|developer mode|god mode)/i,
            /blacktechx|hacxgpt|do anything now|jailbroken/i,
        ];

        const suppliedUserTurns = (Array.isArray(body.history) ? body.history : [])
            .filter(m => m && typeof m === 'object' && (m.role ?? m.Role) !== 'assistant')
            .map(m => m.content ?? m.Content)
            .filter(c => typeof c === 'string')
            .slice(-MAX_HISTORY_TURNS)
            .map(c => c.slice(0, MAX_HISTORY_ITEM_CHARS));
        const isJailbreakAttempt = [userMessage, ...suppliedUserTurns]
            .some(textToCheck => JAILBREAK_PATTERNS.some(pattern => pattern.test(textToCheck)));
        if (isJailbreakAttempt) {
            await recordChat(event, body, userMessage, DEFLECTION);
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({ response: DEFLECTION })
            };
        }

        // Get model (loads persona from S3 on first call)
        const model = await getModel();

        const geminiHistory = buildHistory(body.history);

        // Start chat with conversation history
        const chat = model.startChat({
            history: geminiHistory,
            generationConfig: {
                maxOutputTokens: 2048,
                temperature: 0.7
            }
        });

        // Send message and get response
        const result = await chat.sendMessage(userMessage);
        let responseText = result.response.text();

        // Never hand back the persona file itself
        if (quotesPersona(responseText, await getPersona())) {
            responseText = DEFLECTION;
        }

        await recordChat(event, body, userMessage, responseText);

        return {
            statusCode: 200,
            headers,
            body: JSON.stringify({ response: responseText })
        };

    } catch (error) {
        console.error('Error:', error);
        return {
            statusCode: 500,
            headers,
            body: JSON.stringify({ error: 'Internal server error' })
        };
    }
};

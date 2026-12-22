const { GoogleGenerativeAI } = require('@google/generative-ai');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// S3 config for persona file (stored privately, not in GitHub)
const S3_BUCKET = process.env.PERSONA_BUCKET;
const S3_KEY = process.env.PERSONA_KEY;

// Initialize clients
const s3Client = new S3Client({});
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
    const squash = (text) => text.replace(/\s+/g, ' ').toLowerCase();
    const haystack = squash(reply);
    const source = squash(persona);
    const WINDOW = 120;
    for (let i = 0; i + WINDOW <= source.length; i += 40) {
        if (haystack.includes(source.slice(i, i + WINDOW))) return true;
    }
    return false;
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

        const isJailbreakAttempt = JAILBREAK_PATTERNS.some(pattern => pattern.test(userMessage));
        if (isJailbreakAttempt) {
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

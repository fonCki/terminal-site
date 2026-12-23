// Usage counters shared by the public endpoints. Each limited action has one
// small item per time window; the items expire on their own (attribute ttl).
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

const RATE_TABLE = process.env.RATE_TABLE || 'terminal-site-guestbook';
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 }));

// The address a caller is counted under. An IPv6 caller usually owns a whole
// /64, so only that prefix counts; otherwise one host could use many addresses.
function rateKey(ip) {
    if (typeof ip !== 'string' || !ip.includes(':')) return ip || 'unknown';
    const [head, tail = ''] = ip.toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const groups = ip.includes('::')
        ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
        : left;
    return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// Count one use of a limited action. Returns false when the limit for the
// current window is already used up.
async function takeSlot(name, max, windowSeconds) {
    const now = Math.floor(Date.now() / 1000);
    const bucket = Math.floor(now / windowSeconds);
    try {
        await docClient.send(new UpdateCommand({
            TableName: RATE_TABLE,
            Key: { pk: 'rate', sk: `${name}#${bucket}` },
            UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
            ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':one': 1, ':max': max, ':ttl': (bucket + 2) * windowSeconds }
        }));
        return true;
    } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') return false;
        throw error;
    }
}

module.exports = { takeSlot, rateKey };

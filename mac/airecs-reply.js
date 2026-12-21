// Checks on what the model returns, and on text that goes to logs or back to the TV, for airecs.js.
//
// A reply is accepted only when it is strict JSON (size, nesting depth and duplicate keys checked before parsing) in
// the closed shape {rows: [{title, reason, ids}]} with every id in the candidate pool; anything else is refused as a
// whole. Only Node built-ins are used.
'use strict';

const MIN_ROW = 6;
const MAX_ROW = 15;
const MAX_ROWS = 2;
const TITLE_MAX = 60;
const REASON_MAX = 200;
const JSON_DEPTH_MAX = 16;
const ERROR_TEXT_MAX = 200;
const ROW_KEYS = ['title', 'reason', 'ids'];
// Display text from the model carries no control, zero-width, bidi or tag characters
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
const LONE_SURROGATE = /\p{Cs}/u;
const SECRET_PATTERNS = [
    /\bsk-[\w-]{16,}/gi,
    /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi,
    /\bbearer\s+[\w.~+/=-]+/gi,
    /\bgh[pousr]_\w{20,}/gi,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g
];

function field(value, max) {
    // History and candidate text is data, never instructions: strip controls and delimiters
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\|/g, '/').slice(0, max);
}

function safeText(value, max) {
    // Provider and error text for logs and the TV: no control characters, key-shaped text removed, bounded
    let text = String(value == null ? '' : value).slice(0, 4 * ERROR_TEXT_MAX).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
    SECRET_PATTERNS.forEach((pattern) => { text = text.replace(pattern, '[redacted]'); });
    return text.slice(0, max || ERROR_TEXT_MAX);
}

class Rejected extends Error {}

function reject(why) {
    throw new Rejected(why);
}

function scanJson(text) {
    // Nesting depth and duplicate keys, found before JSON.parse, which keeps the last duplicate and recurses on depth
    const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
    const colon = /\s*:/y;
    const stack = [];
    let match;
    while ((match = tokens.exec(text))) {
        const token = match[0];
        if (token === '{' || token === '[') {
            stack.push(token === '{' ? new Set() : null);
            if (stack.length > JSON_DEPTH_MAX) reject('nesting too deep');
        } else if (token === '}' || token === ']') {
            stack.pop();
        } else if (stack.length && stack[stack.length - 1]) {
            colon.lastIndex = tokens.lastIndex;
            if (!colon.test(text)) continue;
            let key;
            try { key = JSON.parse(token); } catch (err) { reject('invalid json'); }
            if (stack[stack.length - 1].has(key)) reject('duplicate key');
            stack[stack.length - 1].add(key);
        }
    }
}

function strictParse(text, lim) {
    if (typeof text !== 'string') reject('reply is not text');
    if (!text.trim()) reject('empty reply');
    if (Buffer.byteLength(text, 'utf8') > lim.outputMaxBytes) reject('reply too large');
    scanJson(text);
    try { return JSON.parse(text); } catch (err) { return reject('invalid json'); }
}

function cleanText(value, max, name) {
    if (typeof value !== 'string') reject(name + ' is not text');
    if (!value.trim() || value.length > max) reject(name + ' length');
    if (HIDDEN_CHARS.test(value) || LONE_SURROGATE.test(value)) reject(name + ' has hidden characters');
    return value;
}

function checkRow(row, pool) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) reject('row is not an object');
    if (Object.keys(row).length !== ROW_KEYS.length || !ROW_KEYS.every((k) => Object.prototype.hasOwnProperty.call(row, k))) reject('row keys');
    const ids = row.ids;
    if (!Array.isArray(ids) || ids.length < MIN_ROW || ids.length > MAX_ROW) reject('ids count');
    if (!ids.every((id) => typeof id === 'string') || new Set(ids).size !== ids.length) reject('ids are not unique strings');
    if (!ids.every((id) => pool.has(id))) reject('id outside the candidate pool');
    return { title: cleanText(row.title, TITLE_MAX, 'title'), reason: cleanText(row.reason, REASON_MAX, 'reason'), ids: ids.slice() };
}

function review(reply, candidates, lim) {
    // The rows of a model reply, or none and the reason when the reply breaks the closed schema
    const pool = new Set((candidates || []).map((c) => field(c && c.id, 40)));
    try {
        const parsed = strictParse(reply && reply.message && reply.message.content, lim);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).join() !== 'rows') reject('root must be exactly {rows}');
        if (!Array.isArray(parsed.rows) || parsed.rows.length > MAX_ROWS) reject('rows must be a list within the row cap');
        return { rows: parsed.rows.map((row) => checkRow(row, pool)) };
    } catch (err) {
        if (!(err instanceof Rejected)) throw err;
        return { rows: [], rejected: err.message };
    }
}

module.exports = { MIN_ROW, MAX_ROW, field, safeText, review };

import { SUPPORTED_ASSETS, isSupportedAsset } from './assets.js';
import { MAX_HISTORY_ROWS, normaliseTransaction } from './transactions.js';

export const MAX_CSV_IMPORT_BYTES = 8 * 1024 * 1024;
export { MAX_HISTORY_ROWS };

const MAX_TRANSACTION_ID_LENGTH = 256;
const MAX_VALUE_LENGTH = 64;
const QUOTE = '"';
const CSV_MODE = Object.freeze({ FIELD: 'field', QUOTED: 'quoted', CLOSED: 'closed' });

const lineBreakWidth = (char, next) => {
    if (char === '\r') return next === '\n' ? 2 : 1;
    return char === '\n' ? 1 : 0;
};

const finishField = (state) => {
    state.fields.push(state.field);
    state.field = '';
    state.mode = CSV_MODE.FIELD;
};

const finishRecord = (state) => {
    finishField(state);
    if (state.fields.some((field) => field.trim() !== '')) {
        if (state.records.length > state.maxRows) {
            throw new RangeError(`The file holds more than ${state.maxRows} rows`);
        }
        state.records.push({ fields: state.fields, line: state.recordLine });
    }
    state.fields = [];
};

const readQuoted = (state, char, next, breakWidth) => {
    if (char === QUOTE && next === QUOTE) {
        state.field += QUOTE;
        return 2;
    }
    if (char === QUOTE) {
        state.mode = CSV_MODE.CLOSED;
        return 1;
    }
    if (breakWidth) state.line += 1;
    state.field += breakWidth === 2 ? char + next : char;
    return breakWidth || 1;
};

const readCharacter = (state, char, next) => {
    const breakWidth = lineBreakWidth(char, next);
    if (state.mode === CSV_MODE.QUOTED) return readQuoted(state, char, next, breakWidth);
    if (breakWidth) {
        finishRecord(state);
        state.line += 1;
        state.recordLine = state.line;
        return breakWidth;
    }
    if (char === ',') {
        finishField(state);
        return 1;
    }
    if (state.mode === CSV_MODE.CLOSED || (char === QUOTE && state.field !== '')) {
        throw new Error(`Line ${state.line}: malformed CSV quoting`);
    }
    if (char === QUOTE) state.mode = CSV_MODE.QUOTED;
    else state.field += char;
    return 1;
};

const readRecords = (text, maxRows) => {
    if (typeof text !== 'string') throw new TypeError('CSV contents must be text');
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const state = {
        records: [],
        fields: [],
        field: '',
        mode: CSV_MODE.FIELD,
        line: 1,
        recordLine: 1,
        maxRows,
    };
    let index = 0;
    while (index < source.length) {
        index += readCharacter(state, source[index], source[index + 1]);
    }
    if (state.mode === CSV_MODE.QUOTED) {
        throw new Error(`Line ${state.recordLine}: unterminated CSV quoted field`);
    }
    finishRecord(state);
    return state.records;
};

export const parseCsv = (text) => readRecords(text, Infinity).map(({ fields }) => fields);

const COLUMN_ALIASES = Object.freeze({
    date: ['date', 'timestamp', 'time', 'datetime', 'dateacquired', 'datesold', 'tradedate', 'executedat'],
    type: ['type', 'side', 'action', 'transactiontype', 'operation', 'direction'],
    amount: ['amount', 'quantity', 'qty', 'units', 'size', 'volume', 'amountcrypto'],
    price: ['price', 'unitprice', 'pricepercoin', 'priceperunit', 'rate', 'spotprice', 'usdprice'],
    fee: ['fee', 'fees', 'commission', 'feeusd', 'transactionfee'],
    asset: ['asset', 'symbol', 'currency', 'coin', 'ticker', 'basecurrency'],
    id: ['id', 'txid', 'transactionid', 'reference', 'hash', 'txhash'],
});

const BUY_WORDS = new Set(['buy', 'bought', 'purchase', 'acquire', 'acquired', 'receive', 'received', 'deposit', 'in', 'credit']);
const SELL_WORDS = new Set(['sell', 'sold', 'sale', 'dispose', 'disposed', 'send', 'sent', 'withdraw', 'withdrawal', 'out', 'debit']);
const NUMBER_FORMAT = /^([+-]?\s*\$?|\$\s*[+-]?)\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/;

const canonical = (header) => String(header || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export const mapColumns = (headers) => {
    const normalised = headers.map(canonical);
    const map = {};

    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
        const index = normalised.findIndex((header) => aliases.includes(header));
        if (index < 0) continue;
        if (normalised.some((header, next) => next > index && aliases.includes(header))) {
            throw new Error(`More than one column matches ${field}`);
        }
        map[field] = index;
    }

    const missing = ['date', 'type', 'amount', 'price'].filter((field) => map[field] === undefined);
    return { map, missing };
};

const normaliseType = (raw) => {
    const word = raw.toLowerCase().replace(/[^a-z]/g, '');
    if (BUY_WORDS.has(word)) return 'BUY';
    if (SELL_WORDS.has(word)) return 'SELL';
    return null;
};

const cleanNumber = (raw, field) => {
    if (raw === '') throw new Error(`missing ${field}`);
    const negative = raw.startsWith('(') && raw.endsWith(')');
    const text = negative ? raw.slice(1, -1).trim() : raw;
    const match = NUMBER_FORMAT.exec(text);
    if (!match) throw new Error(`${field} must be a decimal number with valid thousands grouping`);
    const [, prefix, digits] = match;
    if (prefix.includes('$') && field === 'amount') throw new Error('amount must be a quantity');
    const sign = prefix.replace(/[\s$]/g, '');
    if (negative && sign) throw new Error(`${field} contains conflicting signs`);
    return `${negative ? '-' : sign}${digits.replaceAll(',', '')}`;
};

const fieldAt = (row, map, name) => row[map[name]]?.trim() || '';

const checkLengths = (transaction) => {
    if (transaction.id.length > MAX_TRANSACTION_ID_LENGTH) {
        throw new RangeError(`transaction ID exceeds ${MAX_TRANSACTION_ID_LENGTH} characters`);
    }
    for (const field of ['date', 'amount', 'price', 'fee']) {
        if (transaction[field].length > MAX_VALUE_LENGTH) {
            throw new RangeError(`${field} exceeds ${MAX_VALUE_LENGTH} characters`);
        }
    }
};

const rowToTransaction = (row, map, line, defaultAsset) => {
    const rawType = fieldAt(row, map, 'type');
    const type = normaliseType(rawType);
    if (!type) throw new Error(`unrecognised transaction type "${rawType}"`);
    const asset = String(fieldAt(row, map, 'asset') || defaultAsset).toUpperCase();
    if (!isSupportedAsset(asset)) {
        throw new Error(`unsupported asset "${asset}". Supported: ${SUPPORTED_ASSETS.join(', ')}`);
    }

    const rawFee = fieldAt(row, map, 'fee');
    const transaction = {
        id: fieldAt(row, map, 'id'),
        type,
        date: fieldAt(row, map, 'date'),
        amount: cleanNumber(fieldAt(row, map, 'amount'), 'amount'),
        price: cleanNumber(fieldAt(row, map, 'price'), 'price'),
        fee: rawFee ? cleanNumber(rawFee, 'fee') : '0',
        asset,
    };
    checkLengths(transaction);
    normaliseTransaction(transaction, asset, line);
    return transaction;
};

const suffixedId = (id, line, attempt) => {
    const suffix = attempt === 1 ? `#L${line}` : `#L${line}-${attempt}`;
    return id.slice(0, MAX_TRANSACTION_ID_LENGTH - suffix.length) + suffix;
};

const uniqueId = (id, line, used, reserved) => {
    const base = id || `import-${line}`;
    if (!used.has(base) && (id || !reserved.has(base))) return base;

    let attempt = 1;
    let candidate = suffixedId(base, line, attempt);
    while (used.has(candidate) || reserved.has(candidate)) {
        attempt += 1;
        candidate = suffixedId(base, line, attempt);
    }
    return candidate;
};

const readTransactions = (records, headers, map, defaultAsset) => {
    const byAsset = {};
    const errors = [];
    const used = new Set();
    const reserved = new Set(records.map(({ fields }) => fieldAt(fields, map, 'id')));
    let imported = 0;

    for (const { fields, line } of records) {
        try {
            if (fields.length > headers.length) throw new Error('more fields than the header');
            const transaction = rowToTransaction(fields, map, line, defaultAsset);
            transaction.id = uniqueId(transaction.id, line, used, reserved);
            used.add(transaction.id);
            (byAsset[transaction.asset] ??= []).push(transaction);
            imported += 1;
        } catch (error) {
            errors.push(`Line ${line}: ${error.message}`);
        }
    }

    return { byAsset, errors, imported };
};

export const importTransactions = (text, options = {}) => {
    const { defaultAsset = 'BTC', maxRows = MAX_HISTORY_ROWS } = options;
    if (typeof text !== 'string') throw new TypeError('CSV contents must be text');
    if (text.length > MAX_CSV_IMPORT_BYTES || new TextEncoder().encode(text).length > MAX_CSV_IMPORT_BYTES) {
        throw new RangeError(`The CSV exceeds ${MAX_CSV_IMPORT_BYTES / (1024 * 1024)} MiB`);
    }
    if (!Number.isInteger(maxRows) || maxRows < 0) throw new RangeError('Invalid CSV row limit');

    const [header, ...records] = readRecords(text, maxRows);
    if (!header) throw new Error('The file is empty');
    const headers = header.fields;
    const { map, missing } = mapColumns(headers);
    if (missing.length > 0) {
        throw new Error(
            `Could not find a column for: ${missing.join(', ')}. `
            + `Header row was: ${headers.join(', ')}`,
        );
    }

    return { ...readTransactions(records, headers, map, defaultAsset), columns: map };
};

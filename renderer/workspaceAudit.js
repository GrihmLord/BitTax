import { SUPPORTED_ASSETS } from '../src/core/assets.js';
import { calculateGains } from '../src/core/gains.js';
import { TERM } from '../src/core/holdingPeriod.js';
import { bytesToHex, sha256, utf8ToBytes } from '../src/core/sha256.js';
import { MAX_HISTORY_ROWS, normaliseTransaction } from '../src/core/transactions.js';

const MAX_ID_LENGTH = 256;

export const auditHistories = (histories, settings, lotState) => Object.fromEntries(
    SUPPORTED_ASSETS.map((asset) => {
        const history = histories[asset];
        const result = history?.length ? calculateGains(history, {
            asset,
            method: settings.method,
            applyWashSale: settings.applyWashSale,
            respectFrozen: settings.respectFrozen,
            lotState,
        }) : null;
        return [asset, result];
    }),
);

const tradeIdentity = (row, asset) => {
    const trade = normaliseTransaction(row, asset);
    return [trade.asset, trade.type, trade.timestamp, trade.units, trade.price, trade.feeCents].join('|');
};

const knownTrades = (histories) => {
    const trades = new Map();
    for (const [asset, rows] of Object.entries(histories)) {
        for (const row of rows) {
            const matches = trades.get(row.id) ?? [];
            matches.push({ row, asset });
            trades.set(row.id, matches);
        }
    }
    return trades;
};

const matchesTrade = (known, identity) => {
    if (known.length !== 1) return false;
    try {
        return tradeIdentity(known[0].row, known[0].asset) === identity;
    } catch {
        return false;
    }
};

const hasAnnotation = (workspace, id) =>
    Object.hasOwn(workspace.txNotes, id) || Object.hasOwn(workspace.lotState, `lot:${id}`);

const replacementId = (id, identity, existing, incoming, workspace) => {
    const digest = bytesToHex(sha256(utf8ToBytes(identity))).slice(0, 20);
    for (let counter = 1; counter <= MAX_HISTORY_ROWS; counter += 1) {
        const suffix = counter === 1 ? `#${digest}` : `#${digest}-${counter}`;
        const candidate = id.slice(0, MAX_ID_LENGTH - suffix.length) + suffix;
        const known = existing.get(candidate) ?? [];
        if (incoming.has(candidate)) continue;
        if (matchesTrade(known, identity) || (known.length === 0 && !hasAnnotation(workspace, candidate))) {
            return candidate;
        }
    }
    throw new RangeError('The import contains too many overlapping transaction IDs.');
};

const avoidAnnotationCollisions = (workspace, byAsset) => {
    const existing = knownTrades(workspace.histories);
    const incoming = new Set(Object.values(byAsset).flatMap((rows) => rows.map((row) => row.id)));
    return Object.fromEntries(Object.entries(byAsset).map(([asset, rows]) => [
        asset,
        rows.map((row) => {
            const known = existing.get(row.id) ?? [];
            const identity = tradeIdentity(row, asset);
            if (matchesTrade(known, identity)) return row;
            const annotated = hasAnnotation(workspace, row.id);
            if (!annotated && known.every((entry) => entry.asset === asset)) {
                const candidate = replacementId(row.id, identity, existing, incoming, workspace);
                if (!matchesTrade(existing.get(candidate) ?? [], identity)) return row;
                incoming.add(candidate);
                return { ...row, id: candidate };
            }
            const id = replacementId(row.id, identity, existing, incoming, workspace);
            incoming.add(id);
            return { ...row, id };
        }),
    ]));
};

export const stageHistoryImport = (workspace, byAsset) => {
    const histories = { ...workspace.histories, ...avoidAnnotationCollisions(workspace, byAsset) };
    const count = Object.values(histories).reduce((total, rows) => total + rows.length, 0);
    if (count > MAX_HISTORY_ROWS) throw new RangeError(`A workspace can hold up to ${MAX_HISTORY_ROWS.toLocaleString('en-US')} transactions.`);
    return { histories, results: auditHistories(histories, workspace.settings, workspace.lotState) };
};

export const disposalsForYear = (disposals, year) =>
    disposals.filter((disposal) => Number(disposal.soldDate.split('-')[0]) === year);

export const gainsForYear = (results, year) => {
    const totals = { shortTermGainCents: 0n, longTermGainCents: 0n, missingBasisCount: 0 };
    for (const result of Object.values(results)) {
        if (!result) continue;
        for (const disposal of disposalsForYear(result.disposals, year)) {
            if (!disposal.acquiredDate) totals.missingBasisCount++;
            if (disposal.term === TERM.LONG) totals.longTermGainCents += disposal.gainCents;
            if (disposal.term === TERM.SHORT) totals.shortTermGainCents += disposal.gainCents;
        }
    }
    return totals;
};

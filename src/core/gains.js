/**
 * gains.js
 * The single capital gains engine. Every surface — desktop renderer, React
 * Native screens, CLI verifiers, tests — calls this and only this, so the
 * numbers cannot drift between them.
 */

import { getAsset } from './assets.js';
import { normaliseHistory } from './transactions.js';
import { createLot, drawFromLot, orderLotsForDisposal, isCostBasisMethod, COST_BASIS_METHODS } from './lots.js';
import { applyWashSales } from './washsale.js';
import { classifyTerm, daysHeld, TERM } from './holdingPeriod.js';
import { valueOf, allocate } from './money.js';
import { minBigInt } from './decimal.js';

const DEFAULTS = Object.freeze({
    method: 'FIFO',
    applyWashSale: true,
    respectFrozen: true,
});

/** Records one lot-level disposal line. Form 8949 wants one row per lot. */
const makeDisposal = ({ tx, lot, units, basisCents, proceedsCents, sequence }) => ({
    id: `${tx.id}:${lot ? lot.id : 'unmatched'}:${sequence}`,
    txId: tx.id,
    lotId: lot ? lot.id : null,
    asset: tx.asset,
    decimals: tx.decimals,
    acquiredDate: lot ? lot.acquiredDate : null,
    holdingStartAt: lot ? lot.holdingStartAt : tx.timestamp,
    soldDate: tx.date,
    soldAt: tx.timestamp,
    units,
    proceedsCents,
    basisCents,
    rawGainCents: proceedsCents - basisCents,
    disallowedLossCents: 0n,
    cascadedAdjustmentCents: 0n,
    washSale: false,
    replacementLotIds: [],
    fromFrozenLot: Boolean(lot && lot.frozen),
    isCoinJoin: tx.isCoinJoin,
    isLightning: tx.isLightning,
    sequence,
});

/**
 * Consumes inventory for one SELL, emitting a disposal per lot touched.
 * Proceeds are split by rounding each cumulative share and taking the delta.
 */
const disposeSell = (tx, lots, disposals, warnings, options) => {
    const grossCents = valueOf(tx.units, tx.decimals, tx.price);
    const netProceedsCents = grossCents - tx.feeCents;
    const order = orderLotsForDisposal(lots, options.method, options.respectFrozen);

    let unitsRemaining = tx.units;
    let proceedsRemaining = netProceedsCents;

    for (const lot of order) {
        if (unitsRemaining <= 0n) break;

        const take = minBigInt(lot.units, unitsRemaining);
        const basisCents = drawFromLot(lot, take);
        unitsRemaining -= take;
        const nextRemaining = netProceedsCents - allocate(netProceedsCents, tx.units - unitsRemaining, tx.units);
        const proceedsCents = proceedsRemaining - nextRemaining;
        proceedsRemaining = nextRemaining;

        if (lot.frozen) {
            warnings.push({
                code: 'FROZEN_LOT_SPENT',
                txId: tx.id,
                lotId: lot.id,
                message: `Sale ${tx.id} on ${tx.date} had to draw on frozen lot ${lot.id}; unfrozen inventory was exhausted.`,
            });
        }

        disposals.push(makeDisposal({ tx, lot, units: take, basisCents, proceedsCents, sequence: disposals.length }));

    }

    if (unitsRemaining > 0n) recordUncoveredDisposal(tx, unitsRemaining, proceedsRemaining, disposals, warnings);
};

const recordUncoveredDisposal = (tx, unitsRemaining, proceedsRemaining, disposals, warnings) => {
    warnings.push({
        code: 'INSUFFICIENT_INVENTORY',
        txId: tx.id,
        message: `Sale ${tx.id} on ${tx.date} exceeds recorded holdings. `
            + `Workspace totals use a provisional zero cost basis. Import the missing acquisition to resolve this row.`,
    });
    disposals.push(makeDisposal({
        tx,
        lot: null,
        units: unitsRemaining,
        basisCents: 0n,
        proceedsCents: proceedsRemaining,
        sequence: disposals.length,
    }));
};

/**
 * Resolves each disposal's final gain and term once wash sale adjustments,
 * including holding period tacking, have settled.
 */
const finaliseDisposals = (disposals, lotsById) => {
    for (const disposal of disposals) {
        const lot = lotsById.get(disposal.lotId);
        if (lot) disposal.holdingStartAt = lot.holdingStartAt;

        disposal.gainCents = disposal.proceedsCents - disposal.basisCents + disposal.disallowedLossCents;
        disposal.term = classifyTerm(disposal.holdingStartAt, disposal.soldAt);
        disposal.daysHeld = daysHeld(disposal.holdingStartAt, disposal.soldAt);
    }
};

/** Aggregates the report into the figures a Schedule D summary needs. */
const summarise = (disposals, openLots, decimals) => {
    const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0n);
    const shortTerm = disposals.filter((d) => d.term === TERM.SHORT);
    const longTerm = disposals.filter((d) => d.term === TERM.LONG);

    return {
        decimals,
        disposalCount: disposals.length,
        proceedsCents: sum(disposals, (d) => d.proceedsCents),
        basisCents: sum(disposals, (d) => d.basisCents),
        netGainCents: sum(disposals, (d) => d.gainCents),
        shortTermGainCents: sum(shortTerm, (d) => d.gainCents),
        longTermGainCents: sum(longTerm, (d) => d.gainCents),
        shortTermCount: shortTerm.length,
        longTermCount: longTerm.length,
        disallowedLossCents: sum(disposals, (d) => d.disallowedLossCents),
        washSaleCount: disposals.filter((d) => d.washSale).length,
        openUnits: sum(openLots, (lot) => lot.units),
        openBasisCents: sum(openLots, (lot) => lot.basisCents),
    };
};

const auditSettings = (options) => {
    const asset = getAsset(options.asset || 'BTC');
    const method = String(options.method || DEFAULTS.method).toUpperCase();
    if (!isCostBasisMethod(method)) {
        throw new RangeError(`Unknown cost basis method "${options.method}". Supported: ${COST_BASIS_METHODS.join(', ')}`);
    }
    return {
        asset: asset.symbol,
        method,
        applyWashSale: options.applyWashSale ?? DEFAULTS.applyWashSale,
        respectFrozen: options.respectFrozen ?? DEFAULTS.respectFrozen,
    };
};

const auditAsset = (transactions, fallbackAsset) => {
    const asset = getAsset(transactions[0]?.asset ?? fallbackAsset);
    if (transactions.some((tx) => tx.asset !== asset.symbol)) {
        throw new RangeError('A gains audit requires transactions for a single asset');
    }
    return asset;
};

const lotForBuy = (tx, lotState) => {
    const lot = createLot(tx, valueOf(tx.units, tx.decimals, tx.price));
    const state = lotState[lot.id];
    if (!state) return lot;
    lot.frozen = Boolean(state.frozen);
    lot.label = typeof state.label === 'string' ? state.label : '';
    return lot;
};

/**
 * Runs a full audit over a trade history.
 *
 * @param {Array<object>} history - raw transactions
 * @param {object} [options]
 * @param {string} [options.asset='BTC'] - default asset for rows that omit one
 * @param {'FIFO'|'LIFO'|'HIFO'} [options.method='FIFO']
 * @param {boolean} [options.applyWashSale=true] - conservative section 1091 treatment
 * @param {boolean} [options.respectFrozen=true] - hold frozen lots back from selection
 * @param {Object<string,{frozen?:boolean,label?:string}>} [options.lotState] - coin control state by lot id
 * @returns {{disposals:Array, openLots:Array, lots:Array, summary:object, warnings:Array, options:object}}
 */
export const calculateGains = (history, options = {}) => {
    const settings = auditSettings(options);
    const lotState = options.lotState || {};
    const transactions = normaliseHistory(history, settings.asset);
    const asset = auditAsset(transactions, settings.asset);
    settings.asset = asset.symbol;
    const lots = [];
    const disposals = [];
    const warnings = [];

    for (const tx of transactions) {
        if (tx.type === 'BUY') {
            lots.push(lotForBuy(tx, lotState));
        } else {
            disposeSell(tx, lots, disposals, warnings, settings);
        }
    }

    if (settings.applyWashSale) applyWashSales(disposals, lots);

    const lotsById = new Map(lots.map((lot) => [lot.id, lot]));
    finaliseDisposals(disposals, lotsById);

    const openLots = lots.filter((lot) => lot.units > 0n);
    return {
        transactions,
        disposals,
        lots,
        openLots,
        summary: summarise(disposals, openLots, asset.decimals),
        warnings,
        options: settings,
    };
};

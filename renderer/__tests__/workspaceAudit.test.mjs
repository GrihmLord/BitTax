import test from 'node:test';
import assert from 'node:assert/strict';
import { auditHistories, disposalsForYear, gainsForYear, stageHistoryImport } from '../workspaceAudit.js';
import { createStore } from '../store.js';

const trade = (id, asset, type, date, amount, price) => ({ id, asset, type, date, amount, price });
const settings = { method: 'FIFO', applyWashSale: false, respectFrozen: true };

test('filing report inputs use the disposal year while basis uses earlier inventory', () => {
    const results = auditHistories({
        BTC: [
            trade('b1', 'BTC', 'BUY', '2023-01-01', '2', '100'),
            trade('s1', 'BTC', 'SELL', '2024-04-01', '1', '150'),
            trade('s2', 'BTC', 'SELL', '2025-01-01', '1', '175'),
        ],
        ETH: [
            trade('b2', 'ETH', 'BUY', '2024-01-01', '1', '20'),
            trade('s3', 'ETH', 'SELL', '2024-02-01', '1', '25'),
        ],
    }, settings, {});
    assert.deepEqual(gainsForYear(results, 2024), { shortTermGainCents: 500n, longTermGainCents: 5000n, missingBasisCount: 0 });
    assert.deepEqual(gainsForYear(results, 2025), { shortTermGainCents: 0n, longTermGainCents: 7500n, missingBasisCount: 0 });
    assert.deepEqual(disposalsForYear(results.BTC.disposals, 2025).map(({ txId }) => txId), ['s2']);
    assert.equal(results.BTC.disposals.length, 2);
});

test('missing basis is counted only in the sale year being estimated', () => {
    const results = auditHistories({ BTC: [trade('sale', 'BTC', 'SELL', '2026-01-01', '1', '200')] }, settings, {});
    assert.equal(gainsForYear(results, 2025).missingBasisCount, 0);
    assert.deepEqual(gainsForYear(results, 2026), { shortTermGainCents: 20000n, longTermGainCents: 0n, missingBasisCount: 1 });
});

test('replacement keeps other assets and avoids a note and freeze collision', () => {
    const store = createStore();
    const eth = [trade('same', 'ETH', 'BUY', '2024-01-01', '3', '10')];
    store.histories = { ETH: eth };
    store.txNotes.same = 'Retain this note on ETH';
    store.lotState['lot:same'] = { frozen: true, label: 'ETH lot' };
    const incoming = { BTC: [trade('same', 'BTC', 'BUY', '2024-03-01', '1', '300')] };
    const candidate = stageHistoryImport(store, incoming);
    assert.deepEqual(candidate.histories.ETH, eth);
    assert.notEqual(candidate.histories.BTC[0].id, 'same');
    assert.equal(candidate.histories.BTC[0].id, stageHistoryImport(store, incoming).histories.BTC[0].id);
    assert.equal(incoming.BTC[0].id, 'same');
    assert.equal(store.txNotes.same, 'Retain this note on ETH');
    assert.deepEqual(store.histories, { ETH: eth });
});

test('a failed candidate leaves the active history and existing results intact', () => {
    const store = createStore();
    store.histories = { BTC: [trade('b1', 'BTC', 'BUY', '2024-01-01', '5', '100')] };
    store.results = auditHistories(store.histories, settings, {});
    assert.throws(() => stageHistoryImport(store, {
        BTC: [trade('b-new', 'BTC', 'BUY', '2024-02-31', '1', '100')],
    }), /Date does not exist/);
    assert.equal(store.histories.BTC[0].id, 'b1');
    assert.equal(store.results.BTC.openLots[0].txId, 'b1');
});

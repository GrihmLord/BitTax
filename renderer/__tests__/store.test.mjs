import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, createWorkspaceStorage, setLotState, setTxNote, pruneEmptyAnnotations } from '../store.js';
import { pageOf, summariseHoldings } from '../views.js';
import { DEMO_HISTORY, DEMO_MARK_PRICES } from './fixtures/demoProfile.js';

const status = { available: true, hasVault: false, reason: null };
const noVault = { ok: true, exists: false, payload: null };
const testApi = (overrides = {}) => ({
    status: async () => status,
    load: async () => noVault,
    save: async () => ({ ok: true }),
    clear: async () => ({ ok: true, existed: true }),
    ...overrides,
});

test('hydration restores persisted state, decimal settings and own note keys', async () => {
    const store = createStore();
    const notes = Object.fromEntries([['__proto__', 'valid field'], ['constructor', 'another note']]);
    const storage = createWorkspaceStorage(store, {
        api: testApi({
            status: async () => ({ ...status, hasVault: true }),
            load: async () => ({
                ok: true,
                exists: true,
                payload: {
                    histories: { BTC: [DEMO_HISTORY.BTC[0]] },
                    settings: { otherIncome: '12345.67', taxYear: 2025 },
                    txNotes: notes,
                },
            }),
        }),
    });

    assert.deepEqual(await storage.hydrate(), { ok: true, restored: true, transactionCount: 1 });
    assert.equal(store.settings.otherIncome, '12345.67');
    assert.equal(store.settings.method, 'FIFO');
    assert.equal(store.txNotes.__proto__, 'valid field');
    assert.equal(store.txNotes.constructor, 'another note');
    assert.equal(store.txNotes.toString, undefined);
    assert.equal(store.vault.hasVault, true);
});

test('missing encryption or rejected reads leave storage unavailable for saves', async () => {
    let writes = 0;
    const unavailable = createStore();
    const readOnly = createStore();
    const save = async () => { writes++; return { ok: true }; };
    const unreachable = createWorkspaceStorage(unavailable, {
        api: testApi({ status: async () => ({ available: false, hasVault: true, reason: 'Missing OS keystore' }), save }),
    });
    const blocked = createWorkspaceStorage(readOnly, {
        api: testApi({ load: async () => { throw Error('Unreadable vault'); }, save }),
    });
    assert.equal((await unreachable.hydrate()).reason, 'Missing OS keystore');
    assert.equal(unavailable.vault.access, 'session');
    assert.equal((await blocked.hydrate()).reason, 'Unreadable vault');
    assert.equal(readOnly.vault.access, 'read-only');
    assert.equal((await unreachable.save()).skipped, true);
    assert.equal((await blocked.save()).skipped, true);
    assert.equal(writes, 0);
});

test('real changes submit an immediate snapshot and older replies cannot replace the latest status', async () => {
    const store = createStore();
    const snapshots = [];
    const finishes = [];
    const storage = createWorkspaceStorage(store, {
        api: testApi({ save: (snapshot) => {
            snapshots.push(snapshot);
            return new Promise((resolve) => finishes.push(resolve));
        } }),
    });
    await storage.hydrate();

    store.settings.otherIncome = '1000.01';
    store.markPrices.BTC = '90000.12345678';
    const first = storage.save();
    store.markPrices.BTC = '95000';
    const second = storage.save();
    assert.equal(store.vault.operation, 'save');
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].markPrices.BTC, '90000.12345678');
    assert.equal(snapshots[0].settings.otherIncome, '1000.01');
    assert.equal(snapshots[1].markPrices.BTC, '95000');

    finishes[1]({ ok: true });
    finishes[0]({ ok: false, error: 'Stale failure' });
    await Promise.all([first, second]);
    assert.equal(store.vault.hasVault, true);
    assert.equal(store.vault.saveError, null);
});

test('save rejection is visible and the same workspace can retry', async () => {
    const store = createStore();
    const states = [];
    let attempt = 0;
    const storage = createWorkspaceStorage(store, {
        onChange: (vault) => states.push({ ...vault }),
        api: testApi({ save: async () => {
            attempt++;
            if (attempt === 1) throw Error('Disk unavailable');
            return { ok: true };
        } }),
    });
    await storage.hydrate();

    assert.equal((await storage.save()).ok, false);
    assert.equal(store.vault.saveError, 'Disk unavailable');
    assert.equal(states.at(-2).operation, 'save');
    assert.equal((await storage.save()).ok, true);
    assert.equal(store.vault.saveError, null);
});

test('demo workspaces have separate histories, notes and prices and cannot reach autosave', async () => {
    const workspace = createStore({ histories: { BTC: [DEMO_HISTORY.BTC[0]] }, markPrices: { BTC: '1234' } });
    const demo = createStore({ histories: DEMO_HISTORY, markPrices: DEMO_MARK_PRICES });
    const snapshots = [];
    const storage = createWorkspaceStorage(workspace, {
        api: testApi({ save: async (snapshot) => { snapshots.push(snapshot); return { ok: true }; } }),
    });
    await storage.hydrate();

    demo.markPrices.BTC = '4567';
    demo.histories.BTC[0].amount = '2';
    setTxNote(demo, '__proto__', 'demo only');
    assert.equal((await storage.save(demo)).skipped, true);
    assert.equal((await storage.save(workspace)).ok, true);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].histories.BTC[0].amount, DEMO_HISTORY.BTC[0].amount);
    assert.equal(snapshots[0].markPrices.BTC, '1234');
    assert.equal(Object.hasOwn(snapshots[0].txNotes, '__proto__'), false);
});

test('clear blocks saves and resets the workspace only once the disk operation succeeds', async () => {
    const store = createStore();
    let finishClear;
    const storage = createWorkspaceStorage(store, {
        api: testApi({ clear: () => new Promise((resolve) => { finishClear = resolve; }) }),
    });
    await storage.hydrate();
    store.settings.otherIncome = '123.45';
    store.histories.BTC = [DEMO_HISTORY.BTC[0]];
    setTxNote(store, 'constructor', 'retain while clearing');

    const failed = storage.clear();
    assert.equal(store.vault.operation, 'clear');
    assert.equal((await storage.save()).skipped, true);
    finishClear({ ok: false, error: 'Could not clear' });
    assert.equal((await failed).ok, false);
    assert.equal(store.settings.otherIncome, '123.45');
    assert.equal(store.txNotes.constructor, 'retain while clearing');

    const cleared = storage.clear();
    finishClear({ ok: true, existed: true });
    assert.equal((await cleared).ok, true);
    assert.deepEqual(store.histories, {});
    assert.equal(store.settings.otherIncome, '');
    assert.equal(store.txNotes.constructor, undefined);
    assert.equal(store.vault.hasVault, false);
});

test('empty annotations are removed without pruning other transaction and lot IDs', () => {
    const store = createStore();
    setTxNote(store, '__proto__', 'new note');
    setTxNote(store, '__proto__', '');
    setTxNote(store, 'constructor', 'keep');
    setLotState(store, 'empty', { label: '' });
    setLotState(store, 'frozen', { frozen: true });
    pruneEmptyAnnotations(store);

    assert.deepEqual(Object.entries(store.txNotes), [['constructor', 'keep']]);
    assert.deepEqual(Object.keys(store.lotState), ['frozen']);
});

test('unrealised return is available only when all holdings have marks, including a zero mark', () => {
    const priced = { valueCents: 10000n, basisCents: 5000n };
    const unpriced = { valueCents: null, basisCents: 100000n };
    assert.equal(summariseHoldings([priced, unpriced]).totalValue, 10000n);
    assert.equal(summariseHoldings([priced, unpriced]).unrealised, null);
    assert.equal(summariseHoldings([priced]).unrealised, 5000n);
    assert.equal(summariseHoldings([{ ...priced, valueCents: 0n }]).unrealised, -5000n);
    assert.equal(summariseHoldings([]).unrealised, null);
});

test('paging keeps every row and clamps a page after the filter shrinks', () => {
    const rows = Array.from({ length: 52 }, (_, index) => index);
    const pages = [0, 1, 2].map((index) => pageOf(rows, index));
    assert.deepEqual(pages.flatMap(({ items }) => items), rows);
    assert.deepEqual(pages.map(({ start }) => start), [0, 25, 50]);
    assert.equal(pageOf(rows.slice(0, 2), 2).index, 0);
    assert.deepEqual(pageOf([], -1).items, []);
});

test('backup and restore lock local writes and a failed restore keeps the current workspace', async () => {
    const store = createStore();
    let finish;
    const operation = () => new Promise((resolve) => { finish = resolve; });
    const storage = createWorkspaceStorage(store, { api: testApi({ backup: operation, restore: operation }) });
    await storage.hydrate();
    store.settings.otherIncome = '123.45';

    const backup = storage.backup();
    assert.equal(store.vault.operation, 'backup');
    assert.equal((await storage.save()).skipped, true);
    finish({ ok: true });
    assert.equal((await backup).ok, true);

    const restore = storage.restore();
    assert.equal(store.vault.operation, 'restore');
    assert.equal((await storage.save()).skipped, true);
    assert.equal((await storage.clear()).ok, false);
    finish({ ok: false, error: 'Invalid backup' });
    assert.equal((await restore).error, 'Invalid backup');
    assert.equal(store.settings.otherIncome, '123.45');
    assert.equal(store.vault.operation, null);
});

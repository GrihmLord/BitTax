import { DEFAULT_TAX_YEAR, FILING_STATUS } from '../src/core/taxTables.js';

export const bridge = () => (typeof window !== 'undefined' ? window.bittax : undefined);

const dataMap = (entries) => Object.assign(Object.create(null), entries);

export const createStore = ({ histories = {}, markPrices = {} } = {}) => ({
    histories: structuredClone(histories),
    markPrices: { ...markPrices },
    lotState: dataMap(),
    txNotes: dataMap(),
    results: {},
    taxEstimate: null,
    addresses: [],
    notices: [],
    keyInfo: null,
    vault: { available: false, hasVault: false, access: 'checking', operation: null, reason: null, saveError: null },
    settings: {
        asset: 'BTC',
        method: 'FIFO',
        applyWashSale: true,
        respectFrozen: true,
        taxYear: DEFAULT_TAX_YEAR,
        filingStatus: FILING_STATUS.SINGLE,
        otherIncome: '',
    },
});

export const NOTICE_LEVEL = Object.freeze({ INFO: 'info', WARNING: 'warning', ERROR: 'error' });

export const addNotice = (store, level, code, message) => {
    const exists = store.notices.some((notice) => notice.code === code && notice.message === message);
    if (!exists) store.notices.push({ level, code, message });
};

export const clearNotices = (store, predicate) => {
    store.notices = predicate ? store.notices.filter((notice) => !predicate(notice)) : [];
};

export const getLotState = (store, lotId) => store.lotState[lotId] || { frozen: false, label: '' };

export const setLotState = (store, lotId, patch) => {
    store.lotState[lotId] = { ...getLotState(store, lotId), ...patch };
};

export const setTxNote = (store, txId, note) => {
    if (note) store.txNotes[txId] = note;
    else delete store.txNotes[txId];
};

export const pruneEmptyAnnotations = (store) => {
    for (const [id, entry] of Object.entries(store.lotState)) {
        if (!entry.frozen && !entry.label) delete store.lotState[id];
    }
    for (const [id, note] of Object.entries(store.txNotes)) {
        if (!note) delete store.txNotes[id];
    }
};

const snapshot = (store) => structuredClone({
    lotState: store.lotState,
    txNotes: store.txNotes,
    histories: store.histories,
    markPrices: store.markPrices,
    settings: {
        method: store.settings.method,
        asset: store.settings.asset,
        applyWashSale: store.settings.applyWashSale,
        respectFrozen: store.settings.respectFrozen,
        taxYear: store.settings.taxYear,
        filingStatus: store.settings.filingStatus,
        otherIncome: store.settings.otherIncome,
    },
});

const applySavedWorkspace = (store, payload) => {
    store.lotState = dataMap(payload.lotState);
    store.txNotes = dataMap(payload.txNotes);
    store.histories = payload.histories || {};
    store.markPrices = payload.markPrices || {};
    store.settings = { ...store.settings, ...payload.settings };
    if (!store.settings.taxYear) store.settings.taxYear = DEFAULT_TAX_YEAR;
};

const invokeVault = async (invoke) => {
    try {
        return await invoke();
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
};

const showLoadFailure = (update, access, reason) => {
    update({ access, reason });
    return { ok: false, reason };
};

const hydrate = async (store, { api, update }) => {
    if (!api) return showLoadFailure(update, 'session', 'Open BitTax in the desktop app to save this workspace.');

    const status = await invokeVault(() => api.status());
    if (status.ok === false) return showLoadFailure(update, 'read-only', status.error);
    update({ available: status.available, hasVault: status.hasVault });
    if (!status.available) return showLoadFailure(update, 'session', status.reason || 'OS encryption is unavailable.');

    const restored = await invokeVault(() => api.load());
    if (!restored.ok) {
        if (restored.exists) update({ hasVault: true });
        return showLoadFailure(update, 'read-only', restored.error);
    }

    if (restored.exists && restored.payload) applySavedWorkspace(store, restored.payload);
    update({ access: 'open', hasVault: restored.exists, reason: null });
    if (!restored.exists || !restored.payload) return { ok: true, restored: false };
    const transactionCount = Object.values(store.histories).reduce((count, history) => count + history.length, 0);
    return { ok: true, restored: true, transactionCount };
};

export const vaultMaintenance = (vault) => ['clear', 'backup', 'restore'].includes(vault.operation);

const save = async (store, control) => {
    const { api, update } = control;
    if (store.vault.access !== 'open' || vaultMaintenance(store.vault)) return { ok: false, skipped: true };

    const request = ++control.latest;
    update({ operation: 'save', saveError: null });
    const outcome = await invokeVault(() => api.save(snapshot(store)));
    if (request !== control.latest) return outcome;

    const operation = vaultMaintenance(store.vault) ? store.vault.operation : null;
    update({
        operation,
        hasVault: store.vault.hasVault || outcome.ok,
        saveError: outcome.ok ? null : outcome.error || 'The vault could not save the workspace.',
    });
    return outcome;
};

const clear = async (store, control) => {
    const { api, update } = control;
    if (!api || vaultMaintenance(store.vault)) return { ok: false, error: 'The vault is unavailable.' };

    update({ operation: 'clear' });
    const outcome = await invokeVault(() => api.clear());
    if (!outcome.ok) {
        update({ operation: null });
        return outcome;
    }

    control.latest++;
    const { vault } = store;
    Object.assign(store, createStore(), { vault });
    update({
        access: vault.available ? 'open' : 'session',
        hasVault: false,
        operation: null,
        reason: vault.available ? null : vault.reason,
        saveError: null,
    });
    return outcome;
};

const runFileAction = async (store, control, action) => {
    const { api, update } = control;
    if (!api?.[action] || !store.vault.available || store.vault.operation) {
        return { ok: false, error: 'Encrypted workspace storage is busy or unavailable.' };
    }
    update({ operation: action });
    const outcome = await invokeVault(() => api[action]());
    if (!outcome.ok || action === 'backup') {
        update({ operation: null });
        return outcome;
    }
    const { vault } = store;
    control.latest++;
    Object.assign(store, createStore(), { vault });
    applySavedWorkspace(store, outcome.payload);
    update({ access: 'open', hasVault: true, operation: null, reason: null, saveError: null });
    return outcome;
};

export const createWorkspaceStorage = (store, { api = bridge()?.vault, onChange = () => {} } = {}) => {
    const control = {
        api,
        latest: 0,
        update: (patch) => onChange(Object.assign(store.vault, patch)),
    };
    return {
        hydrate: () => hydrate(store, control),
        save: (workspace = store) => workspace === store ? save(store, control) : Promise.resolve({ ok: false, skipped: true }),
        clear: () => clear(store, control),
        backup: () => runFileAction(store, control, 'backup'),
        restore: () => runFileAction(store, control, 'restore'),
    };
};

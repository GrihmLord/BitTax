/**
 * ipc.js  (main process only)
 * The complete privileged surface available to the renderer.
 *
 * Every channel validates its input before acting. The renderer is treated as
 * untrusted: it renders data the user pasted in, so a bug there must not become
 * a way to write arbitrary files or fill the disk.
 */

const path = require('node:path');
const fs = require('node:fs/promises');

const { createVault, VaultError } = require('./vault.js');

const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const MAX_LABEL_LENGTH = 512;
const MAX_NOTE_LENGTH = 2048;
const MAX_ENTRIES = 10000;
const MAX_TRANSACTION_ID_LENGTH = 256;
const MAX_LOT_ID_LENGTH = MAX_TRANSACTION_ID_LENGTH + 'lot:'.length;
const SUPPORTED_ASSETS = ['BTC', 'ETH'];
const FILING_STATUSES = ['single', 'married_joint', 'married_separate', 'head_of_household'];

const MAX_KEY_LENGTH = 256;

const CHANNELS = Object.freeze({
    APP_INFO: 'bittax:app:info',
    VAULT_STATUS: 'bittax:vault:status',
    VAULT_LOAD: 'bittax:vault:load',
    VAULT_SAVE: 'bittax:vault:save',
    VAULT_CLEAR: 'bittax:vault:clear',
    VAULT_BACKUP: 'bittax:vault:backup',
    VAULT_RESTORE: 'bittax:vault:restore',
    EXPORT_CSV: 'bittax:export:csv',
    DERIVE_STATUS: 'bittax:derive:status',
    DERIVE_ADDRESSES: 'bittax:derive:addresses',
});

/**
 * `derive.mjs` is ESM and this module is CommonJS, so it is pulled in with a
 * dynamic import. Loading it lazily also keeps the elliptic curve self-test out
 * of application startup — it only runs the first time someone asks for
 * addresses.
 */
let derivationModule = null;
const loadDerivation = async () => {
    if (!derivationModule) derivationModule = await import('./derive.mjs');
    return derivationModule;
};

const invalid = (message) => {
    const error = new Error(message);
    error.name = 'IpcValidationError';
    throw error;
};

const asBoundedString = (value, max, field) => {
    if (typeof value !== 'string') invalid(`${field} must be a string`);
    if (value.length > max) invalid(`${field} exceeds ${max} characters`);
    return value;
};

const asPlainObject = (value, field) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be an object`);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalid(`${field} must be an object`);
    return value;
};

/** Validates the coin-control map: `{ 'lot:tx-1': { frozen: bool, label: string } }`. */
const validateLotState = (raw) => {
    const source = asPlainObject(raw, 'lotState');
    const entries = Object.entries(source);
    if (entries.length > MAX_ENTRIES) invalid(`lotState holds more than ${MAX_ENTRIES} entries`);

    return Object.fromEntries(entries.map(([id, state]) => {
        asBoundedString(id, MAX_LOT_ID_LENGTH, 'lot id');
        const value = asPlainObject(state, `lotState["${id}"]`);
        return [id, {
            frozen: Boolean(value.frozen),
            label: asBoundedString(value.label ?? '', MAX_LABEL_LENGTH, `label for ${id}`),
        }];
    }));
};

/** Validates the note map: `{ 'tx-1': 'Gift to family' }`. */
const validateNotes = (raw) => {
    const source = asPlainObject(raw, 'txNotes');
    const entries = Object.entries(source);
    if (entries.length > MAX_ENTRIES) invalid(`txNotes holds more than ${MAX_ENTRIES} entries`);

    return Object.fromEntries(entries.map(([id, note]) => {
        asBoundedString(id, MAX_TRANSACTION_ID_LENGTH, 'transaction id');
        return [id, asBoundedString(note, MAX_NOTE_LENGTH, `note for ${id}`)];
    }));
};

/** Fields a persisted transaction may carry. Anything else is dropped. */
const TX_NUMERIC_FIELDS = ['amount', 'price', 'fee'];

/**
 * Validates one persisted transaction.
 *
 * Amounts stay as strings: they are decimal values that the engine parses into
 * exact integers, and round-tripping them through a JSON number would reintroduce
 * the floating point error the engine exists to avoid.
 */
const validateTransaction = (raw, index, asset) => {
    const tx = asPlainObject(raw, `history[${index}]`);
    if (tx.type !== 'BUY' && tx.type !== 'SELL') invalid(`history[${index}].type must be BUY or SELL`);
    if (tx.asset != null && tx.asset !== asset) invalid(`history[${index}].asset must match ${asset}`);
    const clean = {
        id: asBoundedString(String(tx.id ?? `tx-${index}`), MAX_TRANSACTION_ID_LENGTH, `history[${index}].id`),
        type: tx.type,
        date: asBoundedString(String(tx.date ?? ''), 64, `history[${index}].date`),
        asset,
        isCoinJoin: Boolean(tx.isCoinJoin),
        isLightning: Boolean(tx.isLightning),
    };

    for (const field of TX_NUMERIC_FIELDS) {
        const value = tx[field];
        if (value === undefined || value === null) continue;
        clean[field] = asBoundedString(String(value), 64, `history[${index}].${field}`);
    }

    return clean;
};

/** Validates the saved transaction history, grouped by asset. */
const validateHistories = (raw) => {
    const source = asPlainObject(raw ?? {}, 'histories');
    const clean = {};
    let total = 0;

    for (const [asset, list] of Object.entries(source)) {
        if (!SUPPORTED_ASSETS.includes(asset)) continue;
        if (!Array.isArray(list)) invalid(`histories.${asset} must be an array`);

        total += list.length;
        if (total > MAX_ENTRIES) invalid(`Saved history holds more than ${MAX_ENTRIES} transactions`);

        clean[asset] = list.map((transaction, index) => validateTransaction(transaction, index, asset));
    }

    return clean;
};

/** Validates the per-asset mark prices the user typed in. */
const validateMarkPrices = (raw) => {
    const source = asPlainObject(raw ?? {}, 'markPrices');
    const clean = {};

    for (const [asset, price] of Object.entries(source)) {
        if (!SUPPORTED_ASSETS.includes(asset)) continue;
        clean[asset] = asBoundedString(String(price ?? ''), 64, `markPrices.${asset}`);
    }

    return clean;
};

/** Validates the persisted preferences. Unknown keys are dropped, not trusted. */
const validateSettings = (raw) => {
    const source = asPlainObject(raw ?? {}, 'settings');
    return {
        method: ['FIFO', 'LIFO', 'HIFO'].includes(source.method) ? source.method : 'FIFO',
        asset: SUPPORTED_ASSETS.includes(source.asset) ? source.asset : 'BTC',
        applyWashSale: Boolean(source.applyWashSale ?? true),
        respectFrozen: Boolean(source.respectFrozen ?? true),
        taxYear: Number.isInteger(source.taxYear) ? source.taxYear : null,
        filingStatus: FILING_STATUSES.includes(source.filingStatus) ? source.filingStatus : 'single',
        otherIncome: asBoundedString(source.otherIncome ?? '', 64, 'otherIncome'),
    };
};

const validateVaultPayload = (raw) => {
    const payload = asPlainObject(raw, 'payload');
    return {
        lotState: validateLotState(payload.lotState ?? {}),
        txNotes: validateNotes(payload.txNotes ?? {}),
        settings: validateSettings(payload.settings),
        histories: validateHistories(payload.histories),
        markPrices: validateMarkPrices(payload.markPrices),
    };
};

const validateStoredWorkspace = async (raw) => {
    const payload = validateVaultPayload(raw);
    const { normaliseHistory } = await import('../core/transactions.js');
    for (const [asset, rows] of Object.entries(payload.histories)) normaliseHistory(rows, asset);
    return payload;
};

/**
 * Reduces a suggested filename to a safe basename with a `.csv` extension.
 * The renderer proposes a name; it never chooses a directory.
 */
const safeCsvName = (suggested) => {
    const base = path.basename(asBoundedString(suggested ?? 'bittax_audit_8949.csv', 200, 'filename'));
    const stripped = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
    const named = stripped === '' ? 'bittax_audit' : stripped;
    return named.toLowerCase().endsWith('.csv') ? named : `${named}.csv`;
};

/** Writes the report the user asked for, to the location the user picked. */
const handleExportCsv = async ({ dialog, BrowserWindow }, _event, request) => {
    const { filename, content } = asPlainObject(request, 'export request');
    const text = asBoundedString(content, MAX_EXPORT_BYTES, 'content');
    if (text.trim() === '') invalid('Refusing to export an empty report');

    const window = BrowserWindow.fromWebContents(_event.sender);
    const result = await dialog.showSaveDialog(window, {
        title: 'Save audit report',
        defaultPath: safeCsvName(filename),
        filters: [{ name: 'CSV', extensions: ['csv'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
    });

    if (result.canceled || !result.filePath) return { ok: false, canceled: true };

    await fs.writeFile(result.filePath, text, { encoding: 'utf8', mode: 0o600 });
    return { ok: true, canceled: false, path: result.filePath };
};

const vaultFailure = (error) => {
    if (!(error instanceof VaultError)) throw error;
    return { ok: false, error: error.message, name: error.name, code: error.code };
};

const handleVaultLoad = async (vault) => {
    try {
        return { ok: true, ...await vault.load() };
    } catch (error) {
        return { ...vaultFailure(error), exists: !(error.code === 'VAULT_UNAVAILABLE'), payload: null };
    }
};

const handleVaultSave = async (vault, request) => {
    try {
        return { ok: true, ...await vault.save(request) };
    } catch (error) {
        return vaultFailure(error);
    }
};

const handleVaultClear = async (vault) => {
    try {
        return { ok: true, ...await vault.clear() };
    } catch (error) {
        return vaultFailure(error);
    }
};

const backupFilter = { name: 'BitTax encrypted workspace', extensions: ['bittax-vault', 'enc'] };

const chooseBackupDestination = async (dialog, window) => {
    const result = await dialog.showSaveDialog(window, {
        title: 'Save encrypted BitTax backup',
        defaultPath: 'BitTax-workspace.bittax-vault',
        filters: [backupFilter],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    return result.canceled ? null : result.filePath;
};

const chooseBackupSource = async (dialog, window) => {
    const result = await dialog.showOpenDialog(window, {
        title: 'Choose encrypted BitTax backup',
        filters: [backupFilter],
        properties: ['openFile'],
    });
    return result.canceled ? null : result.filePaths[0];
};

const confirmWorkspaceRestore = async (dialog, window) => {
    const result = await dialog.showMessageBox(window, {
        type: 'warning',
        title: 'Restore BitTax workspace',
        message: 'Replace the local workspace with this backup?',
        detail: 'This replaces the current history, settings, prices, notes, and lot labels.',
        buttons: ['Restore workspace', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
    });
    return result.response === 0;
};

const handleVaultTransfer = async (transfer) => {
    try {
        const result = await transfer();
        return { ok: !result.canceled, ...result };
    } catch (error) {
        return { ...vaultFailure(error), canceled: false };
    }
};

const handleVaultBackup = ({ dialog, BrowserWindow }, vault, event) => handleVaultTransfer(() =>
    vault.backup(() => chooseBackupDestination(dialog, BrowserWindow.fromWebContents(event.sender))),
);

const handleVaultRestore = ({ dialog, BrowserWindow }, vault, event) => handleVaultTransfer(() =>
    vault.restore(
        () => chooseBackupSource(dialog, BrowserWindow.fromWebContents(event.sender)),
        () => confirmWorkspaceRestore(dialog, BrowserWindow.fromWebContents(event.sender)),
    ),
);

/**
 * Reports whether derivation is usable, without throwing.
 * The renderer uses this to decide whether to offer the feature at all.
 */
const handleDeriveStatus = async () => {
    try {
        const { runSelfTest, MAX_ADDRESSES } = await loadDerivation();
        const report = runSelfTest();
        return { available: report.ok, failures: report.failures, maxAddresses: MAX_ADDRESSES };
    } catch (error) {
        return { available: false, failures: [error.message], maxAddresses: 0 };
    }
};

/**
 * Derives addresses from a watch-only extended key.
 *
 * The key is bounded here and fully validated downstream by
 * `parseExtendedPublicKey`, which also refuses private material.
 */
const handleDeriveAddresses = async (_event, request) => {
    const { extendedKey, chain, start, count } = asPlainObject(request, 'derive request');
    const key = asBoundedString(extendedKey, MAX_KEY_LENGTH, 'extendedKey');

    try {
        const { deriveAddresses } = await loadDerivation();
        return {
            ok: true,
            ...deriveAddresses(key, {
                chain: Number.isInteger(chain) ? chain : 0,
                start: Number.isInteger(start) ? start : 0,
                count: Number.isInteger(count) ? count : 20,
            }),
        };
    } catch (error) {
        return { ok: false, name: error.name, error: error.message, failures: error.failures || [] };
    }
};

const assertTrustedSender = (event, entryUrl) => {
    const frame = event?.senderFrame;
    if (!frame || frame !== event.sender?.mainFrame || frame.url !== entryUrl) {
        invalid('This IPC channel is available only to the BitTax workspace.');
    }
};

const registerIpcHandlers = (context) => {
    const { ipcMain, app, entryUrl } = context;
    if (typeof entryUrl !== 'string' || entryUrl.length === 0) throw new TypeError('The BitTax entry URL is required.');
    const vault = createVault(context, validateStoredWorkspace);
    const handle = (channel, callback) => ipcMain.handle(channel, (event, request) => {
        assertTrustedSender(event, entryUrl);
        return callback(event, request);
    });

    handle(CHANNELS.APP_INFO, () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        offline: true,
        platform: process.platform,
    }));

    handle(CHANNELS.VAULT_STATUS, () => vault.status());
    handle(CHANNELS.VAULT_LOAD, () => handleVaultLoad(vault));
    handle(CHANNELS.VAULT_SAVE, (_event, request) => handleVaultSave(vault, request));
    handle(CHANNELS.VAULT_CLEAR, () => handleVaultClear(vault));
    handle(CHANNELS.VAULT_BACKUP, (event) => handleVaultBackup(context, vault, event));
    handle(CHANNELS.VAULT_RESTORE, (event) => handleVaultRestore(context, vault, event));
    handle(CHANNELS.EXPORT_CSV, (event, request) => handleExportCsv(context, event, request));
    handle(CHANNELS.DERIVE_STATUS, () => handleDeriveStatus());
    handle(CHANNELS.DERIVE_ADDRESSES, (event, request) => handleDeriveAddresses(event, request));
    return { hasPending: vault.hasPending, flush: vault.flush };
};

module.exports = { registerIpcHandlers, CHANNELS, safeCsvName, validateVaultPayload };

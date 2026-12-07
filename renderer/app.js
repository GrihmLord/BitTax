import { buildForm8949Csv, buildAuditCsv } from '../src/core/csv.js';
import { estimateTax } from '../src/core/tax.js';
import { FILING_STATUS_LABELS, SUPPORTED_TAX_YEARS, getTaxYear } from '../src/core/taxTables.js';
import { SUPPORTED_ASSETS, getAsset } from '../src/core/assets.js';
import { COST_BASIS_METHODS } from '../src/core/lots.js';
import { parsePrice, parseUSD, valueOf } from '../src/core/money.js';
import { parseExtendedPublicKey, maskExtendedKey } from '../src/core/xpub.js';
import { detectSecretMaterial } from '../src/core/secrets.js';
import { importTransactions, MAX_CSV_IMPORT_BYTES } from '../src/core/importCsv.js';
import { auditHistories, disposalsForYear, gainsForYear, stageHistoryImport } from './workspaceAudit.js';
import { DEMO_HISTORY, DEMO_MARK_PRICES, DEMO_KEY_PLACEHOLDER, isDemoKey } from './__tests__/fixtures/demoProfile.js';
import { byId, setText, setHidden } from './dom.js';
import {
    createStore, createWorkspaceStorage, addNotice, clearNotices, getLotState, setLotState, setTxNote,
    pruneEmptyAnnotations, bridge, NOTICE_LEVEL, vaultMaintenance,
} from './store.js';
import {
    fillSelect, renderDisposals, renderDisposalSummary, renderLots, renderLotSummary,
    renderDashboard, renderNotices, setStatus, showTab, renderVaultStatus, setExportEnabled,
    renderAddresses, setDeriveAvailability, wireTabs, pageOf, renderPager,
} from './views.js';

const workspace = createStore();
let store = workspace;
let workspaceGeneration = 0;
let addressRequest = 0;
let workspaceKeyDraft = '';
const pages = { disposal: 0, lot: 0 };

const demoActive = () => store !== workspace;

const refreshVaultStatus = () => {
    renderVaultStatus(workspace.vault, { demo: demoActive(), api: bridge()?.vault });
    byId('workspaceContent').inert = vaultMaintenance(workspace.vault);
};

const storage = createWorkspaceStorage(workspace, { onChange: refreshVaultStatus });
const persistWorkspace = () => storage.save(store);

/* --- helpers -------------------------------------------------------- */

/** Parses an optional decimal money field, returning null when blank. */
const optionalPrice = (raw) => {
    const text = String(raw || '').trim();
    if (text === '') return null;
    const price = parsePrice(text);
    if (price < 0n) throw new RangeError('Mark price must be zero or greater.');
    return price;
};

const currentAsset = () => store.settings.asset;

const historyFor = (asset) => store.histories[asset] || [];

/**
 * The user's current price for an asset, or null when none is set.
 * Rendering must never throw on a bad stored value, so a malformed price
 * degrades to "unpriced" rather than taking the whole view down.
 */
const markPriceFor = (asset) => {
    const raw = store.markPrices[asset];
    if (raw === undefined || raw === null || raw === '') return null;
    try {
        return optionalPrice(raw);
    } catch {
        return null;
    }
};

/** Zeroed summary so the stat row resets instead of holding stale figures. */
const EMPTY_SUMMARY = Object.freeze({
    disposalCount: 0,
    shortTermGainCents: 0n,
    longTermGainCents: 0n,
    netGainCents: 0n,
});

/* --- audit ---------------------------------------------------------- */

const rejectSecretKey = (raw) => {
    setHidden('secretBanner', true);
    const secret = detectSecretMaterial(raw);
    if (!secret) return false;
    byId('keyInput').value = '';
    setText('secretBannerText', secret.message);
    setHidden('secretBanner', false);
    addNotice(store, NOTICE_LEVEL.ERROR, secret.kind, secret.message);
    setStatus('Input rejected. Review the notice above.', 'error');
    return true;
};

const screenKeyInput = (raw) => {
    if (rejectSecretKey(raw)) return false;
    try {
        store.keyInfo = parseExtendedPublicKey(raw);
        addNotice(store, NOTICE_LEVEL.INFO, 'KEY_ACCEPTED',
            `${maskExtendedKey(raw)} parsed as a ${store.keyInfo.label} key (${store.keyInfo.network}, BIP${store.keyInfo.purpose}).`);
        return true;
    } catch (error) {
        setStatus(`Check the extended public key. ${error.message}`, 'error');
        return false;
    }
};

/** Collects the per-asset holdings the dashboard needs. */
const collectHoldings = () => SUPPORTED_ASSETS
    .map((asset) => {
        const result = store.results[asset];
        if (!result || result.openLots.length === 0) return null;

        const decimals = getAsset(asset).decimals;
        const units = result.openLots.reduce((total, lot) => total + lot.units, 0n);
        const basisCents = result.openLots.reduce((total, lot) => total + lot.basisCents, 0n);
        const price = markPriceFor(asset);

        return { asset, units, basisCents, valueCents: price === null ? null : valueOf(units, decimals, price) };
    })
    .filter(Boolean);

/** Builds the federal estimate across every audited asset. */
const buildTaxEstimate = () => {
    const totals = gainsForYear(store.results, store.settings.taxYear);

    try {
        const estimate = estimateTax({
            ordinaryIncomeCents: store.settings.otherIncome ? parseUSD(store.settings.otherIncome) : 0n,
            shortTermGainCents: totals.shortTermGainCents,
            longTermGainCents: totals.longTermGainCents,
            filingStatus: store.settings.filingStatus,
            year: store.settings.taxYear,
        });
        return { ...estimate, missingBasisCount: totals.missingBasisCount };
    } catch (error) {
        addNotice(store, NOTICE_LEVEL.WARNING, 'TAX_ESTIMATE_UNAVAILABLE', error.message);
        return null;
    }
};

/** Turns engine warnings into user-visible notices. */
const surfaceEngineWarnings = () => {
    for (const asset of SUPPORTED_ASSETS) {
        const result = store.results[asset];
        if (!result) continue;
        for (const warning of result.warnings) {
            addNotice(store, NOTICE_LEVEL.WARNING, warning.code, warning.message);
        }
    }
};

const noteTaxTableProvenance = (estimate) => {
    if (!estimate || estimate.verified) return;
    addNotice(store, NOTICE_LEVEL.WARNING, 'TAX_TABLE_UNVERIFIED',
        `The ${estimate.year} rate table (${estimate.source}) ships unverified. Confirm the brackets before filing.`);
};

const renderResultTables = (disposals, lots, price) => {
    const rows = byId('disposalScope').value === 'year'
        ? disposalsForYear(disposals, store.settings.taxYear)
        : disposals;
    const disposalPage = pageOf(rows, pages.disposal);
    const lotPage = pageOf(lots, pages.lot);
    pages.disposal = disposalPage.index;
    pages.lot = lotPage.index;
    renderDisposals(disposalPage.items, store.txNotes, handleNote);
    renderLots(lotPage.items, price, { onToggleFreeze: handleToggleFreeze, onLabel: handleLabel });
    renderPager('disposal', disposalPage);
    renderPager('lot', lotPage);
};

const render = () => {
    const asset = currentAsset();
    const result = store.results[asset];
    const decimals = getAsset(asset).decimals;
    const price = markPriceFor(asset);

    const disposals = result ? result.disposals : [];
    const openLots = result ? result.openLots : [];

    renderResultTables(disposals, openLots, price);
    setHidden('basisAlert', !disposals.some((disposal) => !disposal.acquiredDate));
    renderDisposalSummary(result ? result.summary : EMPTY_SUMMARY, store.taxEstimate);
    renderLotSummary(openLots, price, decimals);

    const hasHistory = SUPPORTED_ASSETS.some((symbol) => historyFor(symbol).length);
    setHidden('overviewEmpty', hasHistory);
    setHidden('overviewResults', !hasHistory);
    renderDashboard(collectHoldings());
    renderNotices(store.notices);
    setExportEnabled(disposals.length > 0, disposalsForYear(disposals, store.settings.taxYear).length > 0);
};

const renderAudit = () => {
    clearNotices(store, (notice) => !notice.code.startsWith('IMPORT_') && !['KEY_ACCEPTED', 'KEY_NOT_PARSED', 'DERIVATION_UNAVAILABLE'].includes(notice.code));
    surfaceEngineWarnings();
    store.taxEstimate = buildTaxEstimate();
    noteTaxTableProvenance(store.taxEstimate);
    pruneEmptyAnnotations(store);
    render();
};

const runAudit = () => {
    const audited = SUPPORTED_ASSETS.filter((asset) => historyFor(asset).length > 0);
    if (audited.length === 0) {
        setStatus('Import a transaction history CSV to run an audit.', 'error');
        render();
        return false;
    }

    try {
        store.results = auditHistories(store.histories, store.settings, store.lotState);
    } catch (error) {
        store.results = {};
        store.taxEstimate = null;
        addNotice(store, NOTICE_LEVEL.ERROR, 'AUDIT_FAILED', error.message);
        setStatus(`Audit failed: ${error.message}`, 'error');
        render();
        return false;
    }

    renderAudit();
    setStatus(`Audited ${audited.join(' and ')} · ${store.settings.method} · ${describeWashSetting()}.`, 'ok');
    return true;
};

const describeWashSetting = () => (store.settings.applyWashSale ? 'wash sale rule applied' : 'wash sale rule off');

/* --- annotation handlers -------------------------------------------- */

function handleNote(txId, note) {
    if ((store.txNotes[txId] || '') === note) return;
    setTxNote(store, txId, note);
    persistWorkspace();
}

function handleLabel(lotId, label) {
    if (getLotState(store, lotId).label === label) return;
    setLotState(store, lotId, { label });
    persistWorkspace();
}

/**
 * Freezing changes which lots the engine may select, so the audit is re-run
 * with the user's real settings — the old build re-ran in demo mode and
 * silently swapped the user's data for sample data.
 */
function handleToggleFreeze(lotId) {
    setLotState(store, lotId, { frozen: !getLotState(store, lotId).frozen });
    persistWorkspace();
    runAudit();
    showTab('utxo');
    const replacement = [...byId('utxoBody').querySelectorAll('[data-lot]')].find((button) => button.dataset.lot === lotId);
    replacement?.focus({ preventScroll: true });
}

const resetPages = () => { pages.disposal = 0; pages.lot = 0; };

/* --- import / export ------------------------------------------------ */

const showImportErrors = (errors) => {
    clearNotices(store, (notice) => notice.code.startsWith('IMPORT_'));
    for (const error of errors.slice(0, 20)) addNotice(store, NOTICE_LEVEL.WARNING, 'IMPORT_ERROR', error);
    if (errors.length > 20) {
        addNotice(store, NOTICE_LEVEL.WARNING, 'IMPORT_ERROR', `${errors.length - 20} more rows were skipped.`);
    }
};

const confirmHistoryReplacement = (assets, errors) => {
    const replacing = assets.filter((asset) => workspace.histories[asset]?.length);
    if (!replacing.length) return true;
    const skipped = errors.length ? ` The import will skip ${errors.length} invalid rows.` : '';
    return window.confirm(`Replace the saved ${replacing.join(' and ')} history with this CSV?${skipped}`);
};

const commitImport = ({ byAsset, errors, imported }) => {
    if (!imported) {
        showImportErrors(errors);
        setStatus('Nothing imported. See rejected rows in Notices.', 'error');
        render();
        return;
    }

    const assets = Object.keys(byAsset);
    const candidate = stageHistoryImport(workspace, byAsset);
    if (!confirmHistoryReplacement(assets, errors)) {
        showImportErrors(errors);
        setStatus('Import cancelled.');
        render();
        return;
    }

    leaveDemoProfile();
    Object.assign(store, candidate);
    resetPages();
    showImportErrors(errors);
    renderAudit();
    persistWorkspace();
    const skipped = errors.length ? ` Skipped ${errors.length} invalid rows. See Notices.` : '';
    setStatus(`Imported ${imported} transactions for ${assets.join(' and ')}.${skipped}`, errors.length ? 'warning' : 'ok');
};

const handleImport = async (file) => {
    if (!file) return;
    const generation = ++workspaceGeneration;
    const asset = currentAsset();
    try {
        if (file.size > MAX_CSV_IMPORT_BYTES) throw new RangeError('The CSV exceeds the import size limit.');
        const content = await file.text();
        if (generation !== workspaceGeneration) return;
        commitImport(importTransactions(content, { defaultAsset: asset }));
    } catch (error) {
        if (generation !== workspaceGeneration) return;
        addNotice(store, NOTICE_LEVEL.ERROR, 'IMPORT_FAILED', error.message);
        setStatus(`Import failed: ${error.message}`, 'error');
        render();
    }
};

const handleExport = async (kind) => {
    const result = store.results[currentAsset()];
    if (!result || result.disposals.length === 0) return;

    const isFilingExport = kind === '8949';
    const disposals = isFilingExport ? disposalsForYear(result.disposals, store.settings.taxYear) : result.disposals;
    if (!disposals.length) return;
    const content = isFilingExport
        ? buildForm8949Csv(disposals)
        : buildAuditCsv(disposals, { labels: labelMap(), notes: store.txNotes });

    const prefix = demoActive() ? 'bittax_demo' : 'bittax';
    const suffix = isFilingExport ? `${store.settings.taxYear}_8949` : 'working_paper';
    const filename = `${prefix}_${currentAsset().toLowerCase()}_${suffix}.csv`;

    const api = bridge();
    if (!api) {
        setStatus('Export needs the desktop app.', 'error');
        return;
    }

    try {
        const outcome = await api.exportCsv({ filename, content });
        if (outcome.canceled) { setStatus('Export cancelled.'); return; }
        setStatus(outcome.ok ? `Saved to ${outcome.path}` : 'Export failed.', outcome.ok ? 'ok' : 'error');
    } catch (error) {
        // The main process rejects on validation failure or a write error.
        addNotice(store, NOTICE_LEVEL.ERROR, 'EXPORT_FAILED', error.message);
        setStatus(`Export failed: ${error.message}`, 'error');
        renderNotices(store.notices);
    }
};

const labelMap = () => Object.fromEntries(
    Object.entries(store.lotState).map(([id, state]) => [id, state.label || '']),
);

/* --- address derivation --------------------------------------------- */

/** Reads a non-negative integer field, falling back when it is not one. */
const readIndex = (id, fallback) => {
    const raw = byId(id).value.trim();
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : fallback;
};

/**
 * Expands the extended public key into addresses.
 *
 * The main process runs a self-test over its curve arithmetic and encodings
 * before it will derive anything, so a failure here means "BitTax does not
 * trust this build to produce addresses", not "no addresses exist".
 */
const handleDerive = async () => {
    const api = bridge();
    if (!api) {
        setStatus('Address derivation needs the desktop app.', 'error');
        return;
    }

    const extendedKey = byId('keyInput').value.trim();
    if (extendedKey === '' || isDemoKey(extendedKey)) {
        setStatus('Enter a real extended public key to derive addresses.', 'error');
        return;
    }
    if (!screenKeyInput(extendedKey)) { renderNotices(store.notices); return; }

    const request = ++addressRequest;
    const generation = workspaceGeneration;
    store.addresses = [];
    renderAddresses([]);
    setStatus('Deriving…');
    const result = await api.derive.addresses({
        extendedKey,
        chain: Number(byId('deriveChainSelect').value) === 1 ? 1 : 0,
        start: readIndex('deriveStartInput', 0),
        count: readIndex('deriveCountInput', 20),
    }).catch((error) => ({ ok: false, error: error.message }));
    if (generation !== workspaceGeneration || request !== addressRequest) return;

    if (!result.ok) {
        addNotice(store, NOTICE_LEVEL.ERROR, result.name || 'DERIVE_FAILED', result.error);
        setStatus(`Could not derive addresses: ${result.error}`, 'error');
        renderAddresses([]);
        renderNotices(store.notices);
        return;
    }

    store.addresses = result.addresses;
    renderAddresses(result.addresses);
    renderNotices(store.notices);
    setStatus(
        `Derived ${result.addresses.length} ${result.key.script} address${result.addresses.length === 1 ? '' : 'es'} `
        + `on the ${result.chain === 1 ? 'change' : 'receive'} chain.`,
        'ok',
    );
};

/** Asks the main process whether derivation passed its self-test. */
const checkDerivation = async () => {
    const api = bridge();
    if (!api) {
        setDeriveAvailability({ available: false, failures: ['Derivation needs the desktop app.'] });
        return;
    }

    try {
        const status = await api.derive.status();
        setDeriveAvailability(status);
        if (!status.available && status.failures.length > 0) {
            addNotice(store, NOTICE_LEVEL.WARNING, 'DERIVATION_UNAVAILABLE',
                `Address derivation is disabled: ${status.failures.join('; ')}`);
        }
    } catch (error) {
        setDeriveAvailability({ available: false, failures: [error.message] });
    }
};

/* --- demo ----------------------------------------------------------- */

const showWorkspace = (next, key = '') => {
    workspaceGeneration++;
    store = next;
    resetPages();
    populateSelects();
    applySettingsToForm();
    byId('keyInput').value = key;
    renderAddresses(store.addresses);
    setHidden('secretBanner', true);
    setHidden('demoBanner', !demoActive());
    setHidden('demoButton', demoActive());
    setHidden('demoEmptyButton', demoActive());
    refreshVaultStatus();
};

const leaveDemoProfile = () => {
    if (!demoActive()) return;
    showWorkspace(workspace, workspaceKeyDraft);
    workspaceKeyDraft = '';
};

const loadDemoProfile = () => {
    if (demoActive()) return;
    const key = byId('keyInput').value;
    workspaceKeyDraft = detectSecretMaterial(key.trim()) ? '' : key;
    showWorkspace(createStore({ histories: DEMO_HISTORY, markPrices: DEMO_MARK_PRICES }), DEMO_KEY_PLACEHOLDER);
    runAudit();
    showTab('dashboard');
    byId('viewHeading').focus({ preventScroll: true });
};

const exitDemoProfile = () => {
    leaveDemoProfile();
    render();
    setStatus('Returned to your workspace.');
    byId('viewHeading').focus({ preventScroll: true });
};

/* --- wiring --------------------------------------------------------- */

const populateSelects = () => {
    fillSelect('assetSelect', SUPPORTED_ASSETS.map((asset) => ({ value: asset, label: getAsset(asset).name })), store.settings.asset);
    fillSelect('methodSelect', COST_BASIS_METHODS.map((method) => ({ value: method, label: method })), store.settings.method);
    fillSelect('taxYearSelect', SUPPORTED_TAX_YEARS.map((year) => ({ value: year, label: String(year) })), store.settings.taxYear);
    fillSelect('filingStatusSelect',
        Object.entries(FILING_STATUS_LABELS).map(([value, label]) => ({ value, label })),
        store.settings.filingStatus);
};

const applySettingsToForm = () => {
    byId('washSaleToggle').checked = store.settings.applyWashSale;
    byId('respectFrozenToggle').checked = store.settings.respectFrozen;
    byId('otherIncomeInput').value = store.settings.otherIncome || '';
    byId('markPriceInput').value = store.markPrices[currentAsset()] || '';
};

/** A setting changed: record it, save it, and re-run if results already exist. */
const onSettingChanged = (patch, { rerun = true } = {}) => {
    Object.assign(store.settings, patch);
    persistWorkspace();
    if (!Object.keys(store.results).length) { render(); return; }
    if (rerun) { runAudit(); return; }
    clearNotices(store, (notice) => notice.code === 'TAX_ESTIMATE_UNAVAILABLE' || notice.code === 'TAX_TABLE_UNVERIFIED');
    store.taxEstimate = buildTaxEstimate();
    noteTaxTableProvenance(store.taxEstimate);
    render();
};

const wireWorkspaceEvents = () => {
    byId('auditButton').addEventListener('click', runAudit);
    byId('demoButton').addEventListener('click', loadDemoProfile);
    byId('demoEmptyButton').addEventListener('click', loadDemoProfile);
    byId('exitDemoButton').addEventListener('click', exitDemoProfile);
    byId('retrySaveButton').addEventListener('click', persistWorkspace);
    byId('forgetButton').addEventListener('click', handleForget);
    byId('backupButton').addEventListener('click', handleBackup);
    byId('restoreButton').addEventListener('click', handleRestore);

    for (const id of ['importButton', 'importEmptyButton']) byId(id).addEventListener('click', () => byId('importInput').click());
    byId('importInput').addEventListener('change', (event) => {
        handleImport(event.target.files[0]);
        event.target.value = '';
    });

    byId('export8949Button').addEventListener('click', () => handleExport('8949'));
    byId('exportAuditButton').addEventListener('click', () => handleExport('audit'));
};

const wireSettingsEvents = () => {
    byId('assetSelect').addEventListener('change', (event) => {
        byId('markPriceInput').value = store.markPrices[event.target.value] || '';
        resetPages();
        onSettingChanged({ asset: event.target.value }, { rerun: false });
    });

    byId('methodSelect').addEventListener('change', (event) => onSettingChanged({ method: event.target.value }));
    byId('taxYearSelect').addEventListener('change', (event) => {
        pages.disposal = 0;
        onSettingChanged({ taxYear: Number(event.target.value) }, { rerun: false });
    });
    byId('filingStatusSelect').addEventListener('change', (event) => onSettingChanged({ filingStatus: event.target.value }, { rerun: false }));
    byId('washSaleToggle').addEventListener('change', (event) => onSettingChanged({ applyWashSale: event.target.checked }));
    byId('respectFrozenToggle').addEventListener('change', (event) => onSettingChanged({ respectFrozen: event.target.checked }));

    byId('otherIncomeInput').addEventListener('change', onOtherIncomeChanged);
    byId('markPriceInput').addEventListener('change', (event) => onMarkPriceChanged(event.target.value.trim()));
};

const wireTableControls = () => {
    byId('disposalScope').addEventListener('change', () => { pages.disposal = 0; render(); });
    for (const key of Object.keys(pages)) {
        byId(`${key}Prev`).addEventListener('click', () => { pages[key]--; render(); });
        byId(`${key}Next`).addEventListener('click', () => { pages[key]++; render(); });
    }
};

const wireNavigationEvents = () => {
    byId('deriveButton').addEventListener('click', handleDerive);

    // Addresses belong to whichever key produced them; a new key invalidates them.
    byId('keyInput').addEventListener('input', () => {
        addressRequest++;
        store.keyInfo = null;
        store.addresses = [];
        renderAddresses([]);
        if (rejectSecretKey(byId('keyInput').value.trim())) renderNotices(store.notices);
    });

    wireTabs();
    wireTableControls();
};

const onOtherIncomeChanged = (event) => {
    const value = event.target.value.trim();
    try {
        if (value) parseUSD(value);
    } catch (error) {
        event.target.value = store.settings.otherIncome;
        setStatus(`Other income rejected: ${error.message}`, 'error');
        return;
    }
    onSettingChanged({ otherIncome: value }, { rerun: false });
};

const onMarkPriceChanged = (raw) => {
    try {
        optionalPrice(raw);
    } catch (error) {
        byId('markPriceInput').value = store.markPrices[currentAsset()] || '';
        setStatus(`Mark price rejected: ${error.message}`, 'error');
        return;
    }
    store.markPrices[currentAsset()] = raw;
    persistWorkspace();
    render();
};

const handleForget = async () => {
    if (demoActive() || vaultMaintenance(workspace.vault)) return;
    if (!window.confirm('Clear the local workspace? This permanently deletes the saved history, settings, prices, notes and lot labels.')) return;

    workspaceGeneration++;
    const outcome = await storage.clear();
    if (!outcome.ok) {
        setStatus(`Could not clear the workspace: ${outcome.error}`, 'error');
        return;
    }

    showWorkspace(workspace);
    showTab('dashboard');
    render();
    setStatus('Local workspace cleared.', 'ok');
};

const handleBackup = async () => {
    if (demoActive()) return;
    workspaceGeneration++;
    const outcome = await storage.backup();
    if (outcome.canceled) return;
    byId('localDataMenu').open = false;
    setStatus(outcome.ok ? 'Encrypted backup saved.' : `Backup failed. ${outcome.error}`, outcome.ok ? 'ok' : 'error');
};

const handleRestore = async () => {
    if (demoActive()) return;
    workspaceGeneration++;
    const outcome = await storage.restore();
    if (outcome.canceled) return;
    byId('localDataMenu').open = false;
    if (!outcome.ok) { setStatus(`Restore failed. ${outcome.error}`, 'error'); return; }
    workspaceKeyDraft = '';
    showWorkspace(workspace);
    showTab('dashboard');
    if (SUPPORTED_ASSETS.some((asset) => historyFor(asset).length)) {
        if (!runAudit()) return;
    } else {
        render();
    }
    setStatus(outcome.warning || 'Encrypted workspace restored.', outcome.warning ? 'warning' : 'ok');
};

/* --- startup -------------------------------------------------------- */

const showAppInfo = async () => {
    const api = bridge();
    if (!api) {
        setText('versionBadge', 'browser preview');
        return;
    }
    try {
        const info = await api.getAppInfo();
        setText('versionBadge', `v${info.version}`);
    } catch {
        setText('versionBadge', 'version unknown');
    }
};

/**
 * Last-resort handler. Startup wires every control, so a failure part-way
 * through leaves a page that looks fine and responds to nothing. Say so rather
 * than presenting a dead UI.
 */
const reportFatal = (error) => {
    console.error('[bittax] startup failed:', error);
    try {
        setStatus(`BitTax failed to start: ${error.message}. Restart the app; if it persists, report this.`, 'error');
    } catch {
        document.body.textContent = `BitTax failed to start: ${error.message}`;
    }
};

const start = async () => {
    const outcome = await storage.hydrate();

    // A restored tax year must still exist in the shipped tables.
    try {
        getTaxYear(store.settings.taxYear);
    } catch {
        store.settings.taxYear = SUPPORTED_TAX_YEARS[0];
    }

    populateSelects();
    applySettingsToForm();
    wireWorkspaceEvents();
    wireSettingsEvents();
    wireNavigationEvents();
    await showAppInfo();
    await checkDerivation();

    // A restored history is audited straight away, so reopening the app lands on
    // the numbers rather than on an empty form.
    const restoredCount = outcome.transactionCount || 0;
    if (restoredCount > 0) {
        if (!runAudit()) return;
        setStatus(`Restored ${restoredCount} saved transaction${restoredCount === 1 ? '' : 's'}.`, 'ok');
        return;
    }

    render();
    setStatus(outcome.restored ? 'Saved settings restored.' : '');
};

start().catch(reportFatal);

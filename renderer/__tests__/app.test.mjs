import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { DEMO_HISTORY } from './fixtures/demoProfile.js';

const element = () => {
    const classes = new Set();
    const children = [];
    const handlers = new Map();
    const attrs = new Map();
    return {
        value: '',
        files: [],
        dataset: {},
        classList: {
            toggle(name, enabled) {
                if (enabled) classes.add(name);
                else classes.delete(name);
            },
            contains: (name) => classes.has(name),
            add: (name) => classes.add(name),
        },
        style: { setProperty() {} },
        setAttribute(name, value) { attrs.set(name, value); },
        getAttribute: (name) => attrs.get(name),
        querySelectorAll: () => [],
        focus() { this.focused = true; },
        addEventListener: (type, handler) => handlers.set(type, handler),
        appendChild: (child) => children.push(child),
        removeChild: (child) => children.splice(children.indexOf(child), 1),
        get firstChild() { return children[0]; },
        get children() { return children; },
        dispatch(type, event = {}) { return handlers.get(type)?.({ target: this, ...event }); },
    };
};

const makeDocument = async () => {
    const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, element()]));
    for (const [, view, heading, description] of html.matchAll(/id="tab-([^"]+)"[^>]+data-heading="([^"]+)" data-description="([^"]+)"/g)) {
        const tab = elements.get(`tab-${view}`);
        tab.dataset = { view, heading, description };
        tab.closest = () => tab;
    }
    return { createElement: element, getElementById: (id) => elements.get(id), querySelectorAll: () => [] };
};

const selectCsv = (input, text) => {
    input.files = [{ text: async () => text }];
    input.dispatch('change');
    return setImmediate();
};

test('the normal workspace UI restores vault data after demo use and handles retry and clear outcomes', async (t) => {
    t.mock.method(console, 'error', (error) => assert.fail(String(error)));
    globalThis.document = await makeDocument();
    const read = (id) => document.getElementById(id);
    const events = { writes: [], clear: 0, backup: 0, restore: 0 };
    let canClear = false;
    let failSave = true;
    let failClear = true;
    let cancelRestore = true;

    globalThis.window = {
        confirm: (message) => message.startsWith('Replace') || canClear,
        bittax: {
            getAppInfo: async () => ({ version: 'test' }),
            derive: { status: async () => ({ available: true, failures: [] }) },
            vault: {
                status: async () => ({ available: true, hasVault: true }),
                load: async () => ({ ok: true, exists: true, payload: {
                    settings: { otherIncome: '1000.01' },
                    markPrices: { BTC: '90000' },
                    histories: { BTC: [DEMO_HISTORY.BTC[0]] },
                } }),
                save: async (payload) => {
                    events.writes.push(payload);
                    return failSave ? { ok: false, error: 'Storage denied' } : { ok: true };
                },
                clear: async () => {
                    events.clear++;
                    return failClear ? { ok: false, error: 'File busy' } : { ok: true, existed: true };
                },
                backup: async () => { events.backup++; return { ok: true }; },
                restore: async () => {
                    events.restore++;
                    assert.equal(read('workspaceContent').inert, true);
                    if (cancelRestore) return { ok: false, canceled: true };
                    return { ok: true, payload: {
                        settings: { taxYear: 2026 }, histories: { ETH: DEMO_HISTORY.ETH }, markPrices: { ETH: '2000' },
                    } };
                },
            },
        },
    };
    t.after(() => {
        delete globalThis.document;
        delete globalThis.window;
    });

    await import('../app.js');
    await setImmediate();
    assert.match(read('statusLine').textContent, /Restored 1 saved transaction/);
    assert.equal(read('overviewEmpty').classList.contains('is-hidden'), true);
    let usedArrow = false;
    read('tabs').dispatch('keydown', { key: 'ArrowDown', target: read('tab-dashboard'), preventDefault: () => { usedArrow = true; } });
    assert.equal(usedArrow, true);
    assert.equal(read('tab-audit').getAttribute('aria-selected'), 'true');
    assert.equal(read('tab-audit').focused, true);
    assert.equal(read('tab-dashboard').tabIndex, -1);
    assert.equal(read('viewHeading').textContent, 'Disposals');
    read('demoButton').dispatch('click');
    assert.equal(read('demoBanner').classList.contains('is-hidden'), false);
    assert.equal(read('forgetButton').disabled, true);
    assert.equal(read('backupButton').disabled, true);
    assert.equal(read('restoreButton').disabled, true);

    await selectCsv(read('importInput'), 'garbage');
    assert.equal(read('demoBanner').classList.contains('is-hidden'), false);
    assert.equal(events.writes.length, 0);
    read('exitDemoButton').dispatch('click');
    assert.equal(read('markPriceInput').value, '90000');

    read('markPriceInput').value = '-5';
    read('markPriceInput').dispatch('change');
    assert.equal(read('markPriceInput').value, '90000');
    assert.match(read('statusLine').textContent, /zero or greater/);
    assert.equal(events.writes.length, 0);

    read('demoButton').dispatch('click');
    await selectCsv(read('importInput'), 'Date,Type,Asset,Amount,Price,ID\n2025-03-01,buy,BTC,1,96000,real-01\n');
    assert.equal(read('demoBanner').classList.contains('is-hidden'), true);
    assert.equal(read('otherIncomeInput').value, '1000.01');
    assert.equal(read('markPriceInput').value, '90000');
    assert.equal(events.writes[0].histories.BTC[0].id, 'real-01');
    assert.equal(read('storageIssue').textContent, 'Storage denied');

    failSave = false;
    await read('retrySaveButton').dispatch('click');
    assert.equal(events.writes.length, 2);
    assert.equal(read('storageBanner').classList.contains('is-hidden'), true);
    assert.equal(read('backupButton').disabled, false);
    await read('backupButton').dispatch('click');
    assert.equal(events.backup, 1);
    assert.equal(read('statusLine').textContent, 'Encrypted backup saved.');
    await read('restoreButton').dispatch('click');
    assert.equal(events.restore, 1);
    assert.equal(read('markPriceInput').value, '90000');
    assert.equal(read('workspaceContent').inert, false);

    await read('forgetButton').dispatch('click');
    assert.equal(events.clear, 0);
    canClear = true;
    await read('forgetButton').dispatch('click');
    assert.equal(read('markPriceInput').value, '90000');
    assert.match(read('statusLine').textContent, /File busy/);

    failClear = false;
    await read('forgetButton').dispatch('click');
    assert.equal(events.clear, 2);
    assert.equal(read('markPriceInput').value, '');
    assert.equal(read('otherIncomeInput').value, '');
    assert.equal(read('workspaceContent').inert, false);
    assert.equal(read('overviewEmpty').classList.contains('is-hidden'), false);

    cancelRestore = false;
    await read('restoreButton').dispatch('click');
    assert.equal(events.restore, 2);
    assert.equal(read('taxYearSelect').value, '2026');
    assert.equal(read('statusLine').textContent, 'Encrypted workspace restored.');
    assert.equal(read('overviewEmpty').classList.contains('is-hidden'), true);
    assert.equal(events.writes.length, 2);

    await selectCsv(read('importInput'), 'Date,Type,Asset,Amount,Price,ID\n2026-03-01,sell,BTC,1,80000,missing-basis\n');
    assert.equal(read('basisAlert').classList.contains('is-hidden'), false);
    assert.match(read('stTaxLabel').textContent, /2026 · incomplete basis/);
    const [row] = read('disposalsBody').children;
    assert.equal(row.children[2].textContent, '—');
    assert.equal(row.children[5].textContent, '—');
});

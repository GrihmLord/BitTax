import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { link, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHANNELS, registerIpcHandlers, validateVaultPayload } from '../ipc.js';
import { MAX_VAULT_BYTES, VaultError, createVault, encryptionStatus, vaultPath } from '../vault.js';

const entryUrl = 'app://bittax/renderer/index.html';
const originalWorkspace = {
    histories: { BTC: [{ id: 'trade-1', asset: 'BTC', type: 'BUY', date: '2025-01-08', amount: '0.00001009', price: '93210.01234567', fee: '1.01' }] },
    txNotes: { 'trade-1': 'Legacy note' },
    lotState: { 'lot:trade-1': { frozen: true, label: 'Legacy label' } },
    markPrices: { BTC: '93456.78' },
    settings: { method: 'HIFO', asset: 'BTC', taxYear: 2025, filingStatus: 'head_of_household', applyWashSale: false, respectFrozen: true },
};

const fixture = async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'bittax-vault-test-'));
    t.after(async () => {
        for (const entry of await readdir(directory)) await unlink(path.join(directory, entry));
        await rmdir(directory);
    });
    const key = randomBytes(32);
    const safeStorage = {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString(text) {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, nonce);
            const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
            return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
        },
        decryptString(ciphertext) {
            const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
            decipher.setAuthTag(ciphertext.subarray(12, 28));
            return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString('utf8');
        },
    };
    const app = { getPath: () => directory, getVersion: () => '1.1.0' };
    return { directory, app, safeStorage };
};

const register = (context) => {
    const handlers = new Map();
    const frame = { url: entryUrl };
    const event = { senderFrame: frame, sender: { mainFrame: frame } };
    const lifecycle = registerIpcHandlers({
        ...context,
        entryUrl,
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    });
    return { handlers, event, lifecycle };
};

test('an existing version 1 vault round-trips exact workspace values', async (t) => {
    const context = await fixture(t);
    const vault = createVault(context, validateVaultPayload);
    const target = vaultPath(context.app);
    const savedAt = '2025-09-01T18:00:00.000Z';
    assert.deepEqual(await vault.load(), { exists: false, payload: null });
    await writeFile(target, context.safeStorage.encryptString(JSON.stringify({ version: 1, savedAt, payload: originalWorkspace })));
    const restored = await vault.load();
    assert.equal(restored.exists, true);
    assert.equal(restored.payload.settings.otherIncome, '');
    assert.equal(restored.payload.histories.BTC[0].price, '93210.01234567');
    assert.deepEqual(restored.payload.lotState, originalWorkspace.lotState);

    restored.payload.settings.otherIncome = '83124.09';
    const saved = await vault.save(restored.payload);
    const ciphertext = await readFile(target);
    assert.equal(ciphertext.includes(Buffer.from('83124.09')), false);
    const envelope = JSON.parse(context.safeStorage.decryptString(ciphertext));
    assert.equal(envelope.savedAt, saved.savedAt);
    assert.deepEqual((await vault.load()).payload, restored.payload);
    assert.deepEqual(await readdir(context.directory), ['vault.enc']);
});

test('parallel requests run in order and explicit clearing removes vault temporary files', async (t) => {
    const context = await fixture(t);
    const vault = createVault(context, validateVaultPayload);
    const first = vault.save({ txNotes: { first: 'first' } });
    const second = vault.save({ txNotes: { second: 'second' } });
    const latestBeforeClear = vault.load();
    const clear = vault.clear();
    const latestAfterClear = vault.load();
    assert.equal(vault.hasPending(), true);
    await Promise.all([first, second, vault.flush()]);
    assert.deepEqual((await latestBeforeClear).payload.txNotes, { second: 'second' });
    assert.deepEqual(await clear, { existed: true });
    assert.deepEqual(await latestAfterClear, { exists: false, payload: null });
    assert.equal(vault.hasPending(), false);

    const encryptedTemporary = context.safeStorage.encryptString('interrupted save');
    await writeFile(path.join(context.directory, 'vault.enc.tmp'), encryptedTemporary);
    await writeFile(path.join(context.directory, 'vault.enc.40a2043d-8f21-4eeb-a57a-2e35d499351a.tmp'), encryptedTemporary);
    await writeFile(path.join(context.directory, 'unrelated.tmp'), 'keep');
    assert.deepEqual(await vault.clear(), { existed: true });
    assert.deepEqual(await readdir(context.directory), ['unrelated.tmp']);
});

test('damaged snapshots are preserved until explicitly cleared', async (t) => {
    const context = await fixture(t);
    const vault = createVault(context, validateVaultPayload);
    const target = vaultPath(context.app);
    const damagedSnapshots = [
        [Buffer.from('corrupt'), 'VAULT_UNREADABLE'],
        [context.safeStorage.encryptString(JSON.stringify({ version: 2, payload: {} })), 'VAULT_VERSION_UNSUPPORTED'],
        [context.safeStorage.encryptString(JSON.stringify({ version: 1, payload: { histories: { BTC: 'invalid' } } })), 'VAULT_UNREADABLE'],
    ];
    for (const [content, code] of damagedSnapshots) {
        await writeFile(target, content);
        await assert.rejects(vault.load(), { code });
        await assert.rejects(vault.save({}), { code });
        assert.deepEqual(await readFile(target), content);
    }
    assert.deepEqual(await vault.clear(), { existed: true });
    await vault.save(originalWorkspace);
    assert.equal((await vault.load()).payload.txNotes['trade-1'], 'Legacy note');
});

test('size rejection and encryption failure preserve existing ciphertext', async (t) => {
    const context = await fixture(t);
    const vault = createVault(context, validateVaultPayload);
    await vault.save(originalWorkspace);
    const target = vaultPath(context.app);
    const original = await readFile(target);
    const notes = Object.fromEntries(Array.from({ length: MAX_VAULT_BYTES / 2048 }, (_, index) =>
        ['trade-' + index, 'a'.repeat(2048)],
    ));
    await assert.rejects(vault.save({ txNotes: notes }), { code: 'VAULT_TOO_LARGE' });
    const encrypt = context.safeStorage.encryptString;
    context.safeStorage.encryptString = () => { throw new Error('injected encryption failure'); };
    await assert.rejects(vault.save(originalWorkspace), { code: 'VAULT_WRITE_FAILED' });
    assert.deepEqual(await readFile(target), original);
    assert.deepEqual(await readdir(context.directory), ['vault.enc']);

    context.safeStorage.encryptString = encrypt;
    await vault.save(originalWorkspace);
    await writeFile(target, Buffer.alloc(MAX_VAULT_BYTES + 16 * 1024 + 1));
    context.safeStorage.decryptString = () => assert.fail('oversized ciphertext was passed to the keystore');
    await assert.rejects(vault.load(), { code: 'VAULT_TOO_LARGE' });
});

test('storage requires an encryption backend and rejects weak Linux backends', async (t) => {
    const context = await fixture(t);
    const vault = createVault(context, validateVaultPayload);
    for (const backend of ['basic_text', 'unknown', undefined]) {
        context.safeStorage.getSelectedStorageBackend = () => backend;
        assert.equal(encryptionStatus(context.safeStorage, 'linux').available, false);
    }
    context.safeStorage.getSelectedStorageBackend = () => 'kwallet6';
    assert.equal(encryptionStatus(context.safeStorage, 'linux').available, true);
    context.safeStorage.isEncryptionAvailable = () => false;
    assert.equal((await vault.status()).available, false);
    await assert.rejects(vault.save(originalWorkspace), { code: 'VAULT_UNAVAILABLE' });
    await assert.rejects(vault.load(), { code: 'VAULT_UNAVAILABLE' });
    assert.deepEqual(await readdir(context.directory), []);
});

test('every privileged channel requires the trusted top-level workspace', async (t) => {
    const { handlers, event } = register(await fixture(t));
    assert.equal(handlers.size, Object.keys(CHANNELS).length);
    const childFrame = { senderFrame: { url: entryUrl }, sender: event.sender };
    const wrongFrame = { url: 'app://bittax/renderer/another.html' };
    const differentPage = { senderFrame: wrongFrame, sender: { mainFrame: wrongFrame } };
    for (const handler of handlers.values()) {
        for (const denied of [undefined, childFrame, differentPage]) {
            assert.throws(() => handler(denied), { name: 'IpcValidationError' });
        }
    }
    assert.equal(handlers.get(CHANNELS.APP_INFO)(event).offline, true);
});

test('the trusted workspace can save and clear through IPC', async (t) => {
    const context = await fixture(t);
    const { handlers, event, lifecycle } = register(context);
    const invoke = (channel, value) => handlers.get(channel)(event, value);
    const save = invoke(CHANNELS.VAULT_SAVE, originalWorkspace);
    assert.equal(lifecycle.hasPending(), true);
    await lifecycle.flush();
    assert.equal((await save).ok, true);
    assert.equal((await invoke(CHANNELS.VAULT_LOAD)).payload.histories.BTC[0].amount, '0.00001009');
    await writeFile(vaultPath(context.app), 'damaged test file');
    const result = await invoke(CHANNELS.VAULT_LOAD);
    assert.equal(result.exists, true);
    assert.equal(result.code, 'VAULT_UNREADABLE');
    assert.deepEqual(await invoke(CHANNELS.VAULT_SAVE, originalWorkspace), {
        ok: false, code: result.code, name: result.name, error: result.error,
    });
    assert.deepEqual(await invoke(CHANNELS.VAULT_CLEAR), { ok: true, existed: true });
    assert.deepEqual(await invoke(CHANNELS.VAULT_LOAD), { ok: true, exists: false, payload: null });
});

test('validation keeps annotation ids and exact income while respecting the owning asset', () => {
    const id = 'x'.repeat(256);
    const lotState = { [`lot:${id}`]: { label: 'long id', frozen: true } };
    const txNotes = Object.fromEntries([['__proto__', 'note'], ['constructor', 'other'], [id, 'long id']]);
    const ether = { id, type: 'BUY', date: '2025-01-10', amount: '0.000000000000000001', price: '2401.01' };
    const cleaned = validateVaultPayload({ txNotes, lotState, histories: { ETH: [ether] }, settings: { otherIncome: '90123.08' } });
    assert.deepEqual(cleaned.txNotes, txNotes);
    assert.deepEqual(cleaned.lotState, lotState);
    assert.deepEqual(cleaned.histories.ETH[0].asset, 'ETH');
    assert.equal(cleaned.settings.otherIncome, '90123.08');
    assert.throws(() => validateVaultPayload({ histories: { ETH: [{ ...ether, asset: 'BTC' }] } }), /asset must match ETH/);
    assert.throws(() => validateVaultPayload({ settings: { otherIncome: '9'.repeat(65) } }), /otherIncome exceeds 64 characters/);
});
const withVaultDialogs = (context, dialog) => register({
    ...context,
    dialog,
    BrowserWindow: { fromWebContents: (sender) => sender },
});

const invokeRegistered = ({ handlers, event }, channel, request) => handlers.get(channel)(event, request);

const workspaceWithHistory = (history) => ({ ...originalWorkspace, histories: { BTC: history } });

const rejectedHistories = [
    [{ ...originalWorkspace.histories.BTC[0], date: '2025-02-30' }],
    [{ ...originalWorkspace.histories.BTC[0], amount: undefined }],
    [originalWorkspace.histories.BTC[0], { ...originalWorkspace.histories.BTC[0] }],
];

test('semantic history validation guards vault loads and saves', async (t) => {
    const context = await fixture(t);
    const ipc = register(context);
    const target = vaultPath(context.app);
    const saved = await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, originalWorkspace);
    assert.equal(saved.ok, true);
    const original = await readFile(target);

    for (const history of rejectedHistories) {
        const invalid = workspaceWithHistory(history);
        const deniedSave = await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, invalid);
        assert.equal(deniedSave.code, 'VAULT_INVALID');
        assert.deepEqual(await readFile(target), original);

        const damaged = context.safeStorage.encryptString(JSON.stringify({ version: 1, payload: invalid }));
        await writeFile(target, damaged);
        const deniedLoad = await invokeRegistered(ipc, CHANNELS.VAULT_LOAD);
        assert.equal(deniedLoad.code, 'VAULT_UNREADABLE');
        assert.equal(deniedLoad.exists, true);
        assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, originalWorkspace)).code, 'VAULT_UNREADABLE');
        assert.deepEqual(await readFile(target), damaged);
        await writeFile(target, original);
    }
});

test('backup and restore share the vault queue with saves and clear', async (t) => {
    const context = await fixture(t);
    const backup = path.join(context.directory, 'workspace.bittax-vault');
    const sequence = [];
    const ipc = withVaultDialogs(context, {
        async showSaveDialog() { sequence.push('backup'); return { canceled: false, filePath: backup }; },
        async showOpenDialog() { sequence.push('choose'); return { canceled: false, filePaths: [backup] }; },
        async showMessageBox() { sequence.push('confirm'); return { response: 0 }; },
    });
    const first = invokeRegistered(ipc, CHANNELS.VAULT_SAVE, originalWorkspace);
    const exported = invokeRegistered(ipc, CHANNELS.VAULT_BACKUP);
    const cleared = invokeRegistered(ipc, CHANNELS.VAULT_CLEAR);
    const restored = invokeRegistered(ipc, CHANNELS.VAULT_RESTORE);
    const loaded = invokeRegistered(ipc, CHANNELS.VAULT_LOAD);
    assert.equal(ipc.lifecycle.hasPending(), true);
    await ipc.lifecycle.flush();
    assert.equal((await first).ok, true);
    assert.deepEqual(await exported, { ok: true, canceled: false });
    assert.deepEqual(await cleared, { ok: true, existed: true });
    const restoreResult = await restored;
    assert.deepEqual(restoreResult, { ok: true, canceled: false, payload: validateVaultPayload(originalWorkspace) });
    assert.deepEqual((await loaded).payload, restoreResult.payload);
    assert.deepEqual(sequence, ['backup', 'choose', 'confirm']);
    const encryptedBackup = await readFile(backup);
    assert.deepEqual(await readFile(vaultPath(context.app)), encryptedBackup);
    assert.equal(encryptedBackup.includes(Buffer.from('Legacy note')), false);
    assert.equal(ipc.lifecycle.hasPending(), false);
});

test('restore preserves the active vault until a validated file has been confirmed', async (t) => {
    const context = await fixture(t);
    const live = vaultPath(context.app);
    const backup = path.join(context.directory, 'workspace.bittax-vault');
    const damaged = Buffer.from('unreadable live workspace test bytes');
    let approved = false;
    const confirm = t.mock.fn(async () => {
        assert.deepEqual(await readFile(live), damaged);
        return { response: approved ? 0 : 1 };
    });
    const ipc = withVaultDialogs(context, {
        showOpenDialog: async () => ({ canceled: false, filePaths: [backup] }),
        showMessageBox: confirm,
    });
    await writeFile(live, damaged);
    await writeFile(backup, Buffer.from('invalid encrypted backup bytes'));
    const corrupt = await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE);
    assert.equal(corrupt.code, 'VAULT_BACKUP_INVALID');
    assert.equal(confirm.mock.callCount(), 0);
    assert.deepEqual(await readFile(live), damaged);

    const malformed = workspaceWithHistory(rejectedHistories[0]);
    await writeFile(backup, context.safeStorage.encryptString(JSON.stringify({ version: 1, payload: malformed })));
    const semanticallyInvalid = await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE);
    assert.equal(semanticallyInvalid.code, 'VAULT_BACKUP_INVALID');
    assert.equal(confirm.mock.callCount(), 0);

    const valid = context.safeStorage.encryptString(JSON.stringify({ version: 1, payload: originalWorkspace }));
    await writeFile(backup, valid);
    assert.deepEqual(await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE), { ok: false, canceled: true });
    assert.deepEqual(await readFile(live), damaged);
    approved = true;
    assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE)).ok, true);
    assert.equal(confirm.mock.callCount(), 2);
    assert.deepEqual(await readFile(live), valid);
});

test('backup requires a saved encrypted vault and can cancel cleanly', async (t) => {
    const context = await fixture(t);
    const chooseBackup = t.mock.fn(async () => ({ canceled: true }));
    const chooseRestore = t.mock.fn(async () => ({ canceled: true, filePaths: [] }));
    const ipc = withVaultDialogs(context, {
        showSaveDialog: chooseBackup,
        showOpenDialog: chooseRestore,
    });
    assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_BACKUP)).code, 'VAULT_BACKUP_EMPTY');
    assert.equal(chooseBackup.mock.callCount(), 0);
    await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, originalWorkspace);
    const encrypted = await readFile(vaultPath(context.app));
    assert.deepEqual(await invokeRegistered(ipc, CHANNELS.VAULT_BACKUP), { ok: false, canceled: true });
    assert.deepEqual(await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE), { ok: false, canceled: true });

    context.safeStorage.isEncryptionAvailable = () => false;
    assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_BACKUP)).code, 'VAULT_UNAVAILABLE');
    assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE)).code, 'VAULT_UNAVAILABLE');
    assert.equal(chooseBackup.mock.callCount(), 1);
    assert.equal(chooseRestore.mock.callCount(), 1);
    assert.deepEqual(await readFile(vaultPath(context.app)), encrypted);
});

test('native file selections cannot alias the active vault or its temporary files', async (t) => {
    const context = await fixture(t);
    const live = vaultPath(context.app);
    const temporary = path.join(context.directory, 'vault.enc.40a2043d-8f21-4eeb-a57a-2e35d499351a.tmp');
    const alias = path.join(context.directory, 'linked-workspace.bittax-vault');
    let selection = live;
    const ipc = withVaultDialogs(context, {
        showSaveDialog: async () => ({ canceled: false, filePath: selection }),
        showOpenDialog: async () => ({ canceled: false, filePaths: [selection] }),
    });
    await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, originalWorkspace);
    const original = await readFile(live);
    await link(live, alias);
    for (const selected of [live, temporary, alias, 'relative.bittax-vault']) {
        selection = selected;
        assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_BACKUP)).code, 'VAULT_BACKUP_PATH');
        assert.equal((await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE)).code, 'VAULT_BACKUP_PATH');
    }
    assert.deepEqual(await readFile(live), original);
    assert.deepEqual(await readFile(alias), original);
});

test('a committed restore returns the new workspace when durability cannot be confirmed', async (t) => {
    const context = await fixture(t);
    const live = vaultPath(context.app);
    const backup = path.join(context.directory, 'workspace.bittax-vault');
    const fs = (await import('node:fs/promises')).default;
    const ipc = withVaultDialogs(context, {
        showOpenDialog: async () => ({ canceled: false, filePaths: [backup] }),
        showMessageBox: async () => ({ response: 0 }),
    });
    await invokeRegistered(ipc, CHANNELS.VAULT_SAVE, { txNotes: { before: 'Original' } });
    const archive = context.safeStorage.encryptString(JSON.stringify({ version: 1, payload: originalWorkspace }));
    await writeFile(backup, archive);
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (source, target) => {
        await rename(source, target);
        if (target === live) throw new VaultError('VaultWriteError', 'VAULT_SYNC_FAILED', 'Disk sync could not be confirmed.');
    });
    const result = await invokeRegistered(ipc, CHANNELS.VAULT_RESTORE);
    assert.equal(result.ok, true);
    assert.equal(result.warning, 'Disk sync could not be confirmed.');
    assert.deepEqual(result.payload, (await invokeRegistered(ipc, CHANNELS.VAULT_LOAD)).payload);
});

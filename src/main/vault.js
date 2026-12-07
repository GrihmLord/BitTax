const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const VAULT_FILENAME = 'vault.enc';
const VAULT_VERSION = 1;
const MAX_VAULT_BYTES = 4 * 1024 * 1024;
const MAX_CIPHERTEXT_BYTES = MAX_VAULT_BYTES + 16 * 1024;
const SECURE_LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);
const TEMPORARY_VAULT = /^vault\.enc(?:\.[0-9a-f-]{36})?\.tmp$/;

class VaultError extends Error {
    constructor(name, code, message, options) {
        super(message, options);
        this.name = name;
        this.code = code;
    }
}

class VaultUnavailableError extends VaultError {
    constructor(message) {
        super('VaultUnavailableError', 'VAULT_UNAVAILABLE', message);
    }
}

const vaultPath = (app) => path.join(app.getPath('userData'), VAULT_FILENAME);

const encryptionStatus = (safeStorage, platform = process.platform) => {
    const available = safeStorage.isEncryptionAvailable()
        && (platform !== 'linux' || SECURE_LINUX_BACKENDS.has(safeStorage.getSelectedStorageBackend?.()));
    return {
        available,
        reason: available ? null : 'Unlock an OS keystore to save workspace data on this device.',
    };
};

const assertEncryption = (safeStorage) => {
    const status = encryptionStatus(safeStorage);
    if (!status.available) throw new VaultUnavailableError(status.reason);
};

const unreadable = (cause) => new VaultError(
    'VaultReadError',
    'VAULT_UNREADABLE',
    'The saved workspace could not be read. It was kept intact.',
    { cause },
);

const tooLarge = () => new VaultError(
    'VaultSizeError',
    'VAULT_TOO_LARGE',
    'The workspace exceeds the encrypted storage size limit.',
);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const unwrap = (text) => {
    if (Buffer.byteLength(text, 'utf8') > MAX_VAULT_BYTES) throw tooLarge();
    const envelope = JSON.parse(text);
    if (!isRecord(envelope) || !Number.isInteger(envelope.version)) throw unreadable();
    if (envelope.version !== VAULT_VERSION) {
        throw new VaultError(
            'VaultVersionError',
            'VAULT_VERSION_UNSUPPORTED',
            'The saved workspace uses a different BitTax storage version. It was kept intact.',
        );
    }
    if (!isRecord(envelope.payload)) throw unreadable();
    return envelope.payload;
};

const readFileBytes = async (handle, size) => {
    const ciphertext = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < ciphertext.length) {
        const { bytesRead } = await handle.read(ciphertext, offset, ciphertext.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
    }
    if (offset !== size) throw unreadable();
    return ciphertext.subarray(0, size);
};

const readCiphertext = async (target) => {
    let handle;
    try {
        const entry = await fs.lstat(target);
        if (!entry.isFile()) throw unreadable();
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        handle = await fs.open(target, flags);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }

    try {
        const stats = await handle.stat();
        if (!stats.isFile() || stats.size === 0) throw unreadable();
        if (stats.size > MAX_CIPHERTEXT_BYTES) throw tooLarge();
        return await readFileBytes(handle, stats.size);
    } finally {
        await handle.close();
    }
};

const readProtectedSnapshot = async ({ safeStorage }, target) => {
    assertEncryption(safeStorage);
    try {
        const ciphertext = await readCiphertext(target);
        if (!ciphertext) return { exists: false, payload: null, ciphertext: null };
        return { exists: true, payload: unwrap(safeStorage.decryptString(ciphertext)), ciphertext };
    } catch (error) {
        throw error instanceof VaultError ? error : unreadable(error);
    }
};

const readVault = async (context) => {
    const { exists, payload } = await readProtectedSnapshot(context, vaultPath(context.app));
    return { exists, payload };
};

const validateSnapshot = async (context, target, validatePayload) => {
    const existing = await readProtectedSnapshot(context, target);
    if (!existing.exists) return existing;
    try {
        return { ...existing, payload: await validatePayload(existing.payload) };
    } catch (error) {
        throw unreadable(error);
    }
};

const validateSavedVault = async (context, validatePayload) => {
    const { exists, payload } = await validateSnapshot(context, vaultPath(context.app), validatePayload);
    return { exists, payload };
};

const createCiphertext = (safeStorage, payload, savedAt) => {
    const serialised = JSON.stringify({ version: VAULT_VERSION, savedAt, payload });
    if (Buffer.byteLength(serialised, 'utf8') > MAX_VAULT_BYTES) throw tooLarge();
    const ciphertext = safeStorage.encryptString(serialised);
    if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) {
        throw new VaultError('VaultWriteError', 'VAULT_WRITE_FAILED', 'The OS keystore could not encrypt the workspace.');
    }
    if (ciphertext.length > MAX_CIPHERTEXT_BYTES) throw tooLarge();
    return ciphertext;
};

const syncDirectory = async (directory) => {
    if (process.platform === 'win32') return;
    try {
        const handle = await fs.open(directory, 'r');
        try {
            await handle.sync();
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (['EBADF', 'EINVAL', 'EISDIR', 'ENOTSUP'].includes(error.code)) return;
        throw new VaultError(
            'VaultWriteError',
            'VAULT_SYNC_FAILED',
            'The workspace was written, but the disk could not confirm the change.',
            { cause: error },
        );
    }
};

const replaceVault = async (target, ciphertext) => {
    const directory = path.dirname(target);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(ciphertext);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, target);
    } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
    }
    await syncDirectory(directory);
};

const validateNewSnapshot = async (payload, validatePayload) => {
    try {
        return await validatePayload(payload);
    } catch (error) {
        throw new VaultError('VaultWriteError', 'VAULT_INVALID', 'The workspace contains invalid data and could not be saved.', { cause: error });
    }
};

const writeVault = async (context, payload, validatePayload = (value) => value) => {
    await validateSavedVault(context, validatePayload);
    const checked = await validateNewSnapshot(payload, validatePayload);
    const savedAt = new Date().toISOString();
    try {
        const ciphertext = createCiphertext(context.safeStorage, checked, savedAt);
        await replaceVault(vaultPath(context.app), ciphertext);
        return { savedAt };
    } catch (error) {
        if (error instanceof VaultError) throw error;
        throw new VaultError('VaultWriteError', 'VAULT_WRITE_FAILED', 'The workspace could not be saved.', { cause: error });
    }
};

const optionalFileInfo = async (filename, read) => {
    try {
        return await read(filename);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
};

const comparablePath = (filename) => ['win32', 'darwin'].includes(process.platform) ? filename.toLowerCase() : filename;

const isReservedPath = (candidate, profile) => {
    const compared = comparablePath(candidate);
    const base = path.basename(compared);
    return path.dirname(compared) === comparablePath(profile) && (base === VAULT_FILENAME || TEMPORARY_VAULT.test(base));
};

const sameFile = async (left, right) => {
    const stat = (filename) => fs.stat(filename, { bigint: true });
    const [source, destination] = await Promise.all([optionalFileInfo(left, stat), optionalFileInfo(right, stat)]);
    return source && destination && source.ino !== 0n && source.ino === destination.ino && source.dev === destination.dev;
};

const unsafeBackupPath = () => new VaultError(
    'VaultPathError', 'VAULT_BACKUP_PATH', 'Choose a local backup file outside the active vault and its temporary files.',
);

const selectBackupPath = async (app, filename) => {
    if (typeof filename !== 'string' || !path.isAbsolute(filename) || /^[\\/]{2}/.test(filename)) throw unsafeBackupPath();
    const target = path.resolve(filename);
    const profile = path.resolve(app.getPath('userData'));
    const [realProfile, realTarget, realParent] = await Promise.all([
        optionalFileInfo(profile, fs.realpath),
        optionalFileInfo(target, fs.realpath),
        optionalFileInfo(path.dirname(target), fs.realpath),
    ]);
    const candidates = [target, realTarget, realParent && path.join(realParent, path.basename(target))].filter(Boolean);
    const roots = [profile, realProfile].filter(Boolean);
    const forbidden = (candidate) => /^[\\/]{2}/.test(candidate) || roots.some((folder) => isReservedPath(candidate, folder));
    if (candidates.some(forbidden)) throw unsafeBackupPath();
    if (await sameFile(target, vaultPath(app))) throw unsafeBackupPath();
    return target;
};

const transferFailure = (name, code, message, cause) =>
    cause instanceof VaultError ? cause : new VaultError(name, code, message, { cause });

const backupVault = async (context, validatePayload, chooseDestination) => {
    try {
        const snapshot = await validateSnapshot(context, vaultPath(context.app), validatePayload);
        if (!snapshot.exists) throw new VaultError('VaultBackupError', 'VAULT_BACKUP_EMPTY', 'Save a workspace before creating a backup.');
        const choice = await chooseDestination();
        if (!choice) return { canceled: true };
        const target = await selectBackupPath(context.app, choice);
        await replaceVault(target, snapshot.ciphertext);
        return { canceled: false };
    } catch (error) {
        throw transferFailure('VaultBackupError', 'VAULT_BACKUP_FAILED', 'The encrypted backup could not be saved.', error);
    }
};

const readBackup = async (context, target, validatePayload) => {
    try {
        const snapshot = await validateSnapshot(context, target, validatePayload);
        if (!snapshot.exists) throw unreadable();
        return snapshot;
    } catch (error) {
        throw new VaultError('VaultBackupError', 'VAULT_BACKUP_INVALID',
            'The selected backup could not be opened. Check the file and the OS account and keystore used to create it.', { cause: error });
    }
};

const restoreVault = async (context, validatePayload, chooseSource, confirm) => {
    try {
        assertEncryption(context.safeStorage);
        const choice = await chooseSource();
        if (!choice) return { canceled: true };
        const target = await selectBackupPath(context.app, choice);
        const snapshot = await readBackup(context, target, validatePayload);
        if (!await confirm()) return { canceled: true };
        const result = { canceled: false, payload: snapshot.payload };
        try {
            await replaceVault(vaultPath(context.app), snapshot.ciphertext);
        } catch (error) {
            if (!(error instanceof VaultError) || error.code !== 'VAULT_SYNC_FAILED') throw error;
            result.warning = error.message;
        }
        return result;
    } catch (error) {
        throw transferFailure('VaultRestoreError', 'VAULT_RESTORE_FAILED', 'The saved workspace could not be restored.', error);
    }
};

const unlinkIfPresent = async (filename) => {
    try {
        await fs.unlink(filename);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
};

const clearVault = async ({ app }) => {
    const target = vaultPath(app);
    const directory = path.dirname(target);
    try {
        const entries = await fs.readdir(directory);
        let existed = false;
        for (const entry of entries.filter((name) => TEMPORARY_VAULT.test(name))) {
            existed = await unlinkIfPresent(path.join(directory, entry)) || existed;
        }
        existed = await unlinkIfPresent(target) || existed;
        if (existed) await syncDirectory(directory);
        return { existed };
    } catch (error) {
        if (error.code === 'ENOENT') return { existed: false };
        throw new VaultError('VaultClearError', 'VAULT_CLEAR_FAILED', 'Workspace deletion could not be confirmed.', { cause: error });
    }
};

const vaultExists = async ({ app }) => {
    try {
        await fs.lstat(vaultPath(app));
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw unreadable(error);
    }
};

const createVault = (context, validatePayload) => {
    let pending = Promise.resolve();
    let count = 0;
    const complete = () => { count -= 1; };
    const enqueue = (operation) => {
        count += 1;
        const current = pending.then(operation);
        pending = current.then(complete, complete);
        return current;
    };

    return {
        status: () => enqueue(async () => ({
            ...encryptionStatus(context.safeStorage),
            hasVault: await vaultExists(context),
        })),
        load: () => enqueue(() => validateSavedVault(context, validatePayload)),
        save: (payload) => enqueue(() => writeVault(context, payload, validatePayload)),
        backup: (chooseDestination) => enqueue(() => backupVault(context, validatePayload, chooseDestination)),
        restore: (chooseSource, confirm) => enqueue(() => restoreVault(context, validatePayload, chooseSource, confirm)),
        clear: () => enqueue(() => clearVault(context)),
        hasPending: () => count > 0,
        flush: async () => {
            while (count > 0) await pending;
        },
    };
};

module.exports = {
    VAULT_FILENAME,
    VAULT_VERSION,
    MAX_VAULT_BYTES,
    VaultError,
    VaultUnavailableError,
    createVault,
    encryptionStatus,
    readVault,
    writeVault,
    clearVault,
    vaultExists,
    vaultPath,
};

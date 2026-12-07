const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const [profile, project] = process.argv.slice(2);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
process.on('uncaughtException', (error) => {
    console.error(error);
    app.exit(1);
});

require(path.join(project, 'main.js'));

const until = async (read, label) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await read();
        if (result) return result;
        await delay(50);
    }
    throw new Error(`Timed out waiting for ${label}.`);
};

const verifyVault = async (contents) => {
    const status = await contents.executeJavaScript('window.bittax.vault.status()');
    assert.equal(status.available, true, 'An OS keystore is required for this check.');
    assert.equal(status.hasVault, false);
    const payload = { settings: { otherIncome: '123456.78' }, txNotes: { smoke: 'keystore check' } };
    const saved = await contents.executeJavaScript(`window.bittax.vault.save(${JSON.stringify(payload)})`);
    assert.equal(saved.ok, true, saved.error);
    const ciphertext = await fs.readFile(path.join(profile, 'vault.enc'));
    assert.equal(ciphertext.includes(Buffer.from('keystore check')), false);
    const restored = await contents.executeJavaScript('window.bittax.vault.load()');
    assert.equal(restored.payload.settings.otherIncome, '123456.78');
    assert.equal(restored.payload.txNotes.smoke, 'keystore check');
    const cleared = await contents.executeJavaScript('window.bittax.vault.clear()');
    assert.equal(cleared.existed, true, cleared.error);
    await assert.rejects(fs.access(path.join(profile, 'vault.enc')), { code: 'ENOENT' });
};

app.whenReady().then(async () => {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'the desktop window');
    const contents = win.webContents;
    await until(() => contents.executeJavaScript('Boolean(window.bittax && document.getElementById("vaultBadge"))'), 'the renderer');
    await verifyVault(contents);
    console.log('Desktop smoke passed with an isolated profile and the OS keystore.');
    app.quit();
}).catch((error) => {
    console.error(error);
    app.exit(1);
});

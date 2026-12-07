import assert from 'node:assert/strict';
import test from 'node:test';
import { startPreview } from '../../tests/desktop/preview.mjs';

const inspectPreview = (server, url, { method = 'GET', host = new URL(url).host } = {}) => new Promise((resolve) => {
    const response = {
        writeHead: (status, headers) => ({ end: (body) => resolve({ status, headers, body: body?.toString() ?? '' }) }),
    };
    server.emit('request', { method, url, headers: { host } }, response);
});

test('the renderer preview serves the packaged assets on loopback only', async (t) => {
    const { server, url } = await startPreview();
    t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

    await t.test('serves the entry document under a restrictive browser policy', async () => {
        assert.equal(server.address().address, '127.0.0.1');
        const response = await inspectPreview(server, url);
        assert.equal(response.status, 200);
        assert.equal(response.headers['Cache-Control'], 'no-store');
        assert.match(response.headers['Content-Security-Policy'], /connect-src 'none'/);
        assert.match(response.body, /<title>BitTax/);
        assert.match(response.body, /script-src 'self'/);
    });

    await t.test('serves renderer, core and the explicit demo fixture', async () => {
        const paths = ['/renderer/app.js', '/src/core/gains.js', '/renderer/__tests__/fixtures/demoProfile.js'];
        for (const path of paths) {
            const response = await inspectPreview(server, new URL(path, url).href);
            assert.equal(response.status, 200);
            assert.match(response.headers['Content-Type'], /text\/javascript/);
            assert.ok(response.body.length > 0);
        }
    });

    await t.test('rejects writes and excludes the privileged process and test scripts', async () => {
        const write = await inspectPreview(server, url, { method: 'POST' });
        assert.equal(write.status, 405);
        assert.equal(write.headers.Allow, 'GET');
        assert.equal((await inspectPreview(server, url, { host: 'localhost' })).status, 400);
        for (const path of ['/main.js', '/preload.js', '/renderer/__tests__/previewServer.test.mjs']) {
            const response = await inspectPreview(server, new URL(path, url).href);
            assert.equal(response.status, 404);
        }
    });
});

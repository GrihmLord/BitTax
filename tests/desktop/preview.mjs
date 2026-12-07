import http from 'node:http';
import { realpath } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const resolvePath = promisify(realpath);
const host = '127.0.0.1';
const entry = '/renderer/index.html';
const demoFixture = '/renderer/__tests__/fixtures/demoProfile.js';
const directories = ['/renderer/', '/src/core/'];
const mimeTypes = new Map([
    ['.html', 'text/html; charset=utf-8'],
    ['.css', 'text/css; charset=utf-8'],
    ['.js', 'text/javascript; charset=utf-8'],
    ['.mjs', 'text/javascript; charset=utf-8'],
    ['.svg', 'image/svg+xml'],
    ['.png', 'image/png'],
    ['.woff2', 'font/woff2'],
]);
const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
};

const readResource = async (pathname) => {
    const directory = directories.find((prefix) => pathname.startsWith(prefix));
    const type = mimeTypes.get(path.extname(pathname));
    if (!directory || !type || pathname.includes('\\')) return null;
    if (pathname.split('/').includes('__tests__') && pathname !== demoFixture) return null;

    const root = await resolvePath(path.resolve(projectRoot, directory.slice(1)));
    const file = await resolvePath(path.resolve(projectRoot, pathname.slice(1)));
    if (!file.startsWith(root + path.sep)) return null;

    const bytes = await readFile(file);
    return {
        type,
        body: pathname === entry ? bytes.toString('utf8').replaceAll('app://bittax', "'self'") : bytes,
    };
};

const serve = async (request, response, port) => {
    const authority = `${host}:${port}`;
    const origin = `http://${authority}`;
    if (request.method !== 'GET') return response.writeHead(405, { ...headers, Allow: 'GET' }).end();
    if (request.headers.host !== authority) return response.writeHead(400, headers).end();

    try {
        const url = new URL(request.url, origin);
        if (url.origin !== origin) return response.writeHead(400, headers).end();
        const resource = await readResource(decodeURIComponent(url.pathname));
        if (resource) return response.writeHead(200, { ...headers, 'Content-Type': resource.type }).end(resource.body);
        return response.writeHead(404, headers).end();
    } catch {
        return response.writeHead(404, headers).end();
    }
};

export const startPreview = async () => {
    const server = http.createServer((request, response) => serve(request, response, server.address().port));
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, () => {
            server.off('error', reject);
            resolve();
        });
    });
    return { server, url: `http://${host}:${server.address().port}${entry}` };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { url } = await startPreview();
    console.log(`BitTax renderer preview: ${url}`);
}

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tempRoot = await realpath(tmpdir());
const profile = await mkdtemp(path.join(tempRoot, 'bittax-smoke-'));
const driver = fileURLToPath(new URL('./driver.cjs', import.meta.url));
const project = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../../', import.meta.url));

try {
    const child = spawn(require('electron'), [driver, profile, project], { stdio: 'inherit' });
    const timeout = setTimeout(() => child.kill(), 30_000);
    try {
        const [code, signal] = await once(child, 'exit');
        if (code !== 0) throw new Error(`Desktop smoke failed (${signal ?? code}).`);
    } finally {
        clearTimeout(timeout);
    }
} finally {
    const resolved = await realpath(profile);
    if (path.dirname(resolved) !== tempRoot || !path.basename(resolved).startsWith('bittax-smoke-')) {
        throw new Error('The smoke test profile resolved outside the test directory.');
    }
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

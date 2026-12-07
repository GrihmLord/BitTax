import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isSource = (file) => /\.(?:js|mjs|cjs)$/.test(file);

const listSources = (directory, recursive = false) => readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory() && recursive) return listSources(target, true);
        return entry.isFile() && isSource(target) ? [target] : [];
    });

const files = [
    ...listSources(root),
    ...['scripts', 'src', 'renderer', 'tests'].flatMap((directory) => listSources(path.join(root, directory), true)),
].sort();

for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = 1;
}

if (!process.exitCode) console.log(`Syntax checked ${files.length} JavaScript files.`);

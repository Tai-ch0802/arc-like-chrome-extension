// Jest transformer: compile ESM (.js / .mjs) to CommonJS via esbuild so that
// Jest can load modules that use `import` / `export` without changing
// package.json type or renaming source files. esbuild is already a devDep.
const crypto = require('crypto');
const fs = require('fs');
const esbuild = require('esbuild');

// This file's own text stands in for the esbuild options and process() logic.
const THIS_FILE = fs.readFileSync(__filename, 'utf8');

module.exports = {
    process(src, filename) {
        const { code, map } = esbuild.transformSync(src, {
            loader: 'js',
            format: 'cjs',
            target: 'node20',
            sourcemap: 'inline',
            sourcefile: filename,
        });
        return { code, map };
    },
    // Jest keys its transform cache on this value alone (not on the file's
    // contents), so it must cover every input that shapes the cached code:
    // the full source, its path, the Jest config, coverage instrumentation
    // (Jest instruments after process() and caches that), and the compiler.
    // Guarded by usecase_tests/unit_tests/jestTransformCacheKey.test.mjs.
    getCacheKey(src, filename, { configString, instrument }) {
        return crypto.createHash('sha256')
            .update(JSON.stringify([src, filename, configString, instrument, esbuild.version, THIS_FILE]))
            .digest('hex');
    },
};

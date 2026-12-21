/**
 * Offline check of which whisper.cpp download the setup wizard picks
 * (src/main/services/whisperRelease.ts). Run: node scripts/test-whisper-release.js
 */
const assert = require('assert');
const esbuild = require('esbuild');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bundle = path.join(os.tmpdir(), `whisper-release-test-${process.pid}.js`);
esbuild.buildSync({
  entryPoints: ['src/main/services/whisperRelease.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
});
const { pickWindowsCpuAsset } = require(bundle);
fs.rmSync(bundle, { force: true });

const release = (tag_name, names, extra = {}) => ({
  tag_name,
  assets: names.map((name) => ({ name, browser_download_url: `https://example.test/${tag_name}/${name}` })),
  ...extra,
});
const pick = (...releases) => pickWindowsCpuAsset(releases)?.browser_download_url.replace('https://example.test/', '') ?? null;

// Asset names of the real b5907 nightly, minus the plain x64 zip.
const OTHERS = [
  'whisper-b5907-xcframework.zip',
  'whisper-bin-ubuntu-arm64.tar.gz',
  'whisper-bin-ubuntu-x64.tar.gz',
  'whisper-bin-win-cpu-arm64.zip',
  'whisper-bin-win-cuda-11.8.0-x64.zip',
  'whisper-bin-win-cuda-12.4.0-x64.zip',
  'whisper-bin-win-cuda-13.5-arm64.zip',
  'whisper-bin-win-opencl-adreno-arm64.zip',
  'whisper-bin-Win32.zip',
  'whisper-blas-bin-Win32.zip',
  'whisper-blas-bin-x64.zip',
];
const nightly = release('b5907', [...OTHERS, 'whisper-bin-x64.zip'], { prerelease: true });

// v1.9.6 is "latest" but has no binaries: fall back to the nightly.
assert.strictEqual(pick(release('v1.9.6', []), nightly), 'b5907/whisper-bin-x64.zip');
// The newest release that has the build wins.
assert.strictEqual(pick(release('v2', ['whisper-bin-x64.zip']), nightly), 'v2/whisper-bin-x64.zip');
// Renamed to match its siblings.
assert.strictEqual(pick(release('b6000', [...OTHERS, 'whisper-bin-win-cpu-x64.zip'])), 'b6000/whisper-bin-win-cpu-x64.zip');
// Never a GPU, ARM, 32-bit or non-Windows build.
assert.strictEqual(pick(release('b5907', OTHERS)), null);
assert.strictEqual(pick({ tag_name: 'no-assets' }), null);

console.log('whisper release: ok');

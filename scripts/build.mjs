// Builds the sharer agent, the VS Code extension (host + webview) and the e2e test.
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';

const SDK_VERSION = JSON.parse(await readFile('node_modules/@anthropic-ai/claude-agent-sdk/package.json', 'utf8')).version;

const watch = process.argv.includes('--watch');
const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'es2022' };

await mkdir('extension/dist', { recursive: true });

await Promise.all([
  build({
    ...common,
    entryPoints: ['agent/src/main.ts'],
    outfile: 'dist/agent.mjs',
    platform: 'node',
    format: 'esm',
    external: ['node-datachannel', '@anthropic-ai/claude-agent-sdk'],
    banner: { js: '#!/usr/bin/env node' },
  }),
  build({
    ...common,
    entryPoints: ['test/e2e.ts'],
    outfile: 'dist/e2e.mjs',
    platform: 'node',
    format: 'esm',
    external: ['node-datachannel'],
  }),
  build({
    ...common,
    entryPoints: ['test/guard.ts'],
    outfile: 'dist/guard-test.mjs',
    platform: 'node',
    format: 'esm',
  }),
  build({
    ...common,
    entryPoints: ['test/relay-setup.ts'],
    outfile: 'dist/relay-setup-test.mjs',
    platform: 'node',
    format: 'esm',
  }),
  build({
    ...common,
    entryPoints: ['test/share-bridge.ts'],
    outfile: 'dist/share-bridge.mjs',
    platform: 'node',
    format: 'esm',
    external: ['node-datachannel', '@anthropic-ai/claude-agent-sdk'],
  }),
  build({
    ...common,
    entryPoints: ['extension/src/extension.ts'],
    outfile: 'extension/dist/extension.js',
    define: { __SDK_VERSION__: JSON.stringify(SDK_VERSION) },
    platform: 'node',
    format: 'cjs',
    external: ['vscode', '@anthropic-ai/claude-agent-sdk'],
    minify: !watch,
  }),
  build({
    ...common,
    entryPoints: ['extension/src/webview/sharer.ts'],
    outfile: 'extension/dist/sharer.js',
    platform: 'browser',
    format: 'iife',
    minify: !watch,
  }),
  build({
    ...common,
    entryPoints: ['extension/src/webview/setup.ts'],
    outfile: 'extension/dist/setup.js',
    platform: 'browser',
    format: 'iife',
    minify: !watch,
  }),
  // The relay itself ships inside the extension, so "Create my relay" deploys this exact code.
  build({
    ...common,
    sourcemap: false,
    entryPoints: ['relay/src/index.ts'],
    outfile: 'extension/dist/relay/worker.js',
    platform: 'neutral',
    format: 'esm',
    external: ['cloudflare:workers'],
  }),
  build({
    ...common,
    entryPoints: ['extension/src/webview/main.ts'],
    outfile: 'extension/dist/webview.js',
    platform: 'browser',
    format: 'iife',
    minify: !watch,
  }),
]);
await copyFile('extension/src/webview/webview.css', 'extension/dist/webview.css');
await copyFile('extension/src/webview/body.html', 'extension/dist/body.html');
await copyFile('extension/src/webview/sharer.html', 'extension/dist/sharer.html');
await copyFile('extension/src/webview/setup.html', 'extension/dist/setup.html');
// The Agent SDK is not shipped (it is Anthropic's code, all rights reserved): the extension
// downloads this exact version from npm on the sharer's machine (extension/src/sdk.ts).
await rm('extension/dist/sdk', { recursive: true, force: true });
console.log('build done');

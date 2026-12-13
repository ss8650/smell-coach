// Keep the fixture composition in a separate bundle so the VSIX can exclude it.
// Adapted from esbuild-sample in microsoft/vscode-extension-samples
// (MIT, Copyright (c) Microsoft Corporation).
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const common = {
	bundle: true,
	outdir: 'dist',
	minify: production,
	sourcemap: !production,
	sourcesContent: false,
	logLevel: 'info',
};

const host = {
	...common,
	entryPoints: { extension: 'src/extension.ts', development: 'src/development.ts' },
	format: 'cjs',
	platform: 'node',
	target: 'node22',
	external: ['vscode'],
};
const webview = {
	...common,
	entryPoints: { panel: 'src/webview/main.tsx' },
	outdir: 'dist/webview',
	format: 'iife',
	platform: 'browser',
	jsx: 'automatic',
	jsxImportSource: 'preact',
};

if (watch) {
	// VS Code launches on the host watcher's first "build finished" message.
	const webviewContext = await esbuild.context({ ...webview, logLevel: 'warning' });
	try {
		await webviewContext.rebuild();
		await webviewContext.watch();
		const hostContext = await esbuild.context(host);
		await hostContext.watch();
	} catch (error) {
		await webviewContext.dispose();
		throw error;
	}
} else {
	await Promise.all([esbuild.build(host), esbuild.build(webview)]);
}

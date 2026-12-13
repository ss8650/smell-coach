#!/usr/bin/env node
// Provisions the Python language provider for the provider-backed
// extension-host tests (.vscode-test.provider.mjs): downloads the pinned
// Basedpyright VSIX from Open VSX, checks its SHA-256, and installs it into an
// extensions directory of its own under .vscode-test/, so the everyday
// editor's extensions and the provider-free host tests stay out of it.
// Safe to run again; after the first run it works offline.
//
// Basedpyright (https://github.com/DetachHead/basedpyright) is MIT licensed;
// the VSIX carries its licence notices.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VSCODE_VERSION = '1.148.0';
export const PROVIDER_ID = 'detachhead.basedpyright';
export const PROVIDER_VERSION = '1.40.2';
// Computed from the Open VSX download; Open VSX publishes no checksum for it.
const PROVIDER_SHA256 = '9c87b0b992714ca2f9298cb7e98bda621612f0ee96121a8e77ee7fcccce2f351';
const PROVIDER_URL = `https://open-vsx.org/api/detachhead/basedpyright/${PROVIDER_VERSION}/file/${PROVIDER_ID}-${PROVIDER_VERSION}.vsix`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PROVIDER_DIR = path.join(root, '.vscode-test', 'provider');
export const EXTENSIONS_DIR = path.join(PROVIDER_DIR, 'extensions');
export const USER_DATA_DIR = path.join(PROVIDER_DIR, 'user-data');
const vsix = path.join(PROVIDER_DIR, `${PROVIDER_ID}-${PROVIDER_VERSION}.vsix`);

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function download() {
	if (existsSync(vsix) && sha256(vsix) === PROVIDER_SHA256) {
		return;
	}
	console.log(`Downloading ${PROVIDER_URL}`);
	const response = await fetch(PROVIDER_URL);
	if (!response.ok) {
		throw new Error(`Download failed: ${response.status} ${response.statusText}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = createHash('sha256').update(bytes).digest('hex');
	if (actual !== PROVIDER_SHA256) {
		throw new Error(`${PROVIDER_ID}@${PROVIDER_VERSION}: expected SHA-256 ${PROVIDER_SHA256}, got ${actual}`);
	}
	writeFileSync(vsix, bytes);
}

async function codeCli() {
	const electron = await import('@vscode/test-electron');
	const executable = process.env.VSCODE_TEST_PATH ?? (await electron.downloadAndUnzipVSCode(VSCODE_VERSION));
	return electron.resolveCliPathFromVSCodeExecutablePath(executable);
}

async function install() {
	const cli = await codeCli();
	const profile = [`--extensions-dir=${EXTENSIONS_DIR}`, `--user-data-dir=${USER_DATA_DIR}`];
	// The CLI asks for confirmation under WSL unless told not to.
	const env = { ...process.env, DONT_PROMPT_WSL_INSTALL: '1' };
	const run = (args) => execFileSync(cli, [...profile, ...args], { encoding: 'utf8', env });
	const wanted = `${PROVIDER_ID}@${PROVIDER_VERSION}`;
	const installed = () => run(['--list-extensions', '--show-versions']).split(/\r?\n/);
	if (!installed().includes(wanted)) {
		console.log(`Installing ${wanted} into ${EXTENSIONS_DIR}`);
		run(['--install-extension', vsix, '--force']);
	}
	const now = installed().filter((line) => line.trim() !== '');
	if (now.length !== 1 || now[0] !== wanted) {
		throw new Error(`Expected only ${wanted} in ${EXTENSIONS_DIR}, found: ${now.join(', ') || 'nothing'}`);
	}
	console.log(`Provider ready: ${wanted} in ${EXTENSIONS_DIR}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	mkdirSync(PROVIDER_DIR, { recursive: true });
	await download();
	await install();
}

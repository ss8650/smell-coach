#!/usr/bin/env node
// Install pinned Ruff and verify the findings expected by extension-host tests.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUFF_VERSION = '0.17.6';
const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../test/fixtures/workspace');
const venv = path.join(workspace, '.venv');
const bin = path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
const ruff = path.join(bin, process.platform === 'win32' ? 'ruff.exe' : 'ruff');
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');

const run = (command, args, options = {}) =>
	execFileSync(command, args, { cwd: workspace, encoding: 'utf8', ...options });

if (!existsSync(venv)) {
	console.log(`Creating ${venv}`);
	run(python, ['-m', 'venv', '.venv'], { stdio: 'inherit' });
}
const installed = existsSync(ruff) ? run(ruff, ['--version']).trim() : '';
if (installed !== `ruff ${RUFF_VERSION}`) {
	console.log(`Installing ruff==${RUFF_VERSION}`);
	run(
		path.join(bin, 'python'),
		['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', `ruff==${RUFF_VERSION}`],
		{ stdio: 'inherit' },
	);
}

const version = run(ruff, ['--version']).trim();
if (version !== `ruff ${RUFF_VERSION}`) {
	throw new Error(`Expected ruff ${RUFF_VERSION}, found ${version}.`);
}
// --preview is required: PLR6301 is a preview rule in Ruff 0.17.6, and
// without the flag Ruff warns and reports nothing for it.
let stdout;
try {
	stdout = run(ruff, [
		'check',
		'--isolated',
		'--no-cache',
		'--preview',
		'--select',
		'T201,PLR6301,C901',
		'--output-format',
		'json',
		'.',
	]);
} catch (error) {
	// Exit status 1 means findings were reported.
	if (error.status !== 1) {
		throw error;
	}
	stdout = error.stdout;
}
const reported = JSON.parse(stdout).map(
	(entry) => `${path.basename(entry.filename)}:${entry.code ?? 'invalid-syntax'}`,
);
const expected = [
	'print_usage.py:T201',
	'no_self_use.py:PLR6301',
	'complexity.py:C901',
	'syntax_error.py:invalid-syntax',
];
const missing = expected.filter((item) => !reported.includes(item));
if (missing.length > 0) {
	throw new Error(`Fixture check failed; Ruff did not report ${missing.join(', ')}. Reported: ${reported.join(', ')}`);
}
console.log(`Fixture ready: ${version}, reports ${expected.join(', ')}.`);

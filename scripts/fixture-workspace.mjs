#!/usr/bin/env node
// Creates a workspace for the fixture development composition: a
// fresh copy of a fixture's prepared sources, with .venv linked to the pinned
// Ruff of test/fixtures/workspace (run `npm run fixture` first). Fixture
// investigation answers only while these copies match the fixture exactly.
//   node scripts/fixture-workspace.mjs [fixture directory] [workspace directory]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INTEGRATION_FIXTURE = 'test/fixtures/scenarios/integration';
export const FIXTURE_WORKSPACE = path.join(root, '.vscode-test', 'fixture-workspace');
const VENV = path.join(root, 'test', 'fixtures', 'workspace', '.venv');

export function prepareFixtureWorkspace(fixture = INTEGRATION_FIXTURE, workspace = FIXTURE_WORKSPACE) {
	const directory = path.resolve(root, fixture);
	const { sources } = JSON.parse(readFileSync(path.join(directory, 'fixture.json'), 'utf8'));
	rmSync(workspace, { recursive: true, force: true });
	mkdirSync(workspace, { recursive: true });
	for (const source of sources) {
		mkdirSync(path.dirname(path.join(workspace, source)), { recursive: true });
		cpSync(path.join(directory, source), path.join(workspace, source));
	}
	if (existsSync(VENV)) symlinkSync(VENV, path.join(workspace, '.venv'), 'junction');
	else console.warn(`${VENV} is missing; run npm run fixture so the workspace has Ruff.`);
	return workspace;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [fixture, workspace] = process.argv.slice(2);
	const created = prepareFixtureWorkspace(fixture, workspace && path.resolve(workspace));
	console.log(`Fixture workspace ready: ${created}`);
	console.log(
		`Open it with: SMELL_COACH_FIXTURE=${fixture ?? INTEGRATION_FIXTURE} code --extensionDevelopmentPath=${root} ${created}`,
	);
}

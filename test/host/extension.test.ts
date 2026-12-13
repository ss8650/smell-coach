// Smoke test in the extension host, on the fixture workspace.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, FINDINGS_VIEW, FOCUS_FINDINGS_VIEW, SETTINGS, VIEW_CONTAINER } from '../../src/contributions';

const EXTENSION_ID = 'smell-coach.smell-coach';

interface Manifest {
	activationEvents: string[];
	contributes: {
		commands: { command: string }[];
		views: Record<string, { id: string }[]>;
		viewsContainers: { panel: { id: string }[] };
		configuration: { properties: Record<string, unknown> };
	};
}

suite('Extension', () => {
	let extension: vscode.Extension<unknown>;
	let manifest: Manifest;

	suiteSetup(async () => {
		const found = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(found, `${EXTENSION_ID} not found`);
		extension = found;
		manifest = JSON.parse(readFileSync(path.join(extension.extensionPath, 'package.json'), 'utf8')) as Manifest;
		await extension.activate();
	});

	test('activates on the fixture workspace', () => {
		assert.ok(extension.isActive);
		assert.deepEqual(manifest.activationEvents, [
			'workspaceContains:**/*.py',
			'onLanguage:python',
			'workspaceContains:**/*.rb',
			'onLanguage:ruby',
		]);
	});

	test('declares the panel, view and setting', () => {
		assert.deepEqual(
			manifest.contributes.viewsContainers.panel.map((item) => item.id),
			[VIEW_CONTAINER],
		);
		assert.deepEqual(
			manifest.contributes.views[VIEW_CONTAINER].map((item) => item.id),
			[FINDINGS_VIEW],
		);
		assert.ok(`${SETTINGS.section}.${SETTINGS.extraSmellTypes}` in manifest.contributes.configuration.properties);
		assert.deepEqual(vscode.workspace.getConfiguration(SETTINGS.section).get(SETTINGS.extraSmellTypes), []);
	});

	test('every declared command is registered, and only those', async () => {
		const declared = manifest.contributes.commands.map((item) => item.command).sort();
		assert.deepEqual(declared, Object.values(COMMANDS).sort());
		const registered = new Set(await vscode.commands.getCommands(true));
		assert.deepEqual(
			declared.filter((command) => !registered.has(command)),
			[],
		);
	});

	test('the commands run without errors', async () => {
		await vscode.commands.executeCommand(COMMANDS.filterNeedsJudgement);
		await vscode.commands.executeCommand(COMMANDS.filterAll);
		await vscode.commands.executeCommand(COMMANDS.rescanWorkspace);
		await vscode.commands.executeCommand(FOCUS_FINDINGS_VIEW);
	});

	test('the fixture has the pinned project Ruff', () => {
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		assert.ok(folder, 'no workspace folder open');
		const ruff = path.join(folder, '.venv', process.platform === 'win32' ? 'Scripts/ruff.exe' : 'bin/ruff');
		assert.equal(
			execFileSync(ruff, ['--version'], { encoding: 'utf8' }).trim(),
			'ruff 0.17.6',
			'run `npm run fixture` first',
		);
	});
});

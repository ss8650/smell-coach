// Evidence the real VS Code tools read must match the snapshot the
// real EditorSnapshots captured, whatever the file's encoding details: a
// UTF-8 byte order mark, CRLF line ends, or unsaved edits in an open
// document. The judge's transport is a fake fetch; nothing leaves the process.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Finding, InvestigationRequest, InvestigationResult, SmellDocumentation } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import { createVscodePipelineInvestigation } from '../../src/investigation/compose';
import { resolveProvider } from '../../src/investigation/judges';
import { createRuffAdapter } from '../../src/ruff';
import { EditorSnapshots } from '../../src/snapshots/editor';

const documentation: SmellDocumentation = {
	analyzer: 'ruff',
	analyzerName: 'Ruff',
	analyzerVersion: '0.17.6',
	smellType: 'T201',
	markdown: '# print (T201)',
};

suite('Pipeline evidence against snapshots', () => {
	let folder: string;
	let snapshots: EditorSnapshots;
	let calls = 0;

	// A conclusion citing line 1 of whichever file the finding is in.
	const fetchFor =
		(file: string): typeof globalThis.fetch =>
		() => {
			calls += 1;
			const content = [
				'## Verdict',
				'conclusion',
				'## What it means here',
				'Debug output at the top of the module.',
				'## Evidence',
				`- ${file}:1`,
			].join('\n');
			return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }));
		};

	async function explain(file: string): Promise<InvestigationResult> {
		const recipes = createRuffAdapter();
		const investigation = createVscodePipelineInvestigation({
			snapshots,
			recipesFor: () => recipes,
			provider: () => resolveProvider({ provider: 'local', baseUrl: '', model: '' }),
			apiKey: () => Promise.resolve(undefined),
			fetch: fetchFor(file),
		});
		const finding: Finding = {
			id: `f-${path.basename(file)}`,
			smellType: SAMPLE_SMELL_TYPES.T201,
			message: '`print` found',
			file,
			workspaceFolder: folder,
			range: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } },
			analyzerFix: 'unsafe',
		};
		const request: InvestigationRequest = {
			id: `r-${path.basename(file)}`,
			operation: 'explain',
			finding,
			documentation,
			dependencies: await snapshots.capture([file]),
		};
		return investigation.run(request, new AbortController().signal, () => undefined);
	}

	const expectExplained = (result: InvestigationResult) => {
		assert.equal(result.kind, 'explained', JSON.stringify(result, null, 1));
		assert.equal(calls, 1);
	};

	suiteSetup(async () => {
		folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'smell-coach-evidence-')));
	});

	setup(() => {
		calls = 0;
		snapshots = new EditorSnapshots();
	});

	teardown(async () => {
		snapshots.dispose();
		// Leave no editor behind: later suites track the active editor.
		for (const editor of vscode.window.visibleTextEditors) {
			await vscode.window.showTextDocument(editor.document);
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		}
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	suiteTeardown(async () => {
		await fs.rm(folder, { recursive: true, force: true });
	});

	test('a closed file with a UTF-8 byte order mark, evidence from line 1', async () => {
		const file = path.join(folder, 'bom.py');
		await fs.writeFile(file, '﻿print("hello")\nx = 1\n', 'utf8');
		expectExplained(await explain(file));
	});

	test('a closed file with CRLF line ends', async () => {
		const file = path.join(folder, 'crlf.py');
		await fs.writeFile(file, 'print("hello")\r\nx = 1\r\ny = 2\r\n', 'utf8');
		expectExplained(await explain(file));
	});

	test('a BOM and CRLF file open with unsaved edits reads the editor text in both', async () => {
		const file = path.join(folder, 'dirty.py');
		await fs.writeFile(file, '﻿x = 1\r\ny = 2\r\n', 'utf8');
		const document = await vscode.workspace.openTextDocument(file);
		const editor = await vscode.window.showTextDocument(document);
		await editor.edit((edit) => {
			edit.insert(new vscode.Position(0, 0), 'print("hello")\r\n');
		});
		assert.ok(document.isDirty);
		const result = await explain(file);
		expectExplained(result);
		const snapshot = result.dependencies.files.find((entry) => entry.file === file);
		assert.equal(snapshot?.dirty, true);
	});
});

// The real analysis service on the fixture workspace, with its pinned
// .venv Ruff 0.17.6, tested directly on its own instance. test/host/e2e.test.ts
// covers the extension's own instance.
import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { createAnalysisService, type AnalysisService } from '../../src/analysis';
import { fixability } from '../../src/domain';
import { createRuffAdapter, findRuff, PREVIEW_NOTE, RuffCli } from '../../src/ruff';

suite('Analysis service', () => {
	let folder: string;
	let service: AnalysisService;
	const file = (name: string) => path.join(folder, name);
	const inFile = (name: string) => service.findings.filter((finding) => finding.file === file(name));

	suiteSetup(async () => {
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(workspaceFolder, 'no workspace folder open');
		folder = workspaceFolder.uri.fsPath;
		service = createAnalysisService({ debounceMs: 50 });
		await service.rescanWorkspace();
	});

	suiteTeardown(() => {
		service.dispose();
	});

	test('scans the fixture workspace with the project Ruff', () => {
		assert.deepEqual(service.status, { kind: 'ready', analysedFileCount: 4 });
		assert.deepEqual(
			service.findings.map((finding) => [
				path.basename(finding.file),
				finding.smellType.code,
				finding.range.start.line,
			]),
			[
				['complexity.py', 'C901', 4],
				['complexity.py', 'PLR0911', 4],
				['no_self_use.py', 'PLR6301', 5],
				['print_usage.py', 'T201', 5],
				['print_usage.py', 'T201', 9],
			],
		);
		assert.ok(service.findings.every((finding) => finding.workspaceFolder === folder));
	});

	test('reports the preview rule PLR6301, with the preview note', () => {
		const [noSelfUse] = inFile('no_self_use.py');
		assert.ok(noSelfUse, 'PLR6301 not reported');
		assert.equal(noSelfUse.smellType.code, 'PLR6301');
		assert.equal(noSelfUse.analysisNote, PREVIEW_NOTE);
	});

	test("T201's unsafe fix needs judgement", () => {
		assert.deepEqual(
			inFile('print_usage.py').map((finding) => [finding.analyzerFix, fixability(finding)]),
			[
				['unsafe', 'needsJudgement'],
				['unsafe', 'needsJudgement'],
			],
		);
	});

	test('a syntax error is a file state, not a clean file', () => {
		assert.deepEqual(service.fileState(file('syntax_error.py')), {
			kind: 'syntaxError',
			line: 4,
			message: 'Expected a parameter or the end of the parameter list',
		});
		assert.deepEqual(inFile('syntax_error.py'), []);
		assert.deepEqual(service.fileState(file('complexity.py')), { kind: 'analysed' });
	});

	test("documentation comes from the project's Ruff", async () => {
		const [noSelfUse] = inFile('no_self_use.py');
		assert.ok(noSelfUse);
		const docs = await service.documentation(noSelfUse);
		assert.equal(docs.analyzerVersion, '0.17.6');
		assert.match(docs.markdown, /^## What it does/);
	});

	test('file rescans honor Git ignores with the real project Ruff', async () => {
		const project = mkdtempSync(path.join(tmpdir(), 'smell-coach-ignore-'));
		try {
			mkdirSync(path.join(project, '.git'));
			writeFileSync(path.join(project, '.gitignore'), 'ignored.py\n');
			const ignored = path.join(project, 'ignored.py');
			const included = path.join(project, '..included.py');
			writeFileSync(ignored, 'print(1)\n');
			writeFileSync(included, 'print(2)\n');
			const executable = await findRuff(folder);
			const adapter = createRuffAdapter(new RuffCli(() => Promise.resolve(executable)));
			const request = { workspaceFolder: project, options: {}, target: { kind: 'folder' as const } };
			const workspace = adapter.translate(await adapter.run(request));
			assert.deepEqual(workspace.analysedFiles, [included]);
			assert.deepEqual(
				workspace.findings.map((finding) => finding.file),
				[included],
			);
			const rescan = adapter.translate(
				await adapter.run({ ...request, target: { kind: 'files', files: [ignored, included] } }),
			);
			assert.deepEqual(rescan.analysedFiles, [included]);
			assert.deepEqual(
				rescan.findings.map((finding) => finding.file),
				[included],
			);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});
});

// The VS Code tool surface on the fixture workspace. Definition and references
// need a Python language provider (Pylance), which the test host runs without
// (--disable-extensions); those tests then check the noProvider result and
// skip the provider-backed checks, saying why. test/provider/ runs them
// against a real provider (npm run test:host:provider).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { createVscodeTools } from '../../src/investigationTools';
import type { StepRequest, ToolResult, ToolSurface } from '../../src/pipeline';

suite('Investigation tools (VS Code)', () => {
	let folder: string;
	let tools: ToolSurface;
	const file = (name: string) => path.join(folder, name);
	const run = (request: StepRequest, signal = new AbortController().signal): Promise<ToolResult> =>
		tools.run(request, signal);

	suiteSetup(() => {
		const first = vscode.workspace.workspaceFolders?.[0];
		assert.ok(first, 'The fixture workspace is not open');
		folder = first.uri.fsPath;
		tools = createVscodeTools(folder);
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
	});

	test('readRange shows the lines asked for', async () => {
		const result = await run({ kind: 'readRange', file: file('print_usage.py'), startLine: 4, endLine: 5 });
		assert.equal(result.status, 'ok');
		assert.equal(result.completeness, 'complete');
		assert.deepEqual(result.evidence, [
			{ file: file('print_usage.py'), startLine: 4, endLine: 5, text: 'def greet(name):\n    print(f"Hello, {name}")' },
		]);
	});

	test('readRange shows unsaved edits from the open document', async () => {
		const document = await vscode.workspace.openTextDocument(file('print_usage.py'));
		const editor = await vscode.window.showTextDocument(document);
		await editor.edit((edit) => {
			edit.insert(new vscode.Position(0, 0), '# unsaved\n');
		});
		assert.ok(document.isDirty);
		const result = await run({ kind: 'readRange', file: file('print_usage.py'), startLine: 1, endLine: 1 });
		assert.equal(result.evidence[0]?.text, '# unsaved');
	});

	test('readRange past the end, a missing file and an outside path', async () => {
		const past = await run({ kind: 'readRange', file: file('print_usage.py'), startLine: 500, endLine: 510 });
		assert.equal(past.status, 'notFound');
		const missing = await run({ kind: 'readRange', file: file('missing.py'), startLine: 1, endLine: 2 });
		assert.equal(missing.status, 'notFound');
		const outside = await run({
			kind: 'readRange',
			file: path.join(folder, '..', 'panel', 'x.py'),
			startLine: 1,
			endLine: 2,
		});
		assert.equal(outside.status, 'outOfScope');
		assert.deepEqual(outside.evidence, []);
	});

	test('a cancelled request resolves as cancelled', async () => {
		const result = await run({ kind: 'search', query: 'print' }, AbortSignal.abort());
		assert.equal(result.status, 'cancelled');
		const late = await run({ kind: 'search', query: 'print' }, AbortSignal.abort(new DOMException('', 'TimeoutError')));
		assert.equal(late.status, 'timeout');
	});

	test('search finds literal text in the folder and skips the virtual environment', async () => {
		const result = await run({ kind: 'search', query: 'print(f"' });
		assert.equal(result.status, 'ok');
		assert.deepEqual(
			result.evidence.map((span) => [path.basename(span.file), span.startLine]),
			[
				['print_usage.py', 5],
				['print_usage.py', 9],
			],
		);
		assert.ok(result.evidence.every((span) => !span.file.includes(`${path.sep}.venv${path.sep}`)));
		const none = await run({ kind: 'search', query: 'no such text anywhere 7f3a' });
		assert.equal(none.status, 'empty');
	});

	test('search does not read a file that links outside the folder, and counts it', async () => {
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
		const target = path.join(outsideDir, 'secret.py');
		fs.writeFileSync(target, 'OUTSIDE_MARKER = 1\n');
		const link = file('zz_linked_outside.py');
		fs.symlinkSync(target, link);
		try {
			const result = await run({ kind: 'search', query: 'OUTSIDE_MARKER' });
			assert.deepEqual(result.evidence, []);
			assert.equal(result.status, 'empty');
			assert.match(result.summary, /1 file leading outside the workspace folder not read/);
		} finally {
			fs.rmSync(link, { force: true });
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	test('listFiles lists matching files', async () => {
		const result = await run({ kind: 'listFiles', glob: '**/*.py' });
		assert.equal(result.status, 'ok');
		for (const name of ['complexity.py', 'no_self_use.py', 'print_usage.py']) {
			assert.ok(result.summary.includes(name), result.summary);
		}
		assert.ok(!result.summary.includes('.venv'), result.summary);
	});

	test('enclosingScope shows the enclosing function, or the file without a provider', async () => {
		const result = await run({ kind: 'enclosingScope', file: file('complexity.py'), line: 10 });
		assert.equal(result.status, 'ok');
		const [span] = result.evidence;
		assert.ok(span);
		if (result.summary.includes('no symbol provider')) {
			// No Python provider: the whole file, which holds the finding line.
			assert.equal(span.startLine, 1);
			assert.ok(span.endLine >= 10);
		} else {
			assert.equal(span.startLine, 4, result.summary);
			assert.ok(span.text.startsWith('def classify(value):'));
		}
	});

	test('enclosingScope with scope class shows the class of a method, or the file without a provider', async () => {
		const result = await run({ kind: 'enclosingScope', file: file('no_self_use.py'), line: 5, scope: 'class' });
		assert.equal(result.status, 'ok');
		const [span] = result.evidence;
		assert.ok(span);
		if (result.summary.includes('no symbol provider')) {
			assert.equal(span.startLine, 1);
		} else {
			assert.equal(span.startLine, 4, result.summary);
			assert.ok(span.text.startsWith('class Basket:'));
		}
		const outside = await run({ kind: 'enclosingScope', file: file('complexity.py'), line: 10, scope: 'class' });
		assert.ok(outside.summary.includes('no symbol provider') || outside.status === 'empty', outside.summary);
	});

	test('definition and references need a language provider', async function () {
		const definition = await run({ kind: 'definition', file: file('print_usage.py'), line: 4, symbol: 'greet' });
		const references = await run({ kind: 'references', file: file('print_usage.py'), line: 4, symbol: 'greet' });
		if (definition.status === 'noProvider') {
			assert.equal(references.status, 'noProvider');
			console.log('    Skipping provider checks: no Python language provider (Pylance) in the test host.');
			this.skip();
		}
		assert.equal(definition.status, 'ok', definition.summary);
		assert.equal(definition.completeness, 'unknown');
		assert.equal(definition.evidence[0]?.startLine, 4);
		assert.ok(['ok', 'empty'].includes(references.status), references.summary);
		assert.equal(references.completeness, 'unknown');
	});

	test('an unknown symbol on the line is notFound, naming the line', async () => {
		const result = await run({ kind: 'definition', file: file('print_usage.py'), line: 4, symbol: 'missing' });
		assert.equal(result.status, 'notFound');
		assert.ok(result.summary.includes('def greet(name):'), result.summary);
	});
});

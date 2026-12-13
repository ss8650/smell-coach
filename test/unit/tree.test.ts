import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { FindingsFilter } from '../../src/contributions';
import { relativePath, type AnalysisStatus, type FileState, type Finding } from '../../src/domain';
import {
	FakeFindingsStore,
	SAMPLE_SYNTAX_ERROR_FILE,
	sampleFindings,
} from '../../src/domain/testing/fakeFindingsStore';
import { badgeTooltip, buildTree, viewTitle, type FileNode, type TreeModel } from '../../src/tree/model';

const folder = path.resolve('/work/project');
const file = (name: string) => path.join(folder, name);

interface Options {
	readonly filter?: FindingsFilter;
	readonly currentFile?: string;
}

function tree(store: FakeFindingsStore, options: Options = {}): TreeModel {
	return buildTree({
		findings: store.findings,
		files: store.files,
		fileState: (f) => store.fileState(f),
		status: store.status,
		filter: options.filter ?? 'all',
		currentFile: options.currentFile,
		relativePath: (f) => relativePath(folder, f),
	});
}

const fileNodes = (model: TreeModel): FileNode[] =>
	model.roots.filter((root): root is FileNode => root.kind === 'file');
const labels = (model: TreeModel) => fileNodes(model).map((node) => node.label);

suite('tree model', () => {
	test('groups findings by file, sorted by path and then by line', () => {
		const findings = sampleFindings(folder);
		// Out of order on purpose.
		const store = new FakeFindingsStore({
			findings: [...findings].reverse(),
			fileStates: new Map(findings.map((f) => [f.file, { kind: 'analysed' }])),
		});
		const model = tree(store);
		assert.deepEqual(labels(model), ['complexity.py', 'no_self_use.py', 'print_usage.py']);
		const lines = fileNodes(model).map((node) => node.findings.map((f) => f.finding.range.start.line));
		assert.deepEqual(lines, [[4, 18], [5], [5, 9]]);
		assert.equal(model.count, 5);
		assert.equal(model.message, undefined);
	});

	test('file rows show the relative path and count; finding rows the message, code, line and fixability', () => {
		const model = tree(FakeFindingsStore.withSamples(folder));
		const complexity = fileNodes(model).find((node) => node.label === 'complexity.py');
		assert.ok(complexity);
		assert.equal(complexity.description, '2');
		assert.deepEqual(
			complexity.findings.map((f) => [f.label, f.description]),
			[
				['`classify` is too complex (12 > 10) (C901)', 'Ln 4'],
				['Use `elif` instead of `else` then `if`, to reduce indentation (PLR5501)', 'Ln 18 · Ruff can fix'],
			],
		);
		const prints = fileNodes(model).find((node) => node.label === 'print_usage.py');
		assert.deepEqual(
			prints?.findings.map((f) => f.description),
			['Ln 5', 'Ln 9 · sometimes'],
		);
	});

	test('shows nested paths relative to the workspace folder with forward slashes', () => {
		const [first] = sampleFindings(folder);
		assert.ok(first);
		const nested: Finding = { ...first, file: path.join(folder, 'pkg', 'app.py') };
		const model = tree(new FakeFindingsStore({ findings: [nested] }));
		assert.deepEqual(labels(model), ['pkg/app.py']);
	});

	test('a syntax-error file gets a row of its own', () => {
		const model = tree(FakeFindingsStore.withSamples(folder));
		const row = fileNodes(model).find((node) => node.label === SAMPLE_SYNTAX_ERROR_FILE);
		assert.ok(row);
		assert.equal(row.description, "Can't analyse: syntax error at Ln 4");
		assert.equal(row.syntaxErrorLine, 4);
		assert.deepEqual(row.findings, []);
		assert.equal(model.count, 5);
	});

	test('a file with unsaved changes says so and keeps its findings', () => {
		const store = FakeFindingsStore.withSamples(folder);
		store.setFileState(file('print_usage.py'), { kind: 'unsaved' });
		const row = fileNodes(tree(store)).find((node) => node.label === 'print_usage.py');
		assert.equal(row?.description, '2 · unsaved changes');
		assert.equal(row.findings.length, 2);
	});

	test('the Needs judgement filter hides findings with a safe analyzer fix', () => {
		const model = tree(FakeFindingsStore.withSamples(folder), { filter: 'needsJudgement' });
		const codes = fileNodes(model).flatMap((node) => node.findings.map((f) => f.finding.smellType.code));
		assert.deepEqual(codes.sort(), ['C901', 'PLR6301', 'T201', 'T201']);
		assert.equal(model.count, 4);
		assert.ok(!labels(model).includes(SAMPLE_SYNTAX_ERROR_FILE));
	});

	test('the Current file filter shows only the current file', () => {
		const store = FakeFindingsStore.withSamples(folder);
		const model = tree(store, { filter: 'currentFile', currentFile: file('print_usage.py') });
		assert.deepEqual(labels(model), ['print_usage.py']);
		assert.equal(model.count, 2);

		const syntax = tree(store, { filter: 'currentFile', currentFile: file(SAMPLE_SYNTAX_ERROR_FILE) });
		assert.deepEqual(labels(syntax), [SAMPLE_SYNTAX_ERROR_FILE]);
		assert.equal(syntax.count, 0);
		assert.equal(syntax.message, undefined);
	});

	test('an empty filter says why the tree is empty', () => {
		const store = FakeFindingsStore.withSamples(folder);
		assert.equal(
			tree(store, { filter: 'currentFile', currentFile: file('clean.py') }).message,
			'No code smells in the current file.',
		);
		assert.equal(tree(store, { filter: 'currentFile' }).message, 'Open a file to see its code smells.');
		const safeOnly = new FakeFindingsStore({
			findings: sampleFindings(folder).filter((f) => f.analyzerFix === 'safe'),
		});
		assert.equal(tree(safeOnly, { filter: 'needsJudgement' }).message, 'No code smells need judgement.');
	});

	test('no findings: "No code smells found in N files."', () => {
		const ready = (count: number) => new FakeFindingsStore({ status: { kind: 'ready', analysedFileCount: count } });
		assert.equal(tree(ready(4)).message, 'No code smells found in 4 files.');
		assert.equal(tree(ready(1)).message, 'No code smells found in 1 file.');
		assert.deepEqual(tree(ready(4)).roots, []);
		// Not claimed before the analysis has run.
		assert.equal(tree(new FakeFindingsStore({ status: { kind: 'scanning' } })).message, undefined);
		assert.equal(tree(new FakeFindingsStore({ status: { kind: 'idle' } })).message, undefined);
	});

	test('Current file asks for an editor even when the workspace has no findings', () => {
		const store = new FakeFindingsStore({ status: { kind: 'ready', analysedFileCount: 4 } });
		assert.equal(tree(store, { filter: 'currentFile' }).message, 'Open a file to see its code smells.');
	});

	test('a syntax error alone is not "no code smells"', () => {
		const states = new Map<string, FileState>([
			[file(SAMPLE_SYNTAX_ERROR_FILE), { kind: 'syntaxError', line: 4, message: 'Expected a parameter' }],
		]);
		const model = tree(new FakeFindingsStore({ fileStates: states, status: { kind: 'ready', analysedFileCount: 1 } }));
		assert.equal(model.message, undefined);
		assert.deepEqual(labels(model), [SAMPLE_SYNTAX_ERROR_FILE]);
	});

	test('Ruff missing shows the analysis service message and no rows', () => {
		const message = "Ruff isn't installed in this project's environment. Install it in .venv, then rescan.";
		const status: AnalysisStatus = { kind: 'analyzerMissing', workspaceFolder: folder, message };
		const model = tree(new FakeFindingsStore({ status }));
		assert.equal(model.message, message);
		assert.deepEqual(model.roots, []);
	});

	test('Ruff failed shows the error and a row linking to the output channel', () => {
		const status: AnalysisStatus = { kind: 'analyzerFailed', workspaceFolder: folder, message: 'Ruff failed: boom' };
		const model = tree(new FakeFindingsStore({ status }));
		assert.equal(model.message, 'Ruff failed: boom');
		assert.deepEqual(model.roots, [{ kind: 'showOutput', label: 'Show output' }]);
	});

	test('the view title and badge tooltip name the active filter', () => {
		assert.equal(viewTitle('all'), 'Code Smells');
		assert.equal(viewTitle('needsJudgement'), 'Code Smells: Needs judgement');
		assert.equal(viewTitle('currentFile'), 'Code Smells: Current file');
		assert.equal(badgeTooltip(5, 'all'), '5 code smells');
		assert.equal(badgeTooltip(1, 'needsJudgement'), '1 code smell that needs judgement');
		assert.equal(badgeTooltip(4, 'needsJudgement'), '4 code smells that need judgement');
		assert.equal(badgeTooltip(2, 'currentFile'), '2 code smells in the current file');
	});
});

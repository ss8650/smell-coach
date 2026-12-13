import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StepRequest, ToolResult } from '../../src/pipeline';
import { createFsTools, enclosingPythonScope, globMatcher } from '../../src/pipeline/testing/fsTools';
import { LIMITS } from '../../src/investigationTools/bounds';

const SOURCE = [
	'import logging', // 1
	'', // 2
	'', // 3
	'class Basket:', // 4
	'    """A basket."""', // 5
	'', // 6
	'    @property', // 7
	'    def size(self):', // 8
	'        return 0', // 9
	'', // 10
	'    def total(self, prices,', // 11
	'              tax=0):', // 12
	'        # a comment', // 13
	'        if prices:', // 14
	'            return sum(prices)', // 15
	'', // 16
	'        return 0', // 17
	'', // 18
	'', // 19
	'def helper(value):', // 20
	'    def inner():', // 21
	'        return value', // 22
	'    return inner()', // 23
	'', // 24
	'x = helper(1)', // 25
	'',
].join('\n');

suite('fsTools: enclosing Python scope', () => {
	const lines = SOURCE.split('\n');
	const scope = (line: number) => enclosingPythonScope(lines, line);

	test('a line in a method is in the method, not the class', () => {
		assert.deepEqual(scope(15), { startLine: 11, endLine: 17, name: 'def total' });
	});

	test('a blank line inside a body stays in it', () => {
		assert.deepEqual(scope(16), { startLine: 11, endLine: 17, name: 'def total' });
	});

	test('a def line is its own scope, and a multi-line signature does not end it', () => {
		assert.deepEqual(scope(11), { startLine: 11, endLine: 17, name: 'def total' });
	});

	test('a decorated def starts at its decorator, from the decorator or the def', () => {
		assert.deepEqual(scope(8), { startLine: 7, endLine: 9, name: 'def size' });
		assert.deepEqual(scope(7), { startLine: 7, endLine: 9, name: 'def size' });
	});

	test('a class-level line is in the class', () => {
		assert.deepEqual(scope(5), { startLine: 4, endLine: 17, name: 'class Basket' });
	});

	test('a nested def is the innermost scope', () => {
		assert.deepEqual(scope(22), { startLine: 21, endLine: 22, name: 'def inner' });
		assert.deepEqual(scope(23), { startLine: 20, endLine: 23, name: 'def helper' });
	});

	test("scope 'class' is the nearest enclosing class, past any def", () => {
		const cls = (line: number) => enclosingPythonScope(lines, line, 'class');
		assert.deepEqual(cls(15), { startLine: 4, endLine: 17, name: 'class Basket' });
		assert.deepEqual(cls(11), { startLine: 4, endLine: 17, name: 'class Basket' });
		assert.deepEqual(cls(7), { startLine: 4, endLine: 17, name: 'class Basket' });
		assert.deepEqual(cls(4), { startLine: 4, endLine: 17, name: 'class Basket' });
		assert.equal(cls(22), undefined);
		assert.equal(cls(25), undefined);
	});

	test('top-level code has no scope', () => {
		assert.equal(scope(25), undefined);
		assert.equal(scope(1), undefined);
	});
});

suite('fsTools: globs', () => {
	test('match like the editor', () => {
		assert.ok(globMatcher('**/*.py').test('a/b/c.py'));
		assert.ok(globMatcher('**/*.py').test('c.py'));
		assert.ok(globMatcher('*.py').test('pkg/c.py'));
		assert.ok(!globMatcher('src/*.py').test('src/a/c.py'));
		assert.ok(globMatcher('src/**').test('src/a/c.py'));
		assert.ok(globMatcher('*.{py,md}').test('README.md'));
		assert.ok(!globMatcher('*.py').test('c.pyc'));
	});
});

suite('fsTools: tool surface', () => {
	let root: string;
	let tools: ReturnType<typeof createFsTools>;
	const run = (request: StepRequest): Promise<ToolResult> => tools.run(request, new AbortController().signal);
	const file = (name: string) => path.join(root, name);

	suiteSetup(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-tools-'));
		fs.writeFileSync(file('basket.py'), SOURCE);
		fs.mkdirSync(file('pkg'));
		fs.writeFileSync(file('pkg/events.py'), 'import logging\nlog = logging.getLogger("x")\n');
		fs.writeFileSync(file('wide.txt'), `WIDE_MARKER ${'w'.repeat(300)}\n`);
		fs.mkdirSync(file('.venv/lib'), { recursive: true });
		fs.writeFileSync(file('.venv/lib/site.py'), 'logging.getLogger("hidden")\n');
		fs.mkdirSync(file('__pycache__'));
		fs.writeFileSync(file('__pycache__/x.py'), 'getLogger(\n');
		tools = createFsTools(root);
	});

	suiteTeardown(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('readRange shows the lines, clamped to the file', async () => {
		const result = await run({ kind: 'readRange', file: file('pkg/events.py'), startLine: 2, endLine: 9 });
		assert.equal(result.status, 'ok');
		assert.deepEqual(result.evidence, [
			{ file: file('pkg/events.py'), startLine: 2, endLine: 2, text: 'log = logging.getLogger("x")' },
		]);
		assert.equal(result.summary, 'pkg/events.py:2-2');
	});

	test('readRange of a missing file or outside the folder is a status, not a throw', async () => {
		assert.equal(
			(await run({ kind: 'readRange', file: file('nope.py'), startLine: 1, endLine: 2 })).status,
			'notFound',
		);
		const outside = await run({ kind: 'readRange', file: path.join(root, '..', 'x.py'), startLine: 1, endLine: 2 });
		assert.equal(outside.status, 'outOfScope');
	});

	test('enclosingScope reads the innermost def, or the whole file at top level', async () => {
		const method = await run({ kind: 'enclosingScope', file: file('basket.py'), line: 15 });
		assert.equal(method.summary, 'basket.py:11-17 (def total)');
		assert.equal(method.evidence[0]?.startLine, 11);
		const top = await run({ kind: 'enclosingScope', file: file('basket.py'), line: 25 });
		assert.equal(top.summary, `basket.py:1-${SOURCE.split('\n').length - 1} (top level)`);
	});

	test("enclosingScope with scope 'class' reads the class, or is empty without one", async () => {
		const method = await run({ kind: 'enclosingScope', file: file('basket.py'), line: 15, scope: 'class' });
		assert.equal(method.summary, 'basket.py:4-17 (class Basket)');
		const none = await run({ kind: 'enclosingScope', file: file('basket.py'), line: 22, scope: 'class' });
		assert.equal(none.status, 'empty');
		assert.deepEqual(none.evidence, []);
	});

	test('search is literal and skips environments and caches', async () => {
		const result = await run({ kind: 'search', query: 'getLogger(' });
		assert.equal(result.status, 'ok');
		assert.deepEqual(
			result.evidence.map((span) => [path.relative(root, span.file), span.startLine]),
			[['pkg/events.py', 2]],
		);
		assert.equal((await run({ kind: 'search', query: 'no such text' })).status, 'empty');
	});

	test('a search hit on a line longer than the preview is marked as cut', async () => {
		const result = await run({ kind: 'search', query: 'WIDE_MARKER' });
		assert.equal(result.evidence[0]?.cutLastLine, true);
		const narrow = await run({ kind: 'search', query: 'getLogger(' });
		assert.equal(narrow.evidence[0]?.cutLastLine, undefined);
	});

	test('listFiles lists matching files in the summary', async () => {
		const result = await run({ kind: 'listFiles', glob: '**/*.py' });
		assert.equal(result.summary, '2 files match **/*.py: basket.py, pkg/events.py');
		assert.deepEqual(result.evidence, []);
	});

	test('listFiles finds a match past the search cutoff of other files', async () => {
		const big = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-tools-big-'));
		try {
			fs.mkdirSync(path.join(big, 'a'));
			for (let index = 0; index <= LIMITS.searchFiles; index += 1) {
				fs.writeFileSync(path.join(big, 'a', `f${index}.txt`), '');
			}
			fs.mkdirSync(path.join(big, 'z'));
			fs.writeFileSync(path.join(big, 'z', 'README.md'), '# z\n');
			const listing = await createFsTools(big).run(
				{ kind: 'listFiles', glob: '**/README.md' },
				new AbortController().signal,
			);
			assert.equal(listing.summary, '1 file match **/README.md: z/README.md');
			assert.equal(listing.completeness, 'complete');
			const search = await createFsTools(big).run({ kind: 'search', query: '# z' }, new AbortController().signal);
			assert.equal(search.completeness, 'partial');
		} finally {
			fs.rmSync(big, { recursive: true, force: true });
		}
	});

	test('definition and references have no provider', async () => {
		for (const kind of ['definition', 'references'] as const) {
			const result = await run({ kind, file: file('basket.py'), line: 11, symbol: 'total' });
			assert.equal(result.status, 'noProvider');
			assert.equal(result.completeness, 'unknown');
		}
	});

	test('an aborted signal is a cancelled result', async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await tools.run({ kind: 'search', query: 'x' }, controller.signal);
		assert.equal(result.status, 'cancelled');
	});
});

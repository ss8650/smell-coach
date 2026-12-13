import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
	abortStatus,
	boundWindow,
	LIMITS,
	preview,
	rangeLines,
	splitLines,
	symbolColumn,
} from '../../src/investigationTools/bounds';
import { isWithin, relativePath } from '../../src/domain';
import { ABORTED, abortable } from '../../src/pipeline/cancellation';

suite('Investigation tools: bounds', () => {
	const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

	test('splitLines drops the empty line after a final newline', () => {
		assert.deepEqual(splitLines('a\r\nb\n'), ['a', 'b']);
		assert.deepEqual(splitLines(''), ['']);
	});

	test('a window within the bounds is returned whole', () => {
		const shown = boundWindow(numbered(10), 2, 4);
		assert.deepEqual(shown, {
			startLine: 2,
			endLine: 4,
			text: 'line 2\nline 3\nline 4',
			truncated: false,
			cutLastLine: false,
		});
	});

	test('a window is clamped to the file without counting as truncated', () => {
		const shown = boundWindow(numbered(5), 0, 99);
		assert.ok(shown);
		assert.equal(shown.startLine, 1);
		assert.equal(shown.endLine, 5);
		assert.equal(shown.truncated, false);
	});

	test('a range past the end of the file has no window', () => {
		assert.equal(boundWindow(numbered(5), 6, 9), undefined);
		assert.equal(boundWindow(numbered(5), 4, 3), undefined);
	});

	test('long ranges are cut to the line limit, keeping the focus line in view', () => {
		const fromStart = boundWindow(numbered(500), 1, 500);
		assert.ok(fromStart);
		assert.equal(fromStart.startLine, 1);
		assert.equal(fromStart.endLine, LIMITS.readLines);
		assert.equal(fromStart.truncated, true);

		const around = boundWindow(numbered(500), 1, 500, 300);
		assert.ok(around);
		assert.equal(around.endLine - around.startLine + 1, LIMITS.readLines);
		assert.ok(around.startLine <= 300 && 300 <= around.endLine);
	});

	test('wide lines are cut to the character limit', () => {
		const wide = Array.from({ length: 50 }, () => 'x'.repeat(199));
		const shown = boundWindow(wide, 1, 50);
		assert.ok(shown);
		assert.ok(shown.text.length <= LIMITS.readChars);
		assert.equal(shown.endLine, 30);
		assert.equal(shown.truncated, true);

		const single = boundWindow(['y'.repeat(LIMITS.readChars + 10)], 1, 1);
		assert.ok(single);
		assert.equal(single.text.length, LIMITS.readChars);
		assert.equal(single.truncated, true);
		assert.equal(single.cutLastLine, true);
		assert.equal(shown.cutLastLine, false);
	});

	test('symbolColumn finds the whole identifier, not a substring', () => {
		assert.equal(symbolColumn('    total = subtotal + total', 'total'), 4);
		assert.equal(symbolColumn('x = subtotal', 'total'), undefined);
		assert.equal(symbolColumn('def greet(name):', 'greet'), 4);
	});

	test('symbolColumn addresses a dotted name by its last part', () => {
		assert.equal(symbolColumn('        return self.total(prices)', 'self.total'), 20);
	});

	test('symbolColumn counts UTF-16 code units, as VS Code positions do', () => {
		// "𝒳" is outside the BMP: two UTF-16 code units.
		assert.equal(symbolColumn('s = "𝒳"; normalize(s)', 'normalize'), 10);
		assert.equal(symbolColumn('café = 1', 'café'), 0);
	});

	test('symbolColumn rejects an empty symbol', () => {
		assert.equal(symbolColumn('a = 1', ''), undefined);
		assert.equal(symbolColumn('a = 1', '  '), undefined);
	});

	test('isWithin keeps to the folder', () => {
		const folder = path.resolve('/work/project');
		assert.ok(isWithin(folder, path.join(folder, 'src', 'a.py')));
		assert.ok(isWithin(folder, folder));
		assert.ok(!isWithin(folder, path.join(folder, '..', 'other', 'a.py')));
		assert.ok(!isWithin(folder, path.resolve('/work/project-other/a.py')));
		assert.ok(!isWithin(folder, path.resolve('/elsewhere/a.py')));
		// A name starting with two dots is an ordinary child.
		assert.ok(isWithin(folder, path.join(folder, '..pkg', 'a.py')));
		assert.equal(relativePath(folder, path.join(folder, '..pkg', 'a.py')), '..pkg/a.py');
	});

	test('rangeLines makes zero-based ranges one-based and inclusive', () => {
		assert.deepEqual(rangeLines({ line: 3 }, { line: 8, character: 12 }), { startLine: 4, endLine: 9 });
		// Ending at column 0 stops before that line.
		assert.deepEqual(rangeLines({ line: 3 }, { line: 8, character: 0 }), { startLine: 4, endLine: 8 });
		assert.deepEqual(rangeLines({ line: 3 }, { line: 3, character: 0 }), { startLine: 4, endLine: 4 });
	});

	test('preview cuts long lines', () => {
		assert.equal(preview('a'.repeat(500)).length, LIMITS.previewChars);
		assert.equal(preview('short'), 'short');
	});

	test('abortStatus tells a timeout from a cancellation', () => {
		const cancelled = new AbortController();
		cancelled.abort();
		assert.equal(abortStatus(cancelled.signal), 'cancelled');
		const timedOut = new AbortController();
		timedOut.abort(new DOMException('late', 'TimeoutError'));
		assert.equal(abortStatus(timedOut.signal), 'timeout');
	});

	test('abortable stops waiting when the signal aborts', async () => {
		const controller = new AbortController();
		const never = new Promise<number>(() => undefined);
		const waiting = abortable(never, controller.signal);
		controller.abort();
		assert.equal(await waiting, ABORTED);
		assert.equal(await abortable(Promise.resolve(4), new AbortController().signal), 4);
		assert.equal(await abortable(Promise.resolve(4), AbortSignal.abort()), ABORTED);
	});
});

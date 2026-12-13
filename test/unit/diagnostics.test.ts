import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Finding } from '../../src/domain';
import { SAMPLE_SMELL_TYPES, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { editorRange, trackRange, planDiagnostics, signature, SuppressedPaths } from '../../src/diagnostics/plan';

const folder = path.resolve('/work/project');
const samples = sampleFindings(folder);
const byId = (id: string): Finding => {
	const found = samples.find((f) => f.id === id);
	assert.ok(found, id);
	return found;
};

suite('diagnostics plan', () => {
	test('only needs-judgement findings get a diagnostic', () => {
		const planned = planDiagnostics(samples);
		const ids = [...planned.values()].flat().map((spec) => spec.finding.id);
		// sample-5 has a safe analyzer fix, so the analyzer's own extension underlines it.
		assert.deepEqual(ids.sort(), ['sample-1', 'sample-2', 'sample-3', 'sample-4']);
		assert.equal(planned.get(path.join(folder, 'complexity.py'))?.length, 1);
	});

	test('"sometimes" fixable findings need judgement, safe ones do not', () => {
		const sometimes = { ...byId('sample-2'), analyzerFix: 'unknown' as const };
		const always = { ...sometimes, smellType: { ...SAMPLE_SMELL_TYPES.T201, fixability: 'always' as const } };
		assert.equal(planDiagnostics([sometimes]).size, 1);
		assert.equal(planDiagnostics([always]).size, 0);
	});

	test('groups by file in source order, with the message and smell type code', () => {
		const [first, second] = [byId('sample-1'), byId('sample-2')];
		const specs = planDiagnostics([second, first]).get(first.file);
		assert.deepEqual(
			specs?.map((spec) => [spec.finding.id, spec.message, spec.code]),
			[
				['sample-1', '`print` found', 'T201'],
				['sample-2', '`print` found', 'T201'],
			],
		);
	});

	test('converts one-based analyzer positions to zero-based editor ranges', () => {
		assert.deepEqual(editorRange(byId('sample-1')), {
			startLine: 4,
			startCharacter: 4,
			endLine: 4,
			endCharacter: 9,
		});
		const backwards = {
			...byId('sample-1'),
			range: { start: { line: 3, column: 7 }, end: { line: 2, column: 1 } },
		};
		assert.deepEqual(editorRange(backwards), { startLine: 2, startCharacter: 6, endLine: 2, endCharacter: 6 });
	});

	test('skips suppressed files', () => {
		const removed = path.join(folder, 'print_usage.py');
		const planned = planDiagnostics(samples, (file) => file === removed);
		assert.equal(planned.has(removed), false);
		assert.equal(planned.size, 2);
	});

	test('the signature changes only when the diagnostics would', () => {
		const file = byId('sample-1').file;
		const before = signature(planDiagnostics(samples).get(file) ?? []);
		const renamed = samples.map((f) => ({ ...f, id: `${f.id}-again` }));
		assert.equal(signature(planDiagnostics(renamed).get(file) ?? []), before);
		const moved = samples.map((f) =>
			f.id === 'sample-1' ? { ...f, range: { ...f.range, start: { line: 6, column: 5 } } } : f,
		);
		assert.notEqual(signature(planDiagnostics(moved).get(file) ?? []), before);
	});

	test('tracks each finding through edits without confusing identical messages', () => {
		const first = editorRange(byId('sample-1'));
		const second = editorRange(byId('sample-2'));
		const insertion = { range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0 }, text: '\n'.repeat(4) };
		assert.deepEqual(trackRange(first, [insertion]), second);
		assert.equal(trackRange(second, [insertion]).startLine, 12);
		const deletion = { range: { startLine: 0, startCharacter: 0, endLine: 4, endCharacter: 0 }, text: '' };
		assert.deepEqual(trackRange(trackRange(first, [insertion]), [deletion]), first);
	});

	test('tracks same-line and multiline changes in one document event', () => {
		const range = { startLine: 3, startCharacter: 4, endLine: 3, endCharacter: 9 };
		const changes = [
			{ range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0 }, text: '\r\n' },
			{ range: { startLine: 3, startCharacter: 0, endLine: 3, endCharacter: 2 }, text: 'hello' },
		];
		assert.deepEqual(trackRange(range, changes), { startLine: 4, startCharacter: 7, endLine: 4, endCharacter: 12 });
		assert.deepEqual(trackRange(range, [...changes].reverse()), trackRange(range, changes));
	});

	test('keeps ranges valid after overlapping deletion and ignores later edits', () => {
		const range = editorRange(byId('sample-1'));
		assert.deepEqual(trackRange(range, [{ range, text: '' }]), { ...range, endCharacter: range.startCharacter });
		assert.deepEqual(trackRange(range, [{ range: editorRange(byId('sample-2')), text: 'changed' }]), range);
	});
});

suite('suppressed paths', () => {
	const sub = path.join(folder, 'pkg');
	const file = path.join(sub, 'mod.py');

	test('a deleted folder suppresses its files until something is created there', () => {
		const suppressed = new SuppressedPaths();
		suppressed.add(sub);
		assert.equal(suppressed.has(file), true);
		assert.equal(suppressed.has(path.join(folder, 'other.py')), false);
		assert.equal(suppressed.restore(path.join(folder, 'other.py')), false);
		assert.equal(suppressed.restore(file), true);
		assert.equal(suppressed.has(file), false);
		assert.equal(suppressed.has(path.join(sub, 'missing.py')), true);
		suppressed.add(sub);
		assert.equal(suppressed.has(file), true);
	});

	test('a re-added folder lifts suppressions under it', () => {
		const suppressed = new SuppressedPaths();
		suppressed.add(file);
		assert.equal(suppressed.restore(folder), true);
		assert.equal(suppressed.has(file), false);
	});
});

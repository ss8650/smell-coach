import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
	fixability,
	fixabilityDescription,
	fixabilityLabel,
	needsJudgement,
	relativePath,
	type Finding,
} from '../../src/domain';
import { SAMPLE_SMELL_TYPES, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';

const folder = path.resolve('/work/project');
const finding = (overrides: Partial<Finding>): Finding => ({ ...sampleFindings(folder)[0], ...overrides });

suite('fixability', () => {
	test('only a safe analyzer fix counts as the analyzer fixing it', () => {
		assert.equal(fixability(finding({ analyzerFix: 'safe' })), 'canFix');
		assert.equal(fixability(finding({ analyzerFix: 'unsafe' })), 'needsJudgement');
		assert.equal(fixability(finding({ analyzerFix: 'none' })), 'needsJudgement');
		assert.equal(needsJudgement(finding({ analyzerFix: 'unsafe' })), true);
	});

	test('falls back to the smell type when the finding does not say', () => {
		const unknown = (fix: 'never' | 'sometimes' | 'always') =>
			finding({ analyzerFix: 'unknown', smellType: { ...SAMPLE_SMELL_TYPES.T201, fixability: fix } });
		assert.equal(fixability(unknown('always')), 'canFix');
		assert.equal(fixability(unknown('sometimes')), 'sometimes');
		assert.equal(fixability(unknown('never')), 'needsJudgement');
		assert.equal(needsJudgement(unknown('sometimes')), true);
	});

	test('labels', () => {
		assert.equal(fixabilityDescription(finding({ analyzerFix: 'safe' })), 'Ruff can fix');
		assert.equal(fixabilityDescription(finding({ analyzerFix: 'none' })), undefined);
		assert.equal(
			fixabilityLabel(finding({ analyzerFix: 'unsafe' })),
			"Ruff can't safely fix this, so it needs your judgement.",
		);
	});
});

suite('relativePath', () => {
	test('is relative with forward slashes', () => {
		assert.equal(relativePath(folder, path.join(folder, 'pkg', 'app.py')), 'pkg/app.py');
	});

	test('keeps files outside the folder absolute', () => {
		const outside = path.resolve('/elsewhere/app.py');
		assert.equal(relativePath(folder, outside), outside.split(path.sep).join('/'));
	});
});

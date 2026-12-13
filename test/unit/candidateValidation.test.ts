// Candidate validation with the real tools: the fixture's Ruff 0.17.6
// (`npm run fixture`) and Python. Each test copies purpose-built sources from
// test/fixtures/scenarios/validation into its own temporary workspace.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { canReview } from '../../src/application/validation';
import type { CandidateValidationRequest, CandidateValidator, CheckResult, SnapshotService } from '../../src/domain';
import { createRuffAdapter, RuffCli } from '../../src/ruff';
import { runProcess, type RunProcess } from '../../src/process';
import { RuffCandidateValidator, type RuffCandidateValidatorOptions } from '../../src/ruff/validation';
import { SourceSnapshots, contentHash } from '../../src/snapshots';
import { pythonWorkspace } from '../shared/python';

const root = path.resolve(__dirname, '../../..');
const fixtures = path.join(root, 'test/fixtures/scenarios/validation');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');
const RUFF = path.join(
	root,
	'test/fixtures/workspace/.venv',
	process.platform === 'win32' ? 'Scripts/ruff.exe' : 'bin/ruff',
);

// A workspace with report.py (selected T201, unrelated PLR6301) and summary.py,
// analysed by the real adapter, plus a validator over its shared snapshots.
async function scenario(options: Partial<RuffCandidateValidatorOptions> = {}) {
	const workspace = await pythonWorkspace({ 'report.py': fixture('report.py'), 'summary.py': fixture('summary.py') });
	const cli = new RuffCli(() => Promise.resolve(RUFF));
	const snapshots = new SourceSnapshots();
	const adapter = createRuffAdapter(cli, snapshots);
	const raw = await adapter.run({ workspaceFolder: workspace.root, target: { kind: 'folder' }, options: {} });
	const baseline = adapter.translate(raw).findings;
	const finding = baseline.find((item) => item.smellType.code === 'T201');
	assert.ok(finding, 'the fixture reports T201');
	const files = [workspace.file('report.py'), workspace.file('summary.py')];
	const dependencies = await snapshots.capture(files);
	const saved = await Promise.all(files.map((file) => readFile(file)));
	// Candidate contents by workspace file name, from fixture file names.
	const request = (edits: Record<string, string>): CandidateValidationRequest => ({
		options: {},
		analyzerVersion: raw.analyzerVersion,
		dependencies,
		baseline,
		change: {
			finding,
			reason: 'Fixture candidate.',
			uncertainty: '',
			evidence: [],
			provenance: {
				strategy: 'codeDirected',
				recipe: 'fixture',
				recipeVersion: 1,
				model: 'fixture',
				modelSteps: 0,
				promptVersion: 'fixture',
			},
			edits: Object.entries(edits).map(([name, source]) => ({
				file: workspace.file(name),
				originalHash: contentHash(readFileSync(workspace.file(name), 'utf8')),
				replacement: fixture(source),
				checks: [],
			})),
		},
	});
	// Through the shared port only, as the application sees it.
	const validator: CandidateValidator = new RuffCandidateValidator({ snapshots, cli, ...options });
	return {
		workspace,
		snapshots,
		cli,
		finding,
		request,
		validator,
		assertUnchanged: async () => {
			assert.deepEqual(await Promise.all(files.map((file) => readFile(file))), saved);
		},
		dispose: async () => {
			snapshots.dispose();
			await workspace.dispose();
		},
	};
}

const check = (checks: readonly CheckResult[], id: string): CheckResult => {
	const found = checks.find((item) => item.id === id);
	assert.ok(found, `check ${id} is reported`);
	return found;
};
const statuses = (checks: readonly CheckResult[]) => Object.fromEntries(checks.map((item) => [item.id, item.status]));
const never = new AbortController().signal;

suite('Candidate validation', function () {
	this.timeout(30_000);

	suiteSetup(() => {
		if (!existsSync(RUFF)) throw new Error(`Missing ${RUFF}. Run \`npm run fixture\` first.`);
	});

	test('a candidate removing the selected finding passes; unrelated existing findings remain', async () => {
		const s = await scenario();
		try {
			const result = await s.validator.validate(s.request({ 'report.py': 'report.fixed.py' }), never);
			assert.equal(result.status, 'passed', JSON.stringify(result.checks));
			assert.equal(canReview(result), true);
			assert.equal(result.scope, 'completeCandidate');
			assert.deepEqual(statuses(result.checks), {
				syntax: 'passed',
				selectedFindingRemoved: 'passed',
				noNewSelectedSmell: 'passed',
			});
			assert.ok(result.checks.every((item) => item.required));
			assert.match(check(result.checks, 'noNewSelectedSmell').detail ?? '', /1 existing unrelated finding remains/);
			assert.deepEqual(
				result.candidateFindings.map((item) => [path.basename(item.file), item.smellType.code]),
				[['report.py', 'PLR6301']],
			);
			// The original's findings, the complete baseline for review.
			assert.deepEqual(
				result.originalFindings?.map((entry) => [
					path.basename(entry.file),
					entry.findings.map((item) => item.smellType.code).sort(),
				]),
				[['report.py', ['PLR6301', 'T201']]],
			);
			await s.assertUnchanged();
		} finally {
			await s.dispose();
		}
	});

	test('a replacement that lost its indentation fails the syntax check and blocks the rest', async () => {
		const s = await scenario();
		try {
			const result = await s.validator.validate(s.request({ 'report.py': 'report.unindented.py' }), never);
			assert.equal(result.status, 'failed');
			assert.equal(canReview(result), false);
			assert.deepEqual(statuses(result.checks), {
				syntax: 'failed',
				selectedFindingRemoved: 'notRun',
				noNewSelectedSmell: 'notRun',
			});
			assert.match(check(result.checks, 'syntax').detail ?? '', /^report\.py line 8: expected an indented block/);
			await s.assertUnchanged();
		} finally {
			await s.dispose();
		}
	});

	test('across a multi-file candidate, a new finding of the selected smell type fails', async () => {
		const s = await scenario();
		try {
			const result = await s.validator.validate(
				s.request({ 'report.py': 'report.fixed.py', 'summary.py': 'summary.printing.py' }),
				never,
			);
			assert.equal(result.status, 'failed');
			assert.equal(check(result.checks, 'selectedFindingRemoved').status, 'passed');
			assert.equal(check(result.checks, 'noNewSelectedSmell').status, 'failed');
			assert.match(check(result.checks, 'noNewSelectedSmell').detail ?? '', /New T201 findings: summary\.py line 2/);
			await s.assertUnchanged();
		} finally {
			await s.dispose();
		}
	});

	test('a candidate that leaves the selected finding fails, though it adds nothing new', async () => {
		const s = await scenario();
		try {
			// Edits only the other file; the selected file is still checked.
			const result = await s.validator.validate(s.request({ 'summary.py': 'summary.py' }), never);
			assert.equal(result.status, 'failed');
			assert.equal(check(result.checks, 'selectedFindingRemoved').status, 'failed');
			assert.match(check(result.checks, 'selectedFindingRemoved').detail ?? '', /still reports the selected T201/);
			assert.equal(check(result.checks, 'noNewSelectedSmell').status, 'passed');
		} finally {
			await s.dispose();
		}
	});

	test('missing tools, failed runs and invalid output are not run, never passed', async () => {
		const ruffAnswering =
			(answer: { exitCode: number; stdout: string; stderr: string }): RunProcess =>
			(executable, args, options) =>
				executable === RUFF ? Promise.resolve(answer) : runProcess(executable, args, options);
		const cases: [string, Partial<RuffCandidateValidatorOptions>, string, RegExp][] = [
			[
				'Python missing',
				{ findPython: () => Promise.resolve('/nonexistent/python3') },
				'syntax',
				/Python isn't available/,
			],
			['Ruff missing', { cli: new RuffCli() }, 'selectedFindingRemoved', /Ruff isn't installed/],
			[
				'Ruff process error',
				{ run: ruffAnswering({ exitCode: 2, stdout: '', stderr: 'ruff failed\nCause: boom' }) },
				'selectedFindingRemoved',
				/Ruff failed: boom/,
			],
			[
				'Ruff invalid output',
				{ run: ruffAnswering({ exitCode: 1, stdout: 'not json', stderr: '' }) },
				'noNewSelectedSmell',
				/couldn't read its output/,
			],
		];
		for (const [name, options, id, detail] of cases) {
			const s = await scenario(options);
			try {
				const result = await s.validator.validate(s.request({ 'report.py': 'report.fixed.py' }), never);
				assert.equal(result.status, 'failed', name);
				assert.equal(canReview(result), false, name);
				assert.equal(check(result.checks, id).status, 'notRun', name);
				assert.match(check(result.checks, id).detail ?? '', detail, JSON.stringify(result.checks));
				await s.assertUnchanged();
			} finally {
				await s.dispose();
			}
		}
	});

	test('cancellation while Ruff runs is cancelled, not reviewable, and writes nothing', async () => {
		const controller = new AbortController();
		const s = await scenario({
			run: (executable, args, options) => {
				if (executable === RUFF) controller.abort();
				return runProcess(executable, args, options);
			},
		});
		try {
			const result = await s.validator.validate(s.request({ 'report.py': 'report.fixed.py' }), controller.signal);
			assert.equal(result.status, 'cancelled');
			assert.equal(canReview(result), false);
			assert.equal(check(result.checks, 'syntax').status, 'passed');
			assert.match(check(result.checks, 'selectedFindingRemoved').detail ?? '', /cancelled/);
			await s.assertUnchanged();
		} finally {
			await s.dispose();
		}
		// Cancelled while the final freshness check reads the sources: every
		// check has passed, yet the result must not be reviewable.
		const late = new AbortController();
		const t = await scenario();
		try {
			let reads = 0;
			const snapshots: SnapshotService = {
				onDidInvalidate: t.snapshots.onDidInvalidate,
				capture: (files) => t.snapshots.capture(files),
				isCurrent: async (set) => {
					if (++reads === 2) late.abort();
					return t.snapshots.isCurrent(set);
				},
				dispose: () => undefined,
			};
			const validator = new RuffCandidateValidator({ snapshots, cli: t.cli });
			const result = await validator.validate(t.request({ 'report.py': 'report.fixed.py' }), late.signal);
			assert.equal(reads, 2);
			assert.equal(result.status, 'cancelled');
			assert.equal(canReview(result), false);
			await t.assertUnchanged();
		} finally {
			await t.dispose();
		}
	});

	test('stale snapshots, before or during checking, discard every result', async () => {
		const before = await scenario();
		try {
			await writeFile(before.workspace.file('report.py'), fixture('report.fixed.py'));
			const result = await before.validator.validate(before.request({ 'report.py': 'report.fixed.py' }), never);
			assert.equal(result.status, 'failed');
			assert.deepEqual(new Set(Object.values(statuses(result.checks))), new Set(['notRun']));
		} finally {
			await before.dispose();
		}
		let changed = false;
		const during: Awaited<ReturnType<typeof scenario>> = await scenario({
			run: async (executable, args, options) => {
				const output = await runProcess(executable, args, options);
				if (executable === RUFF && !changed) {
					changed = true;
					await writeFile(during.workspace.file('summary.py'), '# changed during checking\n');
				}
				return output;
			},
		});
		try {
			const result = await during.validator.validate(during.request({ 'report.py': 'report.fixed.py' }), never);
			assert.equal(result.status, 'failed');
			assert.deepEqual(new Set(Object.values(statuses(result.checks))), new Set(['notRun']));
			assert.match(check(result.checks, 'syntax').detail ?? '', /changed while checking/);
			assert.deepEqual(result.candidateFindings, []);
		} finally {
			await during.dispose();
		}
	});
});

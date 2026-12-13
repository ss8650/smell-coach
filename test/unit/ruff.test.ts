// The Ruff adapter without VS Code, on output recorded from Ruff 0.17.6 on the
// fixture workspace (test/fixtures/ruff-0.17.6, paths rewritten to /work/project).
import * as assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { AnalyzerError, fixability, type AnalysisRequest, type Finding } from '../../src/domain';
import { SourceSnapshots } from '../../src/snapshots';
import { createRuffAdapter, DEMO_SMELL_TYPES, PREVIEW_NOTE, RUFF_MISSING_MESSAGE, RuffCli } from '../../src/ruff';
import { findRuff, parseRule, selectSmellTypes } from '../../src/ruff/cli';
import type { ProcessResult, RunProcess } from '../../src/process';
import { compareFindingGroups, groupKey } from '../../src/ruff/recognise';
import { toSmellType } from '../../src/ruff/smellTypes';
import { analyzerFix, translateRuff, type RuffRawAnalysis } from '../../src/ruff/translate';

const recordings = path.resolve(__dirname, '../../../test/fixtures/ruff-0.17.6');
const recorded = (name: string) => readFileSync(path.join(recordings, name), 'utf8');
const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: '' });

const folder = path.resolve('/work/project');
const RUFF = path.join(folder, '.venv', 'bin', 'ruff');
const file = (name: string) => path.join(folder, name);
const workspaceRequest: AnalysisRequest = { workspaceFolder: folder, target: { kind: 'folder' }, options: {} };

// `ruff rule` as Ruff 0.17.6 answers it: recorded where we have it, otherwise
// a stable rule (true of every other demo code and of PLR5501 in 0.17.6).
function ruleOutput(code: string): ProcessResult {
	try {
		return ok(recorded(`rule-${code}.json`));
	} catch {
		if (code === 'XYZ999') {
			return { exitCode: 2, stdout: '', stderr: recorded('rule-XYZ999.stderr') };
		}
		return ok(
			JSON.stringify({
				name: `rule-${code}`,
				code,
				fix_availability: code === 'PLR5501' ? 'Sometimes' : 'None',
				status: { Stable: {} },
				explanation: `## What it does\n${code}`,
			}),
		);
	}
}

interface Call {
	readonly args: readonly string[];
	readonly cwd: string;
}

// A RunProcess answering from recordings, which records every call.
function recordedRuff(
	options: { rule?: (code: string) => ProcessResult; check?: ProcessResult; shown?: ProcessResult } = {},
) {
	const calls: Call[] = [];
	const exec: RunProcess = (_executable, args, { cwd }) => {
		calls.push({ args, cwd });
		if (args[0] === '--version') {
			return Promise.resolve(ok(recorded('version.txt')));
		}
		if (args[0] === 'rule') {
			return Promise.resolve((options.rule ?? ruleOutput)(args[1]));
		}
		if (args.includes('--show-files')) {
			return Promise.resolve(options.shown ?? ok(recorded('show-files.txt')));
		}
		return Promise.resolve(options.check ?? { exitCode: 1, stdout: recorded('check-workspace.json'), stderr: '' });
	};
	const cli = new RuffCli(() => Promise.resolve(RUFF), exec);
	return {
		calls,
		cli,
		adapter: createRuffAdapter(
			cli,
			new SourceSnapshots(() => Promise.resolve({ content: 'recorded', saved: Buffer.from('recorded'), dirty: false })),
		),
	};
}

const checkCall = (calls: readonly Call[]) =>
	calls.find((call) => call.args[0] === 'check' && !call.args.includes('--show-files'));

suite('Ruff rule lookups', () => {
	test('read the status from `ruff rule`', () => {
		const status = (code: string) => {
			const rule = parseRule(code, ok(recorded(`rule-${code}.json`)));
			return rule.kind === 'rule' ? rule.status : rule.kind;
		};
		assert.equal(status('T201'), 'Stable');
		assert.equal(status('C901'), 'Stable');
		assert.equal(status('PLR6301'), 'Preview');
		assert.equal(status('PLR0914'), 'Preview');
		assert.equal(status('ANN101'), 'Removed');
	});

	test("an unknown code keeps Ruff's tip", () => {
		const rule = parseRule('XYZ999', { exitCode: 2, stdout: '', stderr: recorded('rule-XYZ999.stderr') });
		assert.deepEqual(rule, {
			kind: 'unknown',
			reason: "isn't a rule of the project's Ruff. Ruff's tip: a similar value exists: 'E999'.",
		});
	});

	test('preview mode follows the selected rules, never a hard-coded list', () => {
		const lookup = (code: string) => parseRule(code, ruleOutput(code));
		const withPreview = selectSmellTypes([], lookup);
		assert.equal(withPreview.preview, true);
		assert.deepEqual(
			withPreview.smellTypes.map((type) => type.code),
			DEMO_SMELL_TYPES.map((entry) => entry.code),
		);

		// The same table against a Ruff where every rule is stable.
		const stable = selectSmellTypes([], (code) =>
			parseRule(code, ok(JSON.stringify({ code, name: code, status: { Stable: {} } }))),
		);
		assert.equal(stable.preview, false);
	});

	test('unknown, removed and malformed codes are skipped with a reason', () => {
		const lookup = (code: string) => parseRule(code, ruleOutput(code));
		const selection = selectSmellTypes(['XYZ999', 'ANN101', 'T201', 'PLR5501', 'plr0914', 'PLR5501'], lookup);
		assert.deepEqual(
			selection.skipped.map((skip) => [skip.code, skip.reason]),
			[
				['XYZ999', "isn't a rule of the project's Ruff. Ruff's tip: a similar value exists: 'E999'."],
				['ANN101', "is removed in the project's Ruff and can't be selected."],
				['plr0914', "isn't a Ruff rule code. Use a code such as PLR0914; prefixes and rule names aren't accepted."],
			],
		);
		// T201 is already in the table; PLR5501 is listed once.
		const extra = selection.smellTypes.slice(DEMO_SMELL_TYPES.length);
		assert.deepEqual(extra, [
			{
				analyzer: 'ruff',
				analyzerName: 'Ruff',
				code: 'PLR5501',
				name: 'rule-PLR5501',
				fixability: 'sometimes',
				suggestions: 'notEvaluated',
			},
		]);
	});

	test('a demo code the installed Ruff lacks is skipped, not fatal', () => {
		const selection = selectSmellTypes([], (code) =>
			code === 'PLR6301'
				? { kind: 'unknown', reason: "isn't a rule of the project's Ruff." }
				: parseRule(code, ruleOutput(code)),
		);
		assert.deepEqual(
			selection.skipped.map((skip) => skip.code),
			['PLR6301'],
		);
		assert.ok(!selection.smellTypes.some((type) => type.code === 'PLR6301'));
	});
});

suite('Ruff run', () => {
	test('file rescans only target files discovered from the workspace root', async () => {
		const { calls, adapter } = recordedRuff({ check: ok('[]') });
		const raw = await adapter.run({
			...workspaceRequest,
			target: { kind: 'files', files: [file('ignored.py'), file('print_usage.py')] },
		});
		assert.deepEqual(calls.find((call) => call.args.includes('--show-files'))?.args.slice(-2), ['--', '.']);
		assert.deepEqual(checkCall(calls)?.args.slice(-2), ['--', file('print_usage.py')]);
		assert.ok(!checkCall(calls)?.args.includes(file('ignored.py')));
		assert.deepEqual(raw.analysedFiles, [file('print_usage.py')]);
	});

	test('an ignored file produces no findings and is not passed to check', async () => {
		const { calls, adapter } = recordedRuff();
		const raw = await adapter.run({ ...workspaceRequest, target: { kind: 'files', files: [file('ignored.py')] } });
		assert.equal(checkCall(calls), undefined);
		assert.deepEqual(adapter.translate(raw).analysedFiles, []);
		assert.deepEqual(adapter.translate(raw).findings, []);
	});

	test('failed workspace discovery cannot be treated as an empty file selection', async () => {
		const { adapter } = recordedRuff({ shown: { exitCode: 2, stdout: '', stderr: 'discovery failed' } });
		await assert.rejects(
			adapter.run({ ...workspaceRequest, target: { kind: 'files', files: [file('print_usage.py')] } }),
			{ kind: 'analyzerFailed', message: 'Ruff failed: discovery failed' },
		);
	});

	test('adds --preview because PLR6301 and PLR0914 need it, and notes it', async () => {
		const { calls, adapter } = recordedRuff();
		const raw = await adapter.run(workspaceRequest);
		const check = checkCall(calls);
		assert.ok(check);
		assert.equal(check.cwd, folder);
		assert.deepEqual(check.args, [
			'check',
			'--isolated',
			'--no-cache',
			'--force-exclude',
			'--extend-exclude',
			'*.ipynb',
			'--preview',
			'--select',
			'T201,PLR6301,C901,PLR0911,PLR0912,PLR0913,PLR0914,PLR0915',
			'--output-format',
			'json',
			'--',
			file('complexity.py'),
			file('no_self_use.py'),
			file('print_usage.py'),
			file('syntax_error.py'),
		]);
		assert.equal(raw.analysisNote, PREVIEW_NOTE);
		assert.equal(raw.analyzerVersion, '0.17.6');
		const { findings } = adapter.translate(raw);
		assert.ok(findings.every((finding) => finding.analysisNote === PREVIEW_NOTE));
		assert.ok(findings.some((finding) => finding.smellType.code === 'PLR6301'));
	});

	test('notebooks are never analysed, in folder scans or on save', async () => {
		const { calls, adapter } = recordedRuff();
		await adapter.run(workspaceRequest);
		const checks = calls.filter((call) => call.args[0] === 'check');
		assert.equal(checks.length, 2);
		for (const check of checks) {
			assert.ok(check.args.includes('--force-exclude'));
			const at = check.args.indexOf('--extend-exclude');
			assert.equal(check.args[at + 1], '*.ipynb');
		}
	});

	test('no --preview and no note when every selected rule is stable', async () => {
		const { calls, adapter } = recordedRuff({
			rule: (code) => ok(JSON.stringify({ code, name: code, status: { Stable: {} } })),
		});
		const raw = await adapter.run(workspaceRequest);
		assert.ok(!checkCall(calls)?.args.includes('--preview'));
		assert.equal(raw.analysisNote, undefined);
		assert.ok(adapter.translate(raw).findings.every((finding) => !('analysisNote' in finding)));
	});

	test('rule lookups are cached per Ruff version', async () => {
		const { calls, adapter } = recordedRuff();
		await adapter.run(workspaceRequest);
		await adapter.run({ ...workspaceRequest, target: { kind: 'files', files: [file('print_usage.py')] } });
		const lookups = calls.filter((call) => call.args[0] === 'rule');
		assert.equal(lookups.length, DEMO_SMELL_TYPES.length);
		assert.deepEqual(checkCall(calls.slice(-2))?.args.slice(-2), ['--', file('print_usage.py')]);
	});

	test('valid extras join the smell types; unknown ones are skipped', async () => {
		const { adapter } = recordedRuff();
		const options = { extraSmellTypes: ['PLR5501', 'XYZ999'] };
		const raw = await adapter.run({ ...workspaceRequest, options });
		assert.ok(raw.smellTypes.includes('PLR5501'));
		assert.deepEqual(
			adapter.translate(raw).skippedSmellTypes.map((skip) => skip.code),
			['XYZ999'],
		);
		assert.deepEqual(
			adapter.smellTypes(options).map((type) => type.code),
			[...DEMO_SMELL_TYPES.map((entry) => entry.code), 'PLR5501'],
		);
	});

	test('a changed saved baseline cannot be published as an analyzed snapshot', async () => {
		const { cli } = recordedRuff();
		const snapshots = new SourceSnapshots(() =>
			Promise.resolve({ content: 'before', saved: Buffer.from('before'), dirty: false }),
		);
		const adapter = createRuffAdapter(cli, {
			onDidInvalidate: snapshots.onDidInvalidate,
			capture: async (files) => {
				const captured = await snapshots.capture(files);
				snapshots.invalidate(files[0]);
				return captured;
			},
			isCurrent: (snapshot) => snapshots.isCurrent(snapshot),
			dispose: () => {
				snapshots.dispose();
			},
		});
		await assert.rejects(adapter.run(workspaceRequest), /saved sources changed during analysis/);
		snapshots.dispose();
	});

	test('a long file list is split into command lines within the budget, and the findings are joined', async () => {
		const all = JSON.parse(recorded('check-workspace.json')) as { filename: string }[];
		const calls: Call[] = [];
		const exec: RunProcess = (_executable, args, { cwd }) => {
			calls.push({ args, cwd });
			if (args[0] === '--version') return Promise.resolve(ok(recorded('version.txt')));
			if (args[0] === 'rule') return Promise.resolve(ruleOutput(args[1]));
			if (args.includes('--show-files')) return Promise.resolve(ok(recorded('show-files.txt')));
			// Answers only for the files named on this command line.
			const named = all.filter((entry) => args.includes(entry.filename));
			return Promise.resolve({ exitCode: named.length > 0 ? 1 : 0, stdout: JSON.stringify(named), stderr: '' });
		};
		const snapshots = new SourceSnapshots(() =>
			Promise.resolve({ content: 'recorded', saved: Buffer.from('recorded'), dirty: false }),
		);
		const cli = new RuffCli(() => Promise.resolve(RUFF), exec);
		const whole = recordedRuff();
		const unbatched = await whole.adapter.run(workspaceRequest);
		const single = checkCall(whole.calls)?.args ?? [];
		// Room for the fixed arguments and one file name, not two.
		const files = single.slice(-4);
		const budget = [RUFF, ...single.slice(0, -4)].join(' ').length + 2 + Math.max(...files.map((f) => f.length));
		const adapter = createRuffAdapter(cli, snapshots, { maxCommandChars: budget });
		const raw = await adapter.run(workspaceRequest);
		const checks = calls.filter((call) => call.args[0] === 'check' && !call.args.includes('--show-files'));
		assert.equal(checks.length, 4);
		for (const call of checks) assert.ok([RUFF, ...call.args].join(' ').length <= budget);
		const ids = (findings: readonly { id: string }[]) => findings.map((entry) => entry.id).sort();
		assert.deepEqual(ids(adapter.translate(raw).findings), ids(whole.adapter.translate(unbatched).findings));
		assert.equal(raw.savedSnapshots?.files.length, 4);
		snapshots.dispose();
	});

	test('no project Ruff is analyzerMissing', async () => {
		const empty = mkdtempSync(path.join(tmpdir(), 'smell-coach-'));
		try {
			await assert.rejects(findRuff(empty), (error: unknown) => {
				assert.ok(error instanceof AnalyzerError);
				assert.equal(error.kind, 'analyzerMissing');
				assert.equal(error.message, RUFF_MISSING_MESSAGE);
				return true;
			});
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});

	test('a Ruff that cannot be started is analyzerMissing', async () => {
		const exec: RunProcess = () => Promise.reject(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
		const adapter = createRuffAdapter(new RuffCli(() => Promise.resolve(RUFF), exec));
		await assert.rejects(adapter.run(workspaceRequest), { kind: 'analyzerMissing' });
	});

	test('a Ruff that does not finish, or has no readable version, is "Ruff failed"', async () => {
		const timedOut: RunProcess = () => Promise.reject(new Error('timed out after 30000 ms'));
		await assert.rejects(createRuffAdapter(new RuffCli(() => Promise.resolve(RUFF), timedOut)).run(workspaceRequest), {
			kind: 'analyzerFailed',
			message: "Ruff failed: it didn't finish: timed out after 30000 ms",
		});
		const noVersion: RunProcess = () => Promise.resolve({ exitCode: 0, stdout: 'garbage', stderr: '' });
		await assert.rejects(createRuffAdapter(new RuffCli(() => Promise.resolve(RUFF), noVersion)).run(workspaceRequest), {
			kind: 'analyzerFailed',
			message: "Ruff failed: couldn't read its version.",
		});
	});
});

suite('Ruff translate', () => {
	const translated = async () => {
		const { adapter } = recordedRuff();
		return adapter.translate(await adapter.run(workspaceRequest));
	};

	test('turns recorded output into findings', async () => {
		const { findings, analysedFiles } = await translated();
		assert.deepEqual(
			findings.map((finding) => [path.basename(finding.file), finding.smellType.code, finding.range.start.line]),
			[
				['complexity.py', 'C901', 4],
				['complexity.py', 'PLR0911', 4],
				['no_self_use.py', 'PLR6301', 5],
				['print_usage.py', 'T201', 5],
				['print_usage.py', 'T201', 9],
			],
		);
		const [c901] = findings;
		assert.ok(c901);
		assert.equal(c901.workspaceFolder, folder);
		assert.equal(c901.message, '`classify` is too complex (11 > 10)');
		assert.deepEqual(c901.range, { start: { line: 4, column: 5 }, end: { line: 4, column: 13 } });
		assert.equal(c901.smellType.name, 'complex-structure');
		assert.equal(new Set(findings.map((finding) => finding.id)).size, findings.length);
		// Every file Ruff looked at, clean or not.
		assert.deepEqual(analysedFiles, [
			file('complexity.py'),
			file('no_self_use.py'),
			file('print_usage.py'),
			file('syntax_error.py'),
		]);
	});

	test('a syntax error is reported once per file, never as a finding', async () => {
		const { findings, syntaxErrors } = await translated();
		assert.deepEqual(syntaxErrors, [
			{ file: file('syntax_error.py'), line: 4, message: 'Expected a parameter or the end of the parameter list' },
		]);
		assert.ok(!findings.some((finding) => finding.file === file('syntax_error.py')));
	});

	test('fixability is decided per finding', async () => {
		const { findings } = await translated();
		const of = (code: string) => findings.filter((finding) => finding.smellType.code === code);
		// T201's print deletion is unsafe, so it needs judgement despite the table's 'sometimes'.
		assert.deepEqual(
			of('T201').map((finding) => [finding.analyzerFix, fixability(finding)]),
			[
				['unsafe', 'needsJudgement'],
				['unsafe', 'needsJudgement'],
			],
		);
		// A null fix is 'none', never 'unknown'.
		assert.deepEqual(
			of('C901').map((finding) => finding.analyzerFix),
			['none'],
		);

		const { adapter } = recordedRuff({ check: { exitCode: 1, stdout: recorded('check-safe-fix.json'), stderr: '' } });
		const raw = await adapter.run({ ...workspaceRequest, options: { extraSmellTypes: ['PLR5501'] } });
		const [safe] = adapter.translate(raw).findings;
		assert.ok(safe);
		assert.equal(safe.analyzerFix, 'safe');
		assert.equal(fixability(safe), 'canFix');
	});

	test('applicability mapping', () => {
		assert.equal(analyzerFix(null), 'none');
		assert.equal(analyzerFix(undefined), 'none');
		assert.equal(analyzerFix({ applicability: 'safe' }), 'safe');
		assert.equal(analyzerFix({ applicability: 'unsafe' }), 'unsafe');
		assert.equal(analyzerFix({ applicability: 'display-only' }), 'none');
		assert.equal(analyzerFix({ applicability: 'displayonly' }), 'none');
		assert.equal(analyzerFix({ applicability: 'someday' }), 'unknown');
	});

	const raw = (overrides: Partial<RuffRawAnalysis>): RuffRawAnalysis => ({
		request: workspaceRequest,
		analyzerVersion: '0.17.6',
		smellTypes: ['T201'],
		stdout: '[]',
		stderr: '',
		exitCode: 0,
		...overrides,
	});

	test('Ruff errors are analyzerFailed, never "no findings"', () => {
		const failed = (overrides: Partial<RuffRawAnalysis>, message: string | RegExp) => {
			assert.throws(
				() => translateRuff(raw(overrides)),
				(error: unknown) =>
					error instanceof AnalyzerError &&
					error.kind === 'analyzerFailed' &&
					(typeof message === 'string' ? error.message === message : message.test(error.message)),
			);
		};
		failed(
			{ exitCode: 2, stderr: 'ruff failed\n  Cause: Rule `ANN101` was removed and cannot be selected.\n' },
			'Ruff failed: Rule `ANN101` was removed and cannot be selected.',
		);
		failed({ exitCode: 2 }, 'Ruff failed: it exited with status 2.');
		failed(
			{ stderr: 'warning: Failed to lint gone.py: No such file or directory (os error 2)' },
			/^Ruff failed: warning: Failed to lint/,
		);
		failed({ stdout: 'not json' }, /^Ruff failed: .*expected a JSON array/);
		failed({ stdout: '[{"code": "T201"}]' }, /^Ruff failed: .*expected entries/);
	});

	test('without show-files output, analysed files come from the request and the findings', () => {
		const result = translateRuff(
			raw({ request: { ...workspaceRequest, target: { kind: 'files', files: [file('a.py')] } } }),
		);
		assert.deepEqual(result.analysedFiles, [file('a.py')]);
	});
});

suite('Ruff documentation', () => {
	test('comes from the installed Ruff, with its version', async () => {
		const { adapter } = recordedRuff();
		const docs = await adapter.documentation(folder, 'PLR6301');
		assert.equal(docs.analyzerName, 'Ruff');
		assert.equal(docs.analyzerVersion, '0.17.6');
		assert.equal(docs.smellType, 'PLR6301');
		assert.match(docs.markdown, /^## What it does\nChecks for the presence of unused `self` parameter/);
	});

	test('an unknown or malformed code rejects', async () => {
		const { adapter, calls } = recordedRuff();
		await assert.rejects(adapter.documentation(folder, 'XYZ999'), {
			message: 'Ruff 0.17.6 has no documentation for XYZ999.',
		});
		await assert.rejects(adapter.documentation(folder, '--help'), { kind: 'analyzerFailed' });
		assert.ok(!calls.some((call) => call.args.includes('--help')));
	});
});

suite('Ruff recognise', () => {
	const finding = (line: number, message: string, file = 'complexity.py'): Finding => ({
		id: `${file}:${line}`,
		smellType: toSmellType({
			code: 'C901',
			name: 'complex-structure',
			fixability: 'never',
			suggestions: 'notEvaluated',
		}),
		message,
		file: path.join(folder, file),
		workspaceFolder: folder,
		range: { start: { line, column: 5 }, end: { line, column: 13 } },
		analyzerFix: 'none',
	});
	const recognise = (selected: Finding, before: Finding[], after: Finding[]) =>
		compareFindingGroups(groupKey, selected, before, after);

	test('the same finding, moved and with a new count, is still there', () => {
		const selected = finding(4, '`classify` is too complex (12 > 10)');
		assert.equal(recognise(selected, [selected], [finding(9, '`classify` is too complex (11 > 10)')]), 'still');
	});

	test('a report in another file is not this one', () => {
		const selected = finding(4, '`classify` is too complex (12 > 10)');
		assert.equal(recognise(selected, [selected], [finding(4, selected.message, 'other.py')]), 'gone');
	});

	test('an ambiguous or renamed report is nearby', () => {
		const selected = finding(4, '`classify` is too complex (12 > 10)');
		assert.equal(recognise(selected, [selected], [finding(4, '`sort_out` is too complex (12 > 10)')]), 'nearby');
		const twin = finding(20, selected.message);
		assert.equal(recognise(selected, [selected, twin], [selected, twin]), 'nearby');
		assert.equal(recognise(selected, [selected], []), 'gone');
	});

	test('comparison does not reuse one old report to hide several new reports', () => {
		const selected = finding(4, '`classify` is too complex (12 > 10)');
		const after = [finding(8, selected.message), finding(20, selected.message)];
		const comparison = createRuffAdapter().compareFindings(selected, [selected], after);
		assert.equal(comparison.selected, 'nearby');
		assert.equal(comparison.retained.length, 1);
		assert.equal(comparison.introduced.length, 1);
	});

	test('the adapter recognises with the same rule', () => {
		const selected = finding(4, '`classify` is too complex (12 > 10)');
		assert.equal(createRuffAdapter().recognise(selected, [selected], [finding(5, selected.message)]), 'still');
	});
});

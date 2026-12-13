// The analysis store without VS Code, driven by a scripted adapter.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
	AnalyzerError,
	singleAnalyzer,
	type AnalysisRequest,
	type AnalyzerAdapter,
	type Finding,
	type RawAnalysis,
	type TranslatedAnalysis,
} from '../../src/domain';
import { SourceSnapshots, contentHash } from '../../src/snapshots';
import { AnalysisStore, type Logger } from '../../src/analysis/store';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';

const folder = path.resolve('/work/project');
const file = (name: string) => path.join(folder, name);

const finding = (name: string, line: number): Finding => ({
	id: `${name}:${line}`,
	smellType: SAMPLE_SMELL_TYPES.T201,
	message: '`print` found',
	file: file(name),
	workspaceFolder: folder,
	range: { start: { line, column: 5 }, end: { line, column: 10 } },
	analyzerFix: 'unsafe',
});

// An Error that isn't an AnalyzerError stands for a bug in the adapter.
type Outcome = TranslatedAnalysis | Error;

// Answers each run with the next scripted outcome, or the default one.
class ScriptedAdapter implements AnalyzerAdapter {
	recipeFor(): undefined {
		return undefined;
	}
	compareFindings() {
		return { selected: 'gone' as const, introduced: [], retained: [] };
	}
	readonly id = 'ruff';
	name = 'Ruff';
	readonly languages = ['python'];
	readonly requests: AnalysisRequest[] = [];
	readonly script: Outcome[] = [];
	docRuns = 0;

	constructor(public fallback: Outcome) {}

	smellTypes() {
		return [];
	}

	run(request: AnalysisRequest): Promise<RawAnalysis> {
		this.requests.push(request);
		const outcome = this.script.shift() ?? this.fallback;
		if (outcome instanceof Error) {
			return Promise.reject(outcome);
		}
		return Promise.resolve({
			request,
			analyzerVersion: '0.17.6',
			smellTypes: [],
			stdout: JSON.stringify(outcome),
			stderr: '',
			exitCode: 0,
		});
	}

	translate(raw: RawAnalysis): TranslatedAnalysis {
		return JSON.parse(raw.stdout) as TranslatedAnalysis;
	}

	documentation(_folder: string, smellType: string) {
		this.docRuns++;
		return smellType === 'T201'
			? Promise.resolve({
					analyzer: 'ruff',
					analyzerName: 'Ruff',
					analyzerVersion: '0.17.6',
					smellType,
					markdown: '## What it does',
				})
			: Promise.reject(new AnalyzerError('analyzerFailed', `Ruff 0.17.6 has no documentation for ${smellType}.`));
	}

	recognise() {
		return 'gone' as const;
	}
}

const analysis = (overrides: Partial<TranslatedAnalysis> = {}): TranslatedAnalysis => ({
	findings: [finding('print_usage.py', 5), finding('print_usage.py', 9)],
	syntaxErrors: [{ file: file('syntax_error.py'), line: 4, message: 'Expected a parameter' }],
	skippedSmellTypes: [],
	analysedFiles: [file('print_usage.py'), file('clean.py'), file('syntax_error.py')],
	...overrides,
});

class MemoryLog implements Logger {
	readonly lines: string[] = [];
	info(message: string) {
		this.lines.push(`info ${message}`);
	}
	warn(message: string) {
		this.lines.push(`warn ${message}`);
	}
	error(message: string) {
		this.lines.push(`error ${message}`);
	}
}

function setup(
	fallback: Outcome = analysis(),
	present = (_file: string) => true,
	folders = (): readonly string[] => [folder],
) {
	const adapter = new ScriptedAdapter(fallback);
	const log = new MemoryLog();
	const store = new AnalysisStore({
		analyzers: singleAnalyzer(adapter),
		folders,
		options: () => ({ extraSmellTypes: ['XYZ999'] }),
		exists: (candidate) => Promise.resolve(present(candidate)),
		log,
		debounceMs: 5,
	});
	let changes = 0;
	store.onDidChange(() => changes++);
	return { adapter, log, store, changes: () => changes };
}

suite('Analysis store', () => {
	test('keeps the scan and its findings with the adapter that ran it', async () => {
		const ruff = new ScriptedAdapter(analysis());
		const reek = new ScriptedAdapter(analysis({ findings: [] }));
		let selected: AnalyzerAdapter = ruff;
		const runRuff = ruff.run.bind(ruff);
		ruff.run = async (request) => {
			const result = await runRuff(request);
			// Simulate a Gemfile change while the scan is underway.
			selected = reek;
			return result;
		};
		reek.translate = () => assert.fail('the new adapter cannot translate the previous scan');
		const store = new AnalysisStore({
			analyzers: { ...singleAnalyzer(ruff), forFolder: () => selected },
			folders: () => [folder],
			options: () => ({}),
			exists: () => Promise.resolve(true),
			log: new MemoryLog(),
		});
		try {
			await store.rescanWorkspace();
			assert.equal(store.findings.length, 2);
			assert.equal((await store.documentation(store.findings[0])).analyzer, ruff.id);
			assert.equal(reek.docRuns, 0);
		} finally {
			store.dispose();
		}
	});

	test('starts idle, then a workspace scan fills it in', async () => {
		const { adapter, store, changes } = setup();
		assert.deepEqual(store.status, { kind: 'idle' });
		const scan = store.rescanWorkspace();
		assert.deepEqual(store.status, { kind: 'scanning' });
		await scan;
		assert.deepEqual(adapter.requests, [
			{ workspaceFolder: folder, target: { kind: 'folder' }, options: { extraSmellTypes: ['XYZ999'] } },
		]);
		assert.deepEqual(store.status, { kind: 'ready', analysedFileCount: 3 });
		assert.equal(store.findings.length, 2);
		assert.deepEqual(store.files, [file('clean.py'), file('print_usage.py'), file('syntax_error.py')]);
		assert.deepEqual(store.fileState(file('clean.py')), { kind: 'analysed' });
		assert.deepEqual(store.fileState(file('syntax_error.py')), {
			kind: 'syntaxError',
			line: 4,
			message: 'Expected a parameter',
		});
		assert.equal(store.fileState(file('elsewhere.py')), undefined);
		assert.ok(changes() >= 2);
	});

	test('a missing Ruff is a status with no findings, never "no findings"', async () => {
		const { adapter, store, log } = setup();
		await store.rescanWorkspace();
		const missing = new AnalyzerError('analyzerMissing', "Ruff isn't installed in this project's environment.");
		adapter.fallback = missing;
		await store.rescanWorkspace();
		assert.deepEqual(store.status, {
			kind: 'analyzerMissing',
			workspaceFolder: folder,
			message: "Ruff isn't installed in this project's environment.",
		});
		assert.deepEqual(store.findings, []);
		assert.deepEqual(store.files, []);
		assert.ok(log.lines.some((line) => line.startsWith('warn') && line.includes("Ruff isn't installed")));
	});

	test('a failed Ruff is a status; the last results stay but are not "ready"', async () => {
		const { adapter, store, log } = setup();
		await store.rescanWorkspace();
		adapter.fallback = new AnalyzerError('analyzerFailed', 'ruff failed: boom');
		await store.rescanWorkspace();
		assert.deepEqual(store.status, { kind: 'analyzerFailed', workspaceFolder: folder, message: 'ruff failed: boom' });
		assert.equal(store.findings.length, 2);
		assert.ok(log.lines.some((line) => line === `error ${folder}: ruff failed: boom`));
	});

	test('an unexpected error is analyzerFailed, named after the supplied analyzer', async () => {
		const { adapter, store, log } = setup(new Error('surprise'));
		adapter.name = 'Other analyzer';
		await store.rescanWorkspace();
		assert.deepEqual(store.status, {
			kind: 'analyzerFailed',
			workspaceFolder: folder,
			message: 'Other analyzer failed: surprise',
		});
		assert.deepEqual(log.lines, [`error ${folder}: Other analyzer failed: surprise`]);
	});

	test('files and directories beginning with two dots still rescan', async () => {
		const { adapter, store } = setup();
		await store.rescanWorkspace();
		const files = [file('..foo.py'), file('..pkg/a.py')];
		for (const changed of [...files, path.resolve(folder, '../outside.py')]) {
			store.fileChanged(changed);
		}
		await store.flush();
		assert.deepEqual(adapter.requests.at(-1)?.target, { kind: 'files', files });
	});

	for (const target of ['folder', 'files'] as const) {
		for (const deleted of ['print_usage.py', 'syntax_error.py', 'pkg']) {
			test(`${target} scan cannot restore a deleted ${deleted}`, async () => {
				const result = analysis({
					findings: [finding('print_usage.py', 5), finding('pkg/a.py', 1)],
					analysedFiles: [file('print_usage.py'), file('pkg/a.py'), file('syntax_error.py')],
				});
				const { adapter, store } = setup(result);
				await store.rescanWorkspace();
				let release: () => void = () => {
					throw new Error('Scan gate is not initialized');
				};
				let started: () => void = () => {
					throw new Error('Scan signal is not initialized');
				};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const running = new Promise<void>((resolve) => {
					started = resolve;
				});
				const run = adapter.run.bind(adapter);
				adapter.run = async (request) => {
					const raw = await run(request);
					started();
					await gate;
					return raw;
				};
				let scan: Promise<void>;
				if (target === 'folder') {
					scan = store.rescanWorkspace();
				} else {
					for (const changed of result.analysedFiles) {
						store.fileChanged(changed);
					}
					scan = store.flush();
				}
				await running;
				store.fileDeleted(file(deleted));
				release();
				await scan;
				const gone = deleted === 'pkg' ? 'pkg/a.py' : deleted;
				assert.ok(!store.files.includes(file(gone)));
				assert.ok(!store.findings.some((finding) => finding.file === file(gone)));
				assert.equal(store.fileState(file(gone)), undefined);
				assert.deepEqual(store.status, { kind: 'ready', analysedFileCount: 2 });
				// A later creation must not inherit the previous run's deletion.
				await store.rescanWorkspace();
				assert.ok(store.files.includes(file(gone)));
				store.dispose();
			});
		}
	}

	test('a changed file is rescanned on its own, collected with others', async () => {
		const { adapter, store } = setup();
		await store.rescanWorkspace();
		adapter.script.push(
			analysis({
				findings: [finding('print_usage.py', 12)],
				syntaxErrors: [],
				analysedFiles: [file('print_usage.py'), file('syntax_error.py')],
			}),
		);
		store.fileChanged(file('print_usage.py'));
		store.fileChanged(file('syntax_error.py'));
		store.fileChanged(file('print_usage.py'));
		store.fileChanged(path.resolve('/outside/other.py'));
		await store.flush();
		assert.deepEqual(adapter.requests.at(-1)?.target, {
			kind: 'files',
			files: [file('print_usage.py'), file('syntax_error.py')],
		});
		assert.deepEqual(
			store.findings.map((item) => item.range.start.line),
			[12],
		);
		assert.deepEqual(store.fileState(file('syntax_error.py')), { kind: 'analysed' });
		// Untouched files keep their state.
		assert.deepEqual(store.fileState(file('clean.py')), { kind: 'analysed' });
		assert.deepEqual(store.status, { kind: 'ready', analysedFileCount: 3 });
	});

	test('the debounce runs the collected files by itself', async () => {
		const { adapter, store } = setup();
		const files = [file('print_usage.py'), file('clean.py')];
		try {
			await store.rescanWorkspace();
			await new Promise<void>((resolve, reject) => {
				const subscription = store.onDidChange(() => {
					if (adapter.requests.length === 1) return;
					clearTimeout(timeout);
					subscription.dispose();
					resolve();
				});
				const timeout = setTimeout(() => {
					subscription.dispose();
					reject(new Error('The debounce did not trigger analysis.'));
				}, 1_000);
				for (const changed of files) store.fileChanged(changed);
			});
			assert.deepEqual(
				adapter.requests.slice(1).map(({ target }) => target),
				[{ kind: 'files', files }],
			);
		} finally {
			store.dispose();
		}
	});

	test('a file change before the folder is ready scans the whole folder', async () => {
		const { adapter, store } = setup(new AnalyzerError('analyzerMissing', 'missing'));
		await store.rescanWorkspace();
		adapter.fallback = analysis();
		store.fileChanged(file('print_usage.py'));
		await store.flush();
		assert.deepEqual(adapter.requests.at(-1)?.target, { kind: 'folder' });
		assert.equal(store.status.kind, 'ready');
	});

	test('a file Ruff no longer analyses, or that is gone, is forgotten', async () => {
		const { adapter, store } = setup(analysis(), (candidate) => candidate !== file('clean.py'));
		await store.rescanWorkspace();
		adapter.script.push(analysis({ findings: [], syntaxErrors: [], analysedFiles: [] }));
		store.fileChanged(file('print_usage.py'));
		store.fileChanged(file('clean.py'));
		await store.flush();
		assert.deepEqual(adapter.requests.at(-1)?.target, { kind: 'files', files: [file('print_usage.py')] });
		assert.deepEqual(store.files, [file('syntax_error.py')]);
		assert.deepEqual(store.findings, []);
	});

	test('a deleted file or directory is forgotten', async () => {
		const { store } = setup(
			analysis({
				analysedFiles: [file('print_usage.py'), file('pkg/a.py'), file('pkg/b.py'), file('syntax_error.py')],
			}),
		);
		await store.rescanWorkspace();
		store.fileDeleted(file('pkg'));
		store.fileDeleted(file('print_usage.py'));
		assert.deepEqual(store.files, [file('syntax_error.py')]);
		assert.deepEqual(store.findings, []);
	});

	test('unsaved changes overlay the saved state until saved or discarded', async () => {
		const { store, changes } = setup();
		await store.rescanWorkspace();
		const before = changes();
		store.setUnsaved(file('print_usage.py'), true);
		assert.deepEqual(store.fileState(file('print_usage.py')), { kind: 'unsaved' });
		// Findings stay; the editor tracks their positions.
		assert.equal(store.findings.length, 2);
		assert.equal(changes(), before + 1);
		store.setUnsaved(file('print_usage.py'), true);
		assert.equal(changes(), before + 1);
		store.setUnsaved(file('print_usage.py'), false);
		assert.deepEqual(store.fileState(file('print_usage.py')), { kind: 'analysed' });
		// A file Ruff never analysed doesn't become known by being edited.
		store.setUnsaved(file('notes.py'), true);
		assert.equal(store.fileState(file('notes.py')), undefined);
	});

	test('skipped smell types are logged once', async () => {
		const skipped = [{ code: 'XYZ999', reason: "isn't a rule of the project's Ruff." }];
		const { store, log } = setup(analysis({ skippedSmellTypes: skipped }));
		await store.rescanWorkspace();
		await store.rescanWorkspace();
		assert.deepEqual(
			log.lines.filter((line) => line.includes('XYZ999')),
			["warn Skipping smell type XYZ999: it isn't a rule of the project's Ruff."],
		);
	});

	test('documentation is cached, and a failure is retried', async () => {
		const { adapter, store } = setup();
		const t201 = finding('print_usage.py', 5);
		assert.equal((await store.documentation(t201)).markdown, '## What it does');
		await store.documentation(t201);
		assert.equal(adapter.docRuns, 1);
		const other = { ...t201, smellType: { ...t201.smellType, code: 'C901' } };
		await assert.rejects(store.documentation(other), { message: 'Ruff 0.17.6 has no documentation for C901.' });
		await assert.rejects(store.documentation(other));
		assert.equal(adapter.docRuns, 3);
	});

	test('saved metadata identifies partial saves and exposes failures without claiming success', async () => {
		const { adapter, store } = setup();
		let saved = 'original';
		const snapshots = new SourceSnapshots(() =>
			Promise.resolve({ content: saved, saved: Buffer.from(saved), dirty: false }),
		);
		const run = adapter.run.bind(adapter);
		adapter.run = async (request) => {
			const raw = await run(request);
			const files = request.target.kind === 'folder' ? analysis().analysedFiles : request.target.files;
			return { ...raw, savedSnapshots: await snapshots.capture(files) };
		};
		await store.rescanWorkspace();
		const first = store.savedAnalysis(file('print_usage.py'));
		assert.equal(first?.status, 'complete');
		const untouched = store.savedAnalysis(file('clean.py'));
		store.setUnsaved(file('clean.py'), true);
		saved = 'new saved snapshot';
		store.fileChanged(file('print_usage.py'));
		await store.flush();
		const updated = store.savedAnalysis(file('print_usage.py'));
		assert.equal(updated?.status, 'complete');
		assert.ok(updated.runId > first.runId);
		assert.equal(updated.snapshot.savedHash, contentHash(saved));
		assert.equal(store.savedAnalysis(file('clean.py')), untouched);
		assert.deepEqual(store.fileState(file('clean.py')), { kind: 'unsaved' });
		adapter.script.push(new AnalyzerError('analyzerFailed', 'Ruff failed: controlled failure'));
		store.fileChanged(file('print_usage.py'));
		await store.flush();
		assert.equal(store.savedAnalysis(file('print_usage.py'))?.status, 'failed');
		store.fileDeleted(file('print_usage.py'));
		assert.equal(store.savedAnalysis(file('print_usage.py')), undefined);
		snapshots.dispose();
	});

	test('a run still in flight when its folder is removed leaves no saved records behind', async () => {
		let folders: readonly string[] = [folder];
		const { adapter, store } = setup(analysis(), undefined, () => folders);
		const snapshots = new SourceSnapshots(() =>
			Promise.resolve({ content: 'saved', saved: Buffer.from('saved'), dirty: false }),
		);
		let release: () => void = () => {
			throw new Error('Scan gate is not initialized');
		};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started: () => void = () => {
			throw new Error('Scan signal is not initialized');
		};
		const running = new Promise<void>((resolve) => {
			started = resolve;
		});
		const run = adapter.run.bind(adapter);
		adapter.run = async (request) => {
			const raw = await run(request);
			const savedSnapshots = await snapshots.capture(analysis().analysedFiles);
			started();
			await gate;
			return { ...raw, savedSnapshots };
		};
		const scan = store.rescanWorkspace();
		await running;
		folders = [];
		await store.foldersChanged();
		release();
		await scan;
		assert.equal(store.savedAnalysis(file('print_usage.py')), undefined);
		snapshots.dispose();
		store.dispose();
	});

	test('nothing runs after dispose', async () => {
		const { adapter, store } = setup();
		store.dispose();
		store.fileChanged(file('print_usage.py'));
		await store.flush();
		assert.deepEqual(adapter.requests, []);
	});
});

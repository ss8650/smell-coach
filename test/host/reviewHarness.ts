// Review tests use real editor snapshots and guards with prepared analysis and validation.
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
	CandidateValidation,
	Finding,
	ReviewRequest,
	SavedAnalysisRecord,
	SuggestedChange,
} from '../../src/domain';
import { FakeFindingsStore, SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import { NativeChangeReviewer } from '../../src/review';
import { compareRuffFindings } from '../../src/ruff/recognise';
import { contentHash, readSavedSource } from '../../src/snapshots';
import { EditorSnapshots } from '../../src/snapshots/editor';
import { NativeSnapshotGuards, type NativeSnapshotGuard } from '../../src/snapshots/nativeGuard';
import { fixtureProvenance, pythonWorkspace } from '../shared/python';

const FIXTURES = path.resolve(__dirname, '../../../test/fixtures/scenarios/review');
export const TARGETS = ['report.py', 'summary.py'] as const;
export const EVIDENCE = 'settings.py';

const fixture = (name: string) => readFile(path.join(FIXTURES, name), 'utf8');

export type Apply = (edit: vscode.WorkspaceEdit) => Thenable<boolean>;

export async function reviewHarness(options: { readonly applyEdit?: Apply } = {}) {
	const sources = Object.fromEntries(
		await Promise.all([...TARGETS, EVIDENCE].map(async (name) => [name, await fixture(name)] as const)),
	);
	const proposals = Object.fromEntries(
		await Promise.all(TARGETS.map(async (name) => [name, await fixture(name.replace('.py', '.after.py'))] as const)),
	);
	const workspace = await pythonWorkspace(sources);
	const file = (name: string) => workspace.file(name);
	const finding: Finding = {
		id: 'ruff:report.py:T201:7:5',
		file: file('report.py'),
		workspaceFolder: workspace.root,
		smellType: SAMPLE_SMELL_TYPES.T201,
		message: '`print` found',
		analyzerFix: 'unsafe',
		range: { start: { line: 7, column: 5 }, end: { line: 7, column: 10 } },
	};
	const store = new FakeFindingsStore({ findings: [finding] });
	const snapshots = new EditorSnapshots();
	const guards = new NativeSnapshotGuards(snapshots);
	let guard: NativeSnapshotGuard | undefined;
	let delegate: Apply = options.applyEdit ?? ((edit) => vscode.workspace.applyEdit(edit));
	const handedOver: vscode.WorkspaceEdit[] = [];
	// An injected read failure without a count persists until cleared.
	const readFailures: { error: Error; times?: number }[] = [];
	let reads = 0;
	const reviewer = new NativeChangeReviewer({
		store,
		snapshots,
		compare: compareRuffFindings,
		guards: {
			create: (snapshot, stillValid) => {
				guard = guards.create(snapshot, stillValid);
				return guard;
			},
		},
		readSaved: (target) => {
			reads++;
			if (readFailures.length === 0) return readSavedSource(target);
			const [failure] = readFailures;
			if (failure.times !== undefined && --failure.times <= 0) readFailures.shift();
			return Promise.reject(failure.error);
		},
		applyEdit: (edit) => {
			handedOver.push(edit);
			return delegate(edit);
		},
	});

	const change = (names: readonly string[] = TARGETS): SuggestedChange => ({
		finding,
		provenance: fixtureProvenance,
		reason: 'Log through the module logger instead of printing.',
		uncertainty: 'Whether the output is meant for a terminal user.',
		evidence: [{ file: file(EVIDENCE), startLine: 1, endLine: 4 }],
		edits: names.map((name) => ({
			file: file(name),
			originalHash: contentHash(sources[name] ?? ''),
			replacement: proposals[name] ?? '',
			checks: [],
		})),
	});

	async function request(
		status: CandidateValidation['status'] = 'passed',
		names: readonly string[] = TARGETS,
		withoutOriginal: readonly string[] = [],
	): Promise<ReviewRequest> {
		const dependencies = await snapshots.capture([...TARGETS, EVIDENCE].map(file));
		for (const snapshot of dependencies.files) {
			const name = path.basename(snapshot.file);
			const current = store.savedAnalysis(snapshot.file);
			if (withoutOriginal.includes(name)) store.setSavedAnalysis(snapshot.file, undefined);
			else if (current?.status !== 'complete' || current.snapshot.savedHash !== snapshot.savedHash)
				store.setSavedAnalysis(snapshot.file, {
					status: 'complete',
					runId: 0,
					snapshot,
					analyzerVersion: '0.17.6',
					options: {},
					smellTypes: ['T201'],
					findings: snapshot.file === finding.file ? [finding] : [],
					syntaxError: false,
				});
		}
		const validation: CandidateValidation = {
			status,
			scope: 'completeCandidate',
			candidateFindings: [],
			request: { change: change(names), options: {}, analyzerVersion: '0.17.6', dependencies, baseline: [finding] },
			checks: ['syntax', 'selectedFindingRemoved', 'noNewSelectedSmell'].map((id) => ({
				id,
				name: id,
				required: true,
				status: status === 'passed' ? 'passed' : 'failed',
			})),
		};
		return { validation } as ReviewRequest;
	}

	// Simulate acceptance with the same guard edit as native Refactor Preview.
	function accept(names: readonly string[], during?: () => Promise<void>): Apply {
		return async (edit) => {
			await during?.();
			const chosen = new Set(names.map((name) => vscode.Uri.file(file(name)).toString()));
			if (guard === undefined) throw new Error('No review guard.');
			const accepted = guard.workspaceEdit();
			for (const [uri, edits] of edit.entries()) if (chosen.has(uri.toString())) accepted.set(uri, edits);
			return vscode.workspace.applyEdit(accepted);
		};
	}

	async function analysed(
		name: string,
		runId: number,
		findings: readonly Finding[] = [],
		syntaxError = false,
		settings: Partial<Pick<SavedAnalysisRecord & { status: 'complete' }, 'options' | 'smellTypes'>> = {},
	) {
		const [snapshot] = (await snapshots.capture([file(name)])).files;
		const record: SavedAnalysisRecord = {
			status: 'complete',
			runId,
			snapshot,
			analyzerVersion: '0.17.6',
			options: {},
			smellTypes: ['T201'],
			findings,
			syntaxError,
			...settings,
		};
		store.setSavedAnalysis(file(name), record);
		return record;
	}

	const saves: string[] = [];
	const willSave = vscode.workspace.onWillSaveTextDocument(({ document }) => {
		if (document.uri.fsPath.startsWith(workspace.root)) saves.push(path.basename(document.uri.fsPath));
	});

	return {
		workspace,
		file,
		uri: (name: string) => vscode.Uri.file(file(name)),
		sources,
		proposals,
		finding,
		store,
		snapshots,
		reviewer,
		handedOver,
		saves,
		request,
		accept,
		analysed,
		readFailures,
		get reads() {
			return reads;
		},
		setApply(apply: Apply) {
			delegate = apply;
		},
		async dispose() {
			willSave.dispose();
			for (const document of vscode.workspace.textDocuments) {
				if (document.uri.fsPath.startsWith(workspace.root) && document.isDirty) {
					await vscode.window.showTextDocument(document);
					await vscode.commands.executeCommand('workbench.action.files.revert');
				}
			}
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			reviewer.dispose();
			guards.dispose();
			snapshots.dispose();
			store.dispose();
			await workspace.dispose();
		},
	};
}

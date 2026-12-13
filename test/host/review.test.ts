// Native review and saved outcomes. These tests need no window focus:
// acceptance is simulated through the review's real acceptance-time guard.
// The native Refactor Preview UI is exercised in reviewNative.test.ts.
import * as assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { ReviewOutcome, SavedReviewOutcome } from '../../src/domain';
import {
	CHANGED_AFTER_REVIEW,
	FULL_PROPOSAL_CHECKS,
	OBSERVE_ATTEMPTS,
	observedAcceptance,
	proposedTextEdit,
	reviewNotice,
} from '../../src/review';
import { nextEvent } from './helpers';
import { EVIDENCE, TARGETS, reviewHarness } from './reviewHarness';

type Harness = Awaited<ReturnType<typeof reviewHarness>>;

suite('Native change review', () => {
	let h: Harness;
	let autoSave: unknown;
	suiteSetup(async () => {
		const config = vscode.workspace.getConfiguration('files');
		autoSave = config.inspect('autoSave')?.globalValue;
		await config.update('autoSave', 'off', vscode.ConfigurationTarget.Global);
	});
	suiteTeardown(async () => {
		await vscode.workspace.getConfiguration('files').update('autoSave', autoSave, vscode.ConfigurationTarget.Global);
	});
	setup(async () => {
		h = await reviewHarness();
	});
	teardown(async () => {
		await h.dispose();
	});

	const text = async (name: string) => (await vscode.workspace.openTextDocument(h.uri(name))).getText();
	const disk = (name: string) => readFile(h.file(name), 'utf8');
	const observed = (outcome: ReviewOutcome) => {
		if (outcome.kind !== 'observed') assert.fail(JSON.stringify(outcome));
		return outcome;
	};
	// The current saved outcome once it matches, now or after a change.
	const until = (matches: (outcome: SavedReviewOutcome) => boolean, what: string) => {
		const current = h.reviewer.savedOutcome;
		return current !== undefined && matches(current)
			? Promise.resolve(current)
			: nextEvent<SavedReviewOutcome>(
					(listener) =>
						h.reviewer.onDidChangeSavedOutcome((outcome) => {
							if (outcome !== undefined) listener(outcome);
						}),
					matches,
					what,
				);
	};
	const savedOutcome = (kind: SavedReviewOutcome['kind']) =>
		until((outcome) => outcome.kind === kind, `a ${kind} saved outcome`);

	test('hands over confirmation-required edits of only the changed lines, before any write', async () => {
		h.setApply(async (edit) => {
			for (const name of TARGETS) {
				assert.equal(await disk(name), h.sources[name]);
				assert.equal(await text(name), h.sources[name]);
			}
			assert.deepEqual(
				edit
					.entries()
					.map(([uri]) => uri.fsPath)
					.sort(),
				TARGETS.map(h.file).sort(),
			);
			return false;
		});
		await h.reviewer.review(await h.request());
		assert.equal(h.handedOver.length, 1);
		const document = await vscode.workspace.openTextDocument(h.uri('report.py'));
		const request = await h.request();
		const proposed = proposedTextEdit(document, request.validation.request.change.edits[0]);
		assert.ok(proposed);
		assert.equal(proposed.metadata.needsConfirmation, true);
		assert.deepEqual(
			[proposed.edit.range.start.line, proposed.edit.range.end.line, proposed.edit.newText],
			[6, 7, '    logger.info("total: %s", total)\n'],
		);
		assert.deepEqual(h.saves, []);
	});

	test('blocks unchecked, dirty or changed edit targets before handoff', async () => {
		assert.equal((await h.reviewer.review(await h.request('failed'))).kind, 'failed');
		const edit = new vscode.WorkspaceEdit();
		edit.insert(h.uri('summary.py'), new vscode.Position(0, 0), '# newer\n');
		await vscode.workspace.applyEdit(edit);
		assert.equal((await h.reviewer.review(await h.request())).kind, 'stale');
		await vscode.window.showTextDocument(h.uri('summary.py'));
		await vscode.commands.executeCommand('workbench.action.files.revert');
		await writeFile(h.file('report.py'), '# external\n');
		assert.equal((await h.reviewer.review(await h.request())).kind, 'stale');
		assert.equal(h.handedOver.length, 0);
		assert.equal(await text('summary.py'), h.sources['summary.py']);
	});

	test('full acceptance saves both files and preserves their line endings', async () => {
		// A Windows (CRLF) file receiving the LF proposal: the editor keeps CRLF.
		const crlf = (value = '') => value.replace(/\n/g, '\r\n');
		h.sources['summary.py'] = crlf(h.sources['summary.py']);
		await writeFile(h.file('summary.py'), h.sources['summary.py']);
		h.setApply(h.accept(TARGETS));
		// summary.py's original was never analysed, so its baseline is unknown.
		const request = await h.request(undefined, TARGETS, ['summary.py']);
		const outcome = observed(await h.reviewer.review(request));
		assert.equal(observedAcceptance(request.validation.request.change, outcome), 'all');
		for (const name of TARGETS) {
			const expected = name === 'summary.py' ? crlf(h.proposals[name]) : h.proposals[name];
			assert.equal(await text(name), expected);
			assert.equal(await disk(name), expected);
		}
		const saved = await savedOutcome('pending');
		assert.deepEqual(
			saved.files.map((file) => file.status),
			['awaitingAnalysis', 'awaitingAnalysis'],
		);
		assert.deepEqual([...h.saves].sort(), [...TARGETS]);
		// Once saved and analysed, an unknown original is not compared as empty.
		await h.analysed('report.py', 1);
		await h.analysed('summary.py', 2);
		const outdated = await savedOutcome('outdated');
		assert.match(
			outdated.files.find((file) => file.file === h.file('summary.py'))?.detail ?? '',
			/No analysis of this file before/,
			JSON.stringify(outdated),
		);
	});

	test('partial acceptance is reported as observed, without claiming the subset was checked', async () => {
		h.setApply(h.accept(['report.py']));
		const request = await h.request();
		const outcome = observed(await h.reviewer.review(request));
		assert.equal(outcome.nativeAccepted, true);
		assert.equal(observedAcceptance(request.validation.request.change, outcome), 'some');
		assert.equal(await text('report.py'), h.proposals['report.py']);
		assert.equal(await text('summary.py'), h.sources['summary.py']);
		assert.equal(await disk('report.py'), h.proposals['report.py']);
		assert.equal(await disk('summary.py'), h.sources['summary.py']);
		assert.deepEqual(h.saves, ['report.py']);
		const notice = reviewNotice(request.validation.request.change, outcome);
		assert.ok(notice.includes('1 of 2 files') && notice.includes(FULL_PROPOSAL_CHECKS), notice);
		const saved = await savedOutcome('pending');
		assert.deepEqual(
			saved.files.map((file) => file.file),
			[h.file('report.py')],
		);
		await h.analysed('report.py', 1);
		await savedOutcome('complete');
		// The comparison used summary.py's baseline; changing it makes that obsolete.
		const edit = new vscode.WorkspaceEdit();
		edit.insert(h.uri('summary.py'), new vscode.Position(0, 0), '# newer\n');
		await vscode.workspace.applyEdit(edit);
		const outdated = await savedOutcome('outdated');
		assert.match(outdated.files.find((file) => file.file === h.file('summary.py'))?.detail ?? '', /left unchanged/);
	});

	test('the native boolean is recorded, never read as the accepted subset or a decline', async () => {
		h.setApply(() => Promise.resolve(false));
		// summary.py's proposal equals its source once line endings are
		// normalized: no native edit, and its unchanged buffer is not "applied".
		const proposal = h.proposals['summary.py'];
		h.proposals['summary.py'] = (h.sources['summary.py'] ?? '').replace(/\n/g, '\r\n');
		let request = await h.request();
		let outcome = observed(await h.reviewer.review(request));
		h.proposals['summary.py'] = proposal;
		assert.equal(h.handedOver[0]?.entries().length, 1);
		assert.equal(outcome.nativeAccepted, false);
		assert.equal(observedAcceptance(request.validation.request.change, outcome), 'none');
		assert.equal(h.reviewer.savedOutcome, undefined);
		assert.doesNotMatch(reviewNotice(request.validation.request.change, outcome), /declin|reject/i);
		// Accepting with no text edit selected: true, yet nothing applied.
		h.setApply(h.accept([]));
		request = await h.request();
		outcome = observed(await h.reviewer.review(request));
		assert.equal(outcome.nativeAccepted, true);
		assert.equal(observedAcceptance(request.validation.request.change, outcome), 'none');
		assert.equal(h.reviewer.savedOutcome, undefined);
		assert.equal(reviewNotice(request.validation.request.change, outcome), 'No suggested edits were applied.');
		// An accepted edit changed again before observation (format on save):
		// the notice can't tell which edits remain, and never says none applied.
		const accepted = h.accept(['report.py']);
		h.setApply(async (edit) => {
			const applied = await accepted(edit);
			const formatted = new vscode.WorkspaceEdit();
			formatted.insert(h.uri('report.py'), new vscode.Position(0, 0), '# formatted\n');
			await vscode.workspace.applyEdit(formatted);
			return applied;
		});
		request = await h.request();
		outcome = observed(await h.reviewer.review(request));
		const changed = reviewNotice(request.validation.request.change, outcome);
		assert.ok(changed.startsWith(CHANGED_AFTER_REVIEW), changed);
		assert.doesNotMatch(changed, /No suggested edits/);
	});

	test('a change to another file waits for analysis of the unchanged selected file', async () => {
		h.setApply(h.accept(['summary.py']));
		observed(await h.reviewer.review(await h.request(undefined, ['summary.py'], ['report.py'])));
		await h.analysed('summary.py', 1);
		const awaiting = await until((saved) => saved.files[0]?.status === 'analysed', 'summary.py analysed');
		assert.equal(awaiting.kind, 'pending');
		assert.deepEqual(awaiting.files[1], {
			file: h.file('report.py'),
			status: 'awaitingAnalysis',
			savedHash: awaiting.files[1]?.savedHash,
		});
		await h.analysed('report.py', 2, [h.finding]);
		const complete = await savedOutcome('complete');
		assert.equal(complete.kind === 'complete' && complete.comparison.selected, 'still');
		// Its failed or incompatible analyses are terminal, never left pending.
		h.store.setSavedAnalysis(h.file('report.py'), { status: 'failed', runId: 3, message: 'Ruff crashed.' });
		assert.equal((await savedOutcome('failed')).files[1]?.detail, 'Ruff crashed.');
		await h.analysed('report.py', 4, [h.finding], false, { options: { extraSmellTypes: ['PLR0914'] } });
		assert.match((await savedOutcome('outdated')).files[1]?.detail ?? '', /Analysis settings changed/);
	});

	test('cancellation blocks acceptance and a native failure is reported as a failure', async () => {
		h.setApply(
			h.accept(TARGETS, () => {
				h.reviewer.cancel();
				return Promise.resolve();
			}),
		);
		const outcome = observed(await h.reviewer.review(await h.request()));
		assert.equal(outcome.nativeAccepted, false);
		for (const name of TARGETS) assert.equal(await text(name), h.sources[name]);
		h.setApply(() => Promise.reject(new Error('preview unavailable')));
		const failure = await h.reviewer.review(await h.request());
		assert.ok(failure.kind === 'failed');
		assert.match(failure.detail, /preview unavailable/);
	});

	test('evidence-only edits or deletion during review block acceptance', async () => {
		const edit = new vscode.WorkspaceEdit();
		edit.insert(h.uri(EVIDENCE), new vscode.Position(0, 0), '# newer\n');
		h.setApply(h.accept(TARGETS, () => Promise.resolve(vscode.workspace.applyEdit(edit)).then(() => undefined)));
		assert.equal((await h.reviewer.review(await h.request())).kind, 'stale');
		await vscode.window.showTextDocument(h.uri(EVIDENCE));
		await vscode.commands.executeCommand('workbench.action.files.revert');
		h.setApply(h.accept(TARGETS, () => rm(h.file(EVIDENCE))));
		assert.equal((await h.reviewer.review(await h.request())).kind, 'stale');
		for (const name of TARGETS) assert.equal(await text(name), h.sources[name]);
	});

	test('source deletion during review blocks acceptance and is not restored', async () => {
		h.setApply(h.accept(TARGETS, () => rm(h.file('summary.py'))));
		assert.equal((await h.reviewer.review(await h.request())).kind, 'stale');
		await assert.rejects(readFile(h.file('summary.py')), { code: 'ENOENT' });
		assert.equal(await text('report.py'), h.sources['report.py']);
	});

	test('native Undo after acceptance makes the outcome outdated', async () => {
		h.setApply(h.accept(['report.py']));
		observed(await h.reviewer.review(await h.request(undefined, ['report.py'])));
		await savedOutcome('pending');
		await vscode.window.showTextDocument(h.uri('report.py'));
		await vscode.commands.executeCommand('undo');
		assert.equal(await text('report.py'), h.sources['report.py']);
		const outdated = await savedOutcome('outdated');
		assert.equal(outdated.files[0]?.detail, 'The accepted change was undone.');
	});

	test('the saved outcome waits for analysis of each accepted file', async () => {
		h.setApply(h.accept(TARGETS));
		const request = await h.request();
		// A rescan that failed before the save never saw the accepted text.
		h.store.setSavedAnalysis(h.file('report.py'), { status: 'failed', runId: 7, message: 'Earlier failure.' });
		observed(await h.reviewer.review(request));
		const pending = await savedOutcome('pending');
		assert.deepEqual(
			pending.files.map((file) => file.status),
			['awaitingAnalysis', 'awaitingAnalysis'],
		);
		// Unreadable saved bytes (not a deletion) never publish an outcome.
		h.readFailures.push({ error: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) });
		const reads = h.reads;
		h.store.setStatus({ kind: 'ready', analysedFileCount: 2 });
		for (let n = 0; n < 100 && h.reads < reads + OBSERVE_ATTEMPTS; n++)
			await new Promise((resolve) => setTimeout(resolve, 20));
		assert.ok(h.reads >= reads + OBSERVE_ATTEMPTS);
		assert.equal(h.reviewer.savedOutcome, pending);
		// A transient read that overlaps a change is retried.
		h.readFailures.length = 0;
		h.readFailures.push({ error: new Error('Source changed while reading report.py.'), times: 1 });
		// A record whose saved bytes match but whose text is not the accepted
		// text is not an analysis of the accepted change.
		const [snapshot] = (await h.snapshots.capture([h.file('report.py')])).files;
		h.store.setSavedAnalysis(h.file('report.py'), {
			status: 'complete',
			runId: 8,
			snapshot: { ...snapshot, contentHash: 'other text' },
			analyzerVersion: '0.17.6',
			options: {},
			smellTypes: ['T201'],
			findings: [],
			syntaxError: false,
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(h.reviewer.savedOutcome.files[0].status, 'awaitingAnalysis');
		await h.analysed('report.py', 9);
		const saved = await until((outcome) => outcome.files[0]?.status === 'analysed', 'report.py analysed');
		assert.equal(saved.kind, 'pending');
		assert.equal(saved.files[1]?.status, 'awaitingAnalysis');
		await h.analysed('summary.py', 10);
		const complete = await savedOutcome('complete');
		assert.equal(complete.kind === 'complete' && complete.comparison.selected, 'gone');
		assert.deepEqual(complete.kind === 'complete' ? complete.comparison.introduced : undefined, []);
		assert.deepEqual([...h.saves].sort(), [...TARGETS]);
		// A later edit invalidates the obsolete outcome.
		const edit = new vscode.WorkspaceEdit();
		edit.insert(h.uri('report.py'), new vscode.Position(0, 0), '# newer\n');
		await vscode.workspace.applyEdit(edit);
		await savedOutcome('outdated');
	});

	test('analysis failures of the saved change are reported, never as a clean result', async () => {
		// As if Auto Save and its failed analysis finished before applyEdit returned.
		h.setApply(async (edit) => {
			const accepted = await h.accept(['report.py'])(edit);
			await (await vscode.workspace.openTextDocument(h.uri('report.py'))).save();
			h.store.setSavedAnalysis(h.file('report.py'), { status: 'failed', runId: 3, message: 'Ruff crashed.' });
			return accepted;
		});
		observed(await h.reviewer.review(await h.request(undefined, ['report.py'])));
		const failed = await savedOutcome('failed');
		assert.equal(failed.files[0]?.detail, 'Ruff crashed.');
		h.store.setFileState(h.file('report.py'), { kind: 'syntaxError', line: 7, message: 'Unexpected indent' });
		await h.analysed('report.py', 4, [], true);
		const syntax = await until((outcome) => outcome.files[0]?.runId === 4, 'the syntax-error record');
		assert.equal(syntax.kind, 'failed');
		assert.match(syntax.files[0]?.detail ?? '', /could not parse.*Line 7: Unexpected indent/);
		// The same bytes analysed with another smell selection cannot confirm
		// the outcome: the selected rule may simply not have run.
		await h.analysed('report.py', 5, [], false, { options: { extraSmellTypes: ['PLR0914'] } });
		const settings = await savedOutcome('outdated');
		assert.match(settings.files[0]?.detail ?? '', /Analysis settings changed/);
	});
});

// The panel's investigation view and intentions, outside VS Code,
// on prepared application states. Nothing here imports the investigation,
// validation or review implementations: the panel reads shared state only.
import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { ApplicationStandIn } from '../../src/application/standIn';
import type { ApplicationViewState, EvidenceReference, Finding } from '../../src/domain';
import { sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { dispatchIntention } from '../../src/panel/intentions';
import { resultId } from '../../src/panel/investigationSection';
import { investigationView, operationBasis } from '../../src/panel/investigationView';
import { CHECKS_NOTE } from '../../src/panel/suggestionView';
import { parseWebviewMessage } from '../../src/panel/messages';
import { decline, explained, idle, noChange, preparedEvidence, running, suggested, change } from './panelStates';

const folder = path.resolve('/work/project');
const [finding, other] = sampleFindings(folder) as [Finding, Finding];
const view = (state: ApplicationViewState) => {
	const result = investigationView(finding, state);
	assert.ok(result);
	return result;
};
const suggestion = (state: ApplicationViewState) => {
	const section = view(state).suggestion;
	assert.equal(section?.kind, 'suggested');
	return section;
};

suite('panel investigation view', () => {
	test('documentation comes first and nothing is offered without an available application', () => {
		assert.equal(investigationView(finding, { ...idle(finding), available: false }), undefined);
		// State for another finding is never drawn on this one.
		assert.equal(investigationView(finding, explained(other)), undefined);
		const ready = view(idle(finding));
		assert.deepEqual(
			[ready.explain, ready.suggest],
			[
				{ enabled: true, primary: true, basis: 'idle' },
				{ enabled: true, primary: false, basis: 'idle' },
			],
		);
		assert.equal(ready.explanation, undefined);
		assert.equal(ready.documentationSecondary, false);
	});

	test('a conclusion becomes the main content, with cited evidence and uncertainty', () => {
		const result = view(explained(finding));
		assert.equal(result.documentationSecondary, true);
		assert.equal(result.explanation?.kind, 'conclusion');
		assert.match(result.explanation.html, /<code>greet<\/code> writes straight to standard output/);
		assert.deepEqual(
			result.explanation.evidence.map((e) => [e.label, e.description]),
			[
				['print_usage.py:4–5', 'Go to print_usage.py, lines 4 to 5'],
				['print_usage.py:9', 'Go to print_usage.py, line 9'],
			],
		);
		assert.match(result.explanation.uncertaintyHtml ?? '', /may be a script entry point/);
		// The guided next step moves to Suggest change.
		assert.deepEqual([result.explain.primary, result.suggest.primary], [false, true]);
		assert.equal(result.announcements.explanation, 'Explanation ready.');
	});

	test('a decline is a valid result, not an error', () => {
		const result = view(explained(finding, true, decline(finding)));
		assert.equal(result.explanation?.kind, 'decline');
		assert.equal(result.explanation.verdict, 'No change recommended');
		assert.equal(result.explanation.evidence.length, 1);
		assert.equal('uncertaintyHtml' in result.explanation, false);
		assert.equal(result.announcements.explanation, 'No change recommended.');
	});

	test('progress shows the current step, keeps completed steps on cancel and fails with a next step', () => {
		const progress = view(running(finding, 'explanation'));
		assert.deepEqual(progress.explanation, {
			kind: 'running',
			request: 'r1',
			label: 'Explaining…',
			current: 'Found callers of greet',
			steps: progress.explanation?.kind === 'running' ? progress.explanation.steps : [],
		});
		// One investigation at a time: both actions wait, Cancel is in the section.
		assert.deepEqual([progress.explain.enabled, progress.suggest.enabled], [false, false]);

		const steps = running(finding, 'explanation').explanation;
		assert.equal(steps.kind, 'running');
		const cancelled = view({ ...idle(finding), explanation: { kind: 'cancelled', steps: steps.steps.slice(0, 2) } });
		assert.equal(cancelled.explanation?.kind, 'cancelled');
		assert.equal(cancelled.explanation.steps.length, 2);
		// Partial output is never a result, so the documentation stays primary.
		assert.equal(cancelled.documentationSecondary, false);
		assert.equal(cancelled.announcements.explanation, 'Explain cancelled.');

		const failed = view({
			...idle(finding),
			suggestion: { kind: 'failed', message: 'The investigation ran out of time.', steps: [] },
		});
		assert.deepEqual(failed.suggestion, {
			kind: 'failed',
			message: 'The investigation ran out of time.',
			next: 'Try Suggest change again.',
			steps: [],
		});
	});

	test('a suggested change shows its reason, files and passed, failed and not-run checks', () => {
		const ready = suggestion(suggested(finding));
		assert.match(ready.reasonHtml, /Return the greeting/);
		assert.deepEqual(ready.files, ['print_usage.py']);
		assert.deepEqual(
			ready.checks.map((c) => `${c.name}: ${c.statusLabel}`),
			[
				'Python syntax: Passed',
				'Selected finding removed: Passed',
				'No new findings of the selected smell type: Passed',
			],
		);
		assert.equal(ready.checksNote, CHECKS_NOTE);
		assert.deepEqual(ready.preview, { enabled: true });

		const failed = suggestion(suggested(finding, ['passed', 'failed', 'notRun']));
		assert.deepEqual(
			failed.checks.map((c) => [c.statusLabel, c.detail]),
			[
				['Passed', undefined],
				['Failed', 'Ruff still reports T201 at print_usage.py:5.'],
				['Not run', undefined],
			],
		);
		assert.equal(failed.preview.enabled, false);
		assert.match(failed.preview.hint ?? '', /A required check failed/);

		const unchecked = suggestion({ ...suggested(finding), validation: undefined, canPreview: false });
		assert.equal(unchecked.checksPending, 'Checks haven’t run yet.');

		const nothing = view({
			...idle(finding),
			suggestion: { kind: 'completed', result: noChange(finding), dependencies: { files: [] }, current: true },
		});
		assert.equal(nothing.suggestion?.kind, 'noChange');
	});

	test('preview follows the application’s gating, and outdated results say so', () => {
		// All checks passed, but the application says no (e.g. a review is open).
		assert.equal(suggestion(suggested(finding, undefined, { canPreview: false })).preview.enabled, false);
		const stale = suggestion(suggested(finding, undefined, { canPreview: true, current: false }));
		assert.equal(stale.preview.enabled, false);
		assert.equal(stale.outdated, 'The code changed since this suggestion. Suggest change again before previewing.');
		const old = view(explained(finding, false)).explanation;
		assert.equal(
			old?.kind === 'conclusion' && old.outdated,
			'The code changed since this explanation. Explain again for a current one.',
		);
	});

	test('review and saved outcomes are reported as observed, not inferred', () => {
		const base = suggested(finding);
		const proposal =
			base.suggestion.kind === 'completed' && base.suggestion.result.kind === 'suggested'
				? base.suggestion.result.change
				: change(finding);
		const present = (contentHash: string, dirty: boolean) => ({
			file: finding.file,
			kind: 'present' as const,
			contentHash,
			savedHash: 'saved',
			dirty,
		});
		// Native true but nothing changed: not "applied"; false is not "declined".
		const untouched = suggestion({
			...base,
			review: {
				kind: 'observed',
				nativeAccepted: true,
				files: [present(proposal.edits[0]?.originalHash ?? '', false)],
			},
		});
		assert.equal(untouched.review?.text, 'No edits were applied.');
		const unsaved = suggestion({
			...base,
			review: { kind: 'observed', nativeAccepted: false, files: [present('changed', true)] },
		});
		assert.equal(unsaved.review?.text, 'Applied. Save to re-analyse.');

		const savedState: ApplicationViewState = {
			...base,
			savedOutcome: {
				kind: 'complete',
				files: [{ file: finding.file, status: 'analysed' }],
				comparison: { selected: 'gone', introduced: [], retained: [] },
			},
		};
		const gone = suggestion(savedState);
		assert.equal(view(savedState).announcements.suggestion, 'Ruff no longer reports this finding.');
		assert.equal(gone.saved?.text, 'Ruff no longer reports this finding.');
		assert.equal(gone.saved.detail, 'No new findings. This doesn’t prove the code behaves the same.');
	});
});

suite('panel intentions', () => {
	const calls: string[] = [];
	const revealed: EvidenceReference[] = [];
	const application = (state: ApplicationViewState) =>
		new ApplicationStandIn(state, {
			explain: () => (calls.push('explain'), Promise.resolve()),
			suggest: () => (calls.push('suggest'), Promise.resolve()),
			cancel: () => calls.push('cancel'),
			preview: () => (calls.push('preview'), Promise.resolve()),
			revealEvidence: (evidence) => (revealed.push(evidence), Promise.resolve()),
		});
	// The id the page would carry for the state's result in that section.
	const drawn = (state: ApplicationViewState, section = 'suggestion') => {
		const operation = section === 'explanation' ? state.explanation : state.suggestion;
		return operation.kind === 'completed' ? resultId(operation.result) : 0;
	};
	// The run a Cancel button would be drawn for.
	const runningRequest = (state: ApplicationViewState) =>
		[state.explanation, state.suggestion].find((operation) => operation.kind === 'running')?.requestId ?? 'none';
	// A click on a page drawn at revision 1 for `finding`, from `state`.
	const act = (state: ApplicationViewState, action: string | Record<string, unknown>, shown = finding) => {
		const fields = typeof action === 'string' ? { action } : action;
		const message = parseWebviewMessage({
			type: 'action',
			view: 1,
			result: drawn(state, typeof fields.section === 'string' ? fields.section : undefined),
			basis: operationBasis(fields.action === 'explain' ? state.explanation : state.suggestion),
			request: runningRequest(state),
			...fields,
		});
		assert.ok(message?.type === 'action');
		return dispatchIntention(
			application(state),
			{ finding: shown, revision: 1 },
			message as Parameters<typeof dispatchIntention>[2],
		);
	};
	setup(() => {
		calls.length = 0;
		revealed.length = 0;
	});

	test('Explain and Suggest change are independent intentions', async () => {
		await act(idle(finding), 'suggest');
		assert.deepEqual(calls, ['suggest']);
		await act(idle(finding), 'explain');
		assert.deepEqual(calls, ['suggest', 'explain']);
		// While one runs, neither starts another; Cancel reaches the application.
		await act(running(finding, 'explanation'), 'suggest');
		await act(running(finding, 'suggestion'), 'cancel');
		await act(idle(finding), 'cancel');
		// A click drawn for another finding, or queued on a superseded page, does nothing.
		await act(idle(other), 'explain');
		await act(idle(finding), { action: 'explain', view: 0 });
		// A click queued while a run finished: Explain drawn on idle does not run
		// again over the conclusion, and Cancel drawn for run r0 spares run r1.
		await act(explained(finding), { action: 'explain', basis: operationBasis(idle(finding).explanation) });
		await act(running(finding, 'explanation'), { action: 'cancel', request: 'r0' });
		assert.deepEqual(calls, ['suggest', 'explain', 'cancel']);
	});

	test('preview is delegated only when the application allows it', async () => {
		await act(suggested(finding, ['passed', 'failed', 'passed']), 'preview');
		await act(suggested(finding, undefined, { canPreview: false }), 'preview');
		await act(suggested(finding, undefined, { canPreview: true, current: false }), 'preview');
		// A Preview change drawn for an earlier suggestion does nothing.
		await act(suggested(finding), { action: 'preview', result: drawn(suggested(finding)) });
		assert.deepEqual(calls, []);
		await act(suggested(finding), 'preview');
		assert.deepEqual(calls, ['preview']);
	});

	test('evidence links resolve against the current result, never a page-supplied path', async () => {
		await act(explained(finding), { action: 'revealEvidence', section: 'explanation', index: 1 });
		assert.deepEqual(revealed, [preparedEvidence(finding)[1]]);
		await act(explained(finding), { action: 'revealEvidence', section: 'explanation', index: 7 });
		await act(idle(finding), { action: 'revealEvidence', section: 'suggestion', index: 0 });
		// The same index on a replaced result names different evidence: dropped.
		const stale = drawn(explained(finding), 'explanation');
		await act(explained(finding), { action: 'revealEvidence', section: 'explanation', index: 1, result: stale });
		assert.equal(revealed.length, 1);
		for (const bad of [
			{ type: 'action', action: 'revealEvidence', view: 1, result: 1, section: 'explanation', index: -1 },
			{ type: 'action', action: 'revealEvidence', view: 1, result: 1, section: 'documentation', index: 0 },
			{ type: 'action', action: 'revealEvidence', view: 1, section: 'explanation', index: 0 },
			{ type: 'action', action: 'cancel', view: 1 },
			{ type: 'action', action: 'explain', view: 1 },
			{ type: 'action', action: 'revealEvidence', file: '/etc/passwd', startLine: 1, endLine: 1 },
			{ type: 'action', action: 'apply' },
		]) {
			assert.equal(parseWebviewMessage(bad), undefined, JSON.stringify(bad));
		}
	});

	test('the panel and its page reach no provider, fixture, pipeline or network code', () => {
		const sources = path.resolve(__dirname, '../../../src/panel');
		const media = path.resolve(__dirname, '../../../media');
		const files = [
			...readdirSync(sources).map((name) => path.join(sources, name)),
			...readdirSync(media)
				.filter((name) => name.endsWith('.js'))
				.map((name) => path.join(media, name)),
		];
		for (const file of files) {
			const text = readFileSync(file, 'utf8');
			assert.doesNotMatch(
				text,
				/from '\.\.\/(pipeline|providers|investigation|investigationTools|review|ruff)|fixture|\bfetch\(|XMLHttpRequest|WebSocket|https?:\/\/(?!github)/i,
				file,
			);
		}
	});
});

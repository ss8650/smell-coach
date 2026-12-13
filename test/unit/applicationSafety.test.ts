import * as assert from 'node:assert/strict';
import type {
	CandidateValidation,
	InvestigationResult,
	InvestigationService,
	SmellDocumentation,
	SuggestedChange,
} from '../../src/domain';
import { canReview, snapshotsCoverChange } from '../../src/application/validation';
import {
	DEFAULT_RECIPE,
	SCREENING_BUDGET,
	runInvestigation,
	runSuggestion,
	toSuggestedChange,
	type JudgeReply,
} from '../../src/pipeline';
import { memoryTools, scriptedJudge } from '../../src/pipeline/testing/memory';
import { SourceSnapshots, contentHash } from '../../src/snapshots';
import { fixtureProvenance, pythonFinding, explainRequest, suggestRequest } from '../shared/python';

suite('Candidate review preconditions', () => {
	const finding = pythonFinding('/workspace');
	const change: SuggestedChange = {
		finding,
		provenance: fixtureProvenance,
		reason: 'Prepared proposal',
		uncertainty: 'Behavior not verified',
		evidence: [{ file: '/workspace/evidence.py', startLine: 1, endLine: 1 }],
		edits: [{ file: finding.file, originalHash: 'original', replacement: 'value = 1\n', checks: [] }],
	};
	const validation = (): CandidateValidation => ({
		status: 'passed',
		scope: 'completeCandidate',
		candidateFindings: [],
		request: { change, options: {}, analyzerVersion: 'fixture', dependencies: { files: [] }, baseline: [finding] },
		checks: ['syntax', 'selectedFindingRemoved', 'noNewSelectedSmell'].map((id) => ({
			id,
			name: id,
			required: true,
			status: 'passed',
		})),
	});

	test('a passed status cannot override missing, failed or unfinished required checks', () => {
		const result = validation();
		assert.equal(canReview(result), true);
		assert.equal(canReview({ ...result, checks: [] }), false);
		assert.equal(
			canReview({ ...result, checks: result.checks.map((check) => ({ ...check, status: 'notRun' })) }),
			false,
		);
		assert.equal(
			canReview({
				...result,
				checks: [...result.checks, { id: 'extra', name: 'Extra required check', required: true, status: 'failed' }],
			}),
			false,
		);
	});

	test('evidence-only dependencies and clean edit originals are mandatory', () => {
		const source = { file: finding.file, contentHash: 'original', savedHash: 'saved', dirty: false, revision: 0 };
		const evidence = { ...source, file: '/workspace/evidence.py' };
		assert.equal(snapshotsCoverChange(change, { files: [source, evidence] }), true);
		assert.equal(snapshotsCoverChange(change, { files: [source] }), false);
		assert.equal(snapshotsCoverChange(change, { files: [{ ...source, dirty: true }, evidence] }), false);
		assert.equal(snapshotsCoverChange(change, { files: [{ ...source, contentHash: 'newer' }, evidence] }), false);
	});
});

suite('Suggest request contract', () => {
	// A fresh service per call: nothing but the request carries the
	// explanation. The snapshots are the session's one shared instance.
	const files: Record<string, string> = {};
	const snapshots = new SourceSnapshots((file) =>
		Promise.resolve({ content: files[file] ?? '', saved: Buffer.from(files[file] ?? ''), dirty: false }),
	);
	function pipelineService(reply: JudgeReply): InvestigationService {
		const judge = scriptedJudge({ id: 'scripted' }, [reply]);
		return {
			producer: 'contract-test',
			provenanceFor: () => fixtureProvenance,
			async run(request, signal): Promise<InvestigationResult> {
				const { id: requestId, finding } = request;
				if (request.operation === 'explain') {
					const outcome = await runInvestigation({
						...request,
						strategy: { recipe: DEFAULT_RECIPE, modelSteps: 0 },
						tools: memoryTools(files),
						judge,
						budget: SCREENING_BUDGET,
						signal,
					});
					assert.equal(outcome.kind, 'explained');
					// Simplified: a real service captures each file as it reads it.
					const dependencies = await snapshots.capture([...new Set(outcome.evidence.map((span) => span.file))]);
					const { explanation, evidence, steps, provenance } = outcome;
					return {
						requestId,
						kind: 'explained',
						explanation,
						dependencies,
						provenance,
						steps,
						...(explanation.kind === 'conclusion' ? { basis: { explanation, evidence, dependencies } } : {}),
					};
				}
				const basis = request.basedOn;
				assert.ok(basis && (await snapshots.isCurrent(basis.dependencies)));
				const { explanation, evidence } = basis;
				const outcome = await runSuggestion({
					explained: {
						kind: 'explained',
						finding,
						explanation,
						evidence,
						steps: [],
						provenance: explanation.provenance,
						formatRepairs: 0,
					},
					judge,
					deadlineMs: 1_000,
					signal,
				});
				assert.equal(outcome.kind, 'suggested');
				const mapped = toSuggestedChange(outcome, (file) => ({
					text: files[file] ?? '',
					hash: contentHash(files[file] ?? ''),
				}));
				assert.ok(mapped.ok);
				return {
					requestId,
					kind: 'suggestion',
					outcome: { kind: 'suggested', change: mapped.change },
					dependencies: basis.dependencies,
					provenance: outcome.provenance,
					steps: [],
				};
			},
		};
	}

	test('a suggest request is built from an explained result alone', async () => {
		const finding = pythonFinding('/workspace');
		files[finding.file] = 'print("hi")\n';
		const documentation: SmellDocumentation = {
			analyzer: 'ruff',
			analyzerName: 'Ruff',
			analyzerVersion: '0.17.6',
			smellType: 'T201',
			markdown: '# print',
		};
		const explain = pipelineService({
			kind: 'answer',
			answer: {
				kind: 'conclusion',
				text: 'Debug output.',
				uncertainty: '',
				citations: [{ file: finding.file, startLine: 1, endLine: 1 }],
			},
		});
		const signal = new AbortController().signal;
		const noProgress = (): void => undefined;
		const explained = await explain.run(explainRequest(finding, documentation, { files: [] }), signal, noProgress);
		assert.ok(explained.kind === 'explained' && explained.basis);
		// Every shown span, with its text, not only the cited references.
		assert.deepEqual(explained.basis.evidence, [
			{ file: finding.file, startLine: 1, endLine: 2, text: files[finding.file] },
		]);

		const suggest = pipelineService({
			kind: 'answer',
			answer: {
				kind: 'edits',
				reason: 'Remove the debug output.',
				edits: [{ file: finding.file, startLine: 1, endLine: 1, replacement: 'pass' }],
			},
		});
		const request = suggestRequest(finding, documentation, { files: [] }, explained.basis);
		const suggested = await suggest.run(request, signal, noProgress);
		assert.ok(suggested.kind === 'suggestion' && suggested.outcome.kind === 'suggested');
		assert.equal(suggested.outcome.change.edits[0]?.replacement, 'pass\n');
		assert.equal(suggested.provenance.basedOn, explained.basis.explanation.provenance);
		snapshots.dispose();
	});
});

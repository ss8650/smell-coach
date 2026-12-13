// Validate the complete suggested change before preview. The adapters own
// their tools, parsing and finding comparison. This module owns the checks
// shared by both adapters and the freshness of the results.
import * as path from 'node:path';
import {
	AnalyzerError,
	type CandidateValidation,
	type CandidateValidationRequest,
	type CheckResult,
	type Finding,
	type FindingComparison,
	type OriginalFindings,
	type RequiredCandidateCheck,
	type SnapshotService,
	type SyntaxErrorReport,
	type TranslatedAnalysis,
} from '../domain';
import type { ReadSource } from '../snapshots';
import { prepareCandidate, type CandidateFile } from './candidate';

type Check = Pick<CheckResult, 'status' | 'detail'>;
type OpenAnalysis =
	| { readonly kind: 'ready'; analyse(file: string, source: Uint8Array): Promise<TranslatedAnalysis> }
	| { readonly kind: 'notRun'; readonly detail: string };

export interface CandidateChecks {
	readonly analyzer: string;
	readonly syntaxName: string;
	readonly selectedSmellCheckName: string;
	readonly findingKey: (finding: Finding) => string;
	readonly compare: (selected: Finding, before: readonly Finding[], after: readonly Finding[]) => FindingComparison;
	readonly checkSyntax: (folder: string, edited: readonly CandidateFile[], signal: AbortSignal) => Promise<Check>;
	readonly openAnalysis: (request: CandidateValidationRequest, signal: AbortSignal) => Promise<OpenAnalysis>;
	readonly describeSyntaxError: (folder: string, error: SyntaxErrorReport) => string;
	readonly describeUnrelatedFindings?: (smellCode: string, comparison: FindingComparison) => string;
}

class Checks {
	private readonly results = new Map<RequiredCandidateCheck, CheckResult>();
	private readonly names: Record<RequiredCandidateCheck, string>;

	constructor(adapter: CandidateChecks) {
		this.names = {
			syntax: adapter.syntaxName,
			selectedFindingRemoved: 'Selected finding removed',
			noNewSelectedSmell: adapter.selectedSmellCheckName,
		};
		this.set('syntax', { status: 'notRun' });
		this.set('selectedFindingRemoved', { status: 'notRun' });
		this.set('noNewSelectedSmell', { status: 'notRun' });
	}

	set(id: RequiredCandidateCheck, check: Check): void {
		this.results.set(id, { id, name: this.names[id], required: true, ...check });
	}

	notRun(detail: string): void {
		for (const [id, check] of this.results) {
			if (check.status === 'notRun' && check.detail === undefined) this.set(id, { status: 'notRun', detail });
		}
	}

	discard(detail: string): void {
		for (const id of this.results.keys()) this.set(id, { status: 'notRun', detail });
	}

	get list(): readonly CheckResult[] {
		return [...this.results.values()];
	}

	get passed(): boolean {
		return this.list.every((check) => check.status === 'passed');
	}
}

const SYNTAX_FAILURE = 'Not run: the candidate has a syntax error.';

export async function validateCandidate(
	request: CandidateValidationRequest,
	signal: AbortSignal,
	snapshots: SnapshotService,
	adapter: CandidateChecks,
	read?: ReadSource,
): Promise<CandidateValidation> {
	const checks = new Checks(adapter);
	let candidateFindings: readonly Finding[] = [];
	let originalFindings: readonly OriginalFindings[] | undefined;
	const result = (status: CandidateValidation['status']): CandidateValidation => ({
		status,
		request,
		checks: checks.list,
		candidateFindings,
		...(originalFindings === undefined ? {} : { originalFindings }),
		scope: 'completeCandidate',
	});
	try {
		signal.throwIfAborted();
		const currentBefore = await snapshots.isCurrent(request.dependencies);
		signal.throwIfAborted();
		if (!currentBefore) {
			checks.discard('The source changed since this change was suggested. Request a fresh suggestion.');
			return result('failed');
		}
		const prepared = await prepareCandidate(request, read);
		signal.throwIfAborted();
		if (prepared.kind !== 'prepared') {
			checks.discard(prepared.detail);
			return result('failed');
		}

		const { files, workspaceFolder: folder } = prepared;
		const syntax = await adapter.checkSyntax(
			folder,
			files.filter((file) => file.edited),
			signal,
		);
		checks.set('syntax', syntax);
		signal.throwIfAborted();
		if (syntax.status !== 'passed') {
			checks.notRun(
				syntax.status === 'failed' ? SYNTAX_FAILURE : "Not run: the candidate's syntax couldn't be checked.",
			);
			return result('failed');
		}
		const analysis = await adapter.openAnalysis(request, signal);
		signal.throwIfAborted();
		if (analysis.kind === 'notRun') {
			checks.notRun(analysis.detail);
			return result('failed');
		}

		const before: Finding[] = [];
		const after: Finding[] = [];
		const candidateSyntax: SyntaxErrorReport[] = [];
		for (const file of files) {
			const original = await analysis.analyse(file.file, file.original);
			signal.throwIfAborted();
			if (original.syntaxErrors.length > 0) {
				checks.notRun(
					`Not run: ${adapter.analyzer} can't parse the saved ${path.relative(folder, file.file)}, so there is no baseline to compare with.`,
				);
				return result('failed');
			}
			before.push(...original.findings);
			const candidate = file.edited ? await analysis.analyse(file.file, file.candidate) : original;
			signal.throwIfAborted();
			candidateSyntax.push(...candidate.syntaxErrors);
			after.push(...candidate.findings);
		}
		if (candidateSyntax.length > 0) {
			checks.set('syntax', {
				status: 'failed',
				detail: candidateSyntax.map((error) => adapter.describeSyntaxError(folder, error)).join('\n'),
			});
			checks.notRun(SYNTAX_FAILURE);
			return result('failed');
		}

		candidateFindings = after;
		originalFindings = files.map(({ file }) => ({ file, findings: before.filter((finding) => finding.file === file) }));
		checkSelectedSmell(checks, adapter, request.change.finding, before, after);

		const currentAfter = await snapshots.isCurrent(request.dependencies);
		// A cancellation during the final freshness read wins over its result.
		signal.throwIfAborted();
		if (!currentAfter) {
			checks.discard('The source changed while checking. Request a fresh suggestion.');
			candidateFindings = [];
			originalFindings = undefined;
			return result('failed');
		}
		return result(checks.passed ? 'passed' : 'failed');
	} catch (error) {
		if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
			checks.notRun('Not run: checking was cancelled.');
			return result('cancelled');
		}
		const detail =
			error instanceof AnalyzerError
				? error.message
				: `checking failed: ${error instanceof Error ? error.message : String(error)}`;
		checks.notRun(`Not run: ${detail}`);
		return result('failed');
	}
}

function checkSelectedSmell(
	checks: Checks,
	adapter: CandidateChecks,
	selected: Finding,
	before: readonly Finding[],
	after: readonly Finding[],
): void {
	const key = adapter.findingKey(selected);
	if (!before.some((finding) => adapter.findingKey(finding) === key)) {
		checks.set('selectedFindingRemoved', {
			status: 'failed',
			detail: `${adapter.analyzer} doesn't report the selected finding on the saved source. Rescan, then try again.`,
		});
		checks.notRun('Not run: the selected finding has no baseline.');
		return;
	}

	const {
		workspaceFolder: folder,
		smellType: { code },
	} = selected;
	const comparison = adapter.compare(selected, before, after);
	switch (comparison.selected) {
		case 'gone':
			checks.set('selectedFindingRemoved', {
				status: 'passed',
				detail: `${adapter.analyzer} no longer reports ${code} here.`,
			});
			break;
		case 'still':
			checks.set('selectedFindingRemoved', {
				status: 'failed',
				detail: `${adapter.analyzer} still reports the selected ${code} finding.`,
			});
			break;
		case 'nearby':
			checks.set('selectedFindingRemoved', {
				status: 'failed',
				detail: `${adapter.analyzer} still reports ${code} in ${path.relative(folder, selected.file)}; it can't tell whether that is the selected finding.`,
			});
			break;
	}
	const introduced = comparison.introduced.filter((finding) => finding.smellType.code === code);
	const notes = adapter.describeUnrelatedFindings?.(code, comparison) ?? '';
	const where = (finding: Finding) => `${path.relative(folder, finding.file)} line ${finding.range.start.line}`;
	checks.set(
		'noNewSelectedSmell',
		introduced.length === 0
			? { status: 'passed', detail: `No new ${code} findings in the edited files.${notes}` }
			: { status: 'failed', detail: `New ${code} findings: ${introduced.map(where).join(', ')}.${notes}` },
	);
}

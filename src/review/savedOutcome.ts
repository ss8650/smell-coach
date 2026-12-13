import type {
	AnalysisOptions,
	AnalyzerAdapter,
	FileState,
	Finding,
	ObservedReviewFile,
	SavedAnalysisRecord,
	SavedOutcomeFile,
	SavedReviewOutcome,
} from '../domain';

export interface AcceptedFile {
	readonly file: string;
	readonly appliedHash: string;
	readonly originalHash: string;
	// Failed runs carry no snapshot, so only failures after this save boundary count.
	readonly failuresAfter: number | undefined;
}

// A kept file can reuse its baseline findings while its original snapshot holds.
export interface KeptFile {
	readonly file: string;
	readonly contentHash: string;
	readonly savedHash: string;
}

export interface SavedOutcomeInput {
	readonly selected: Finding;
	// An undefined baseline means the original analysis is unavailable.
	readonly baselines: ReadonlyMap<string, readonly Finding[] | undefined>;
	readonly targets: readonly string[];
	readonly accepted: readonly AcceptedFile[];
	readonly kept: readonly KeptFile[];
	readonly observed: readonly ObservedReviewFile[];
	// Only runs using the validated analysis settings can confirm the outcome.
	readonly analysis: { readonly options: AnalysisOptions; readonly analyzerVersion: string };
	readonly savedAnalysis: (file: string) => SavedAnalysisRecord | undefined;
	readonly fileState: (file: string) => FileState | undefined;
	readonly compare: AnalyzerAdapter['compareFindings'];
}

interface Outdated {
	readonly outdated: keyof typeof OUTDATED_DETAIL;
	readonly file: SavedOutcomeFile;
}

const OUTDATED_DETAIL = {
	undone: 'The accepted change was undone.',
	changed: 'The file changed after review. Request a fresh suggestion.',
	settings: 'Analysis settings changed after review, so this result cannot be compared. Request a fresh suggestion.',
	noBaseline:
		'No analysis of this file before the change is available, so findings cannot be compared. Rescan, then request a fresh suggestion.',
	keptChanged: 'An edit target left unchanged in review has changed since. Request a fresh suggestion.',
	deleted: 'The file was deleted after review.',
} as const;

const outdated = (file: string, reason: keyof typeof OUTDATED_DETAIL, dirty: boolean): Outdated => ({
	outdated: reason,
	file: {
		file,
		status: reason === 'deleted' || reason === 'noBaseline' ? 'failed' : dirty ? 'unsaved' : 'awaitingAnalysis',
		detail: OUTDATED_DETAIL[reason],
	},
});

const sameOptions = (a: AnalysisOptions, b: AnalysisOptions) =>
	JSON.stringify([...(a.extraSmellTypes ?? [])].sort()) === JSON.stringify([...(b.extraSmellTypes ?? [])].sort());

// The selected smell type must have run before its absence can count.
export function sameAnalysis(
	record: SavedAnalysisRecord & { status: 'complete' },
	analysis: SavedOutcomeInput['analysis'],
	smellType: string,
): boolean {
	return (
		record.analyzerVersion === analysis.analyzerVersion &&
		sameOptions(record.options, analysis.options) &&
		record.smellTypes.includes(smellType)
	);
}

const compatible = (input: SavedOutcomeInput, record: SavedAnalysisRecord & { status: 'complete' }) =>
	sameAnalysis(record, input.analysis, input.selected.smellType.code);

function fileOutcome(input: SavedOutcomeInput, accepted: AcceptedFile): SavedOutcomeFile | Outdated {
	const observed = input.observed.find((entry) => entry.file === accepted.file);
	if (observed === undefined || observed.kind === 'deleted') return outdated(accepted.file, 'deleted', false);
	if (observed.contentHash !== accepted.appliedHash)
		return outdated(
			accepted.file,
			observed.contentHash === accepted.originalHash ? 'undone' : 'changed',
			observed.dirty,
		);
	if (observed.dirty) return { file: accepted.file, status: 'unsaved' };
	const savedHash = observed.savedHash;
	const record = input.savedAnalysis(accepted.file);
	// A concurrent save or external write can pair the accepted buffer with older bytes.
	if (
		record?.status === 'complete' &&
		record.snapshot.savedHash === savedHash &&
		record.snapshot.contentHash === accepted.appliedHash
	) {
		if (!compatible(input, record)) return outdated(accepted.file, 'settings', false);
		if (!record.syntaxError) return { file: accepted.file, status: 'analysed', savedHash, runId: record.runId };
		const state = input.fileState(accepted.file);
		const where = state?.kind === 'syntaxError' ? ` Line ${state.line}: ${state.message}` : '';
		return {
			file: accepted.file,
			status: 'failed',
			savedHash,
			runId: record.runId,
			detail: `The analyzer could not parse the saved file.${where}`,
		};
	}
	// Run IDs mark completion. A pre-save run that finishes later can look
	// like a failure of the saved change until the save's re-analysis replaces it.
	if (record?.status === 'failed' && accepted.failuresAfter !== undefined && record.runId > accepted.failuresAfter)
		return { file: accepted.file, status: 'failed', savedHash, runId: record.runId, detail: record.message };
	return { file: accepted.file, status: 'awaitingAnalysis', savedHash };
}

function keptOutcome(input: SavedOutcomeInput, kept: KeptFile): Outdated | undefined {
	const observed = input.observed.find((entry) => entry.file === kept.file);
	if (observed === undefined || observed.kind === 'deleted') return outdated(kept.file, 'deleted', false);
	if (observed.contentHash !== kept.contentHash || observed.savedHash !== kept.savedHash)
		return outdated(kept.file, 'keptChanged', observed.dirty);
	return undefined;
}

// If the proposal edits only other files, check the selected file against its
// original snapshot to confirm whether the finding is still reported.
function selectedOutcome(input: SavedOutcomeInput): {
	file: SavedOutcomeFile | Outdated;
	findings?: readonly Finding[];
} {
	const file = input.selected.file;
	const kept = input.kept.find((entry) => entry.file === file);
	const record = input.savedAnalysis(file);
	const savedHash = kept ? { savedHash: kept.savedHash } : {};
	if (record?.status === 'failed')
		return { file: { file, status: 'failed', ...savedHash, runId: record.runId, detail: record.message } };
	if (
		kept === undefined ||
		record?.status !== 'complete' ||
		record.snapshot.savedHash !== kept.savedHash ||
		record.snapshot.contentHash !== kept.contentHash
	)
		return { file: { file, status: 'awaitingAnalysis', ...savedHash } };
	if (!compatible(input, record)) return { file: outdated(file, 'settings', false) };
	if (record.syntaxError)
		return {
			file: {
				file,
				status: 'failed',
				...savedHash,
				runId: record.runId,
				detail: 'The analyzer could not parse the selected file.',
			},
		};
	return { file: { file, status: 'analysed', ...savedHash, runId: record.runId }, findings: record.findings };
}

export function deriveSavedOutcome(input: SavedOutcomeInput): SavedReviewOutcome {
	const results = input.accepted.map((accepted) => fileOutcome(input, accepted));
	const keptChanges = input.kept.flatMap((kept) => keptOutcome(input, kept) ?? []);
	const selectedFile = input.selected.file;
	const selected =
		input.targets.includes(selectedFile) || keptChanges.some((entry) => entry.file.file === selectedFile)
			? undefined
			: selectedOutcome(input);
	const all = [...results, ...keptChanges, ...(selected ? [selected.file] : [])];
	if (all.some((result) => 'outdated' in result))
		return { kind: 'outdated', files: all.map((result) => ('outdated' in result ? result.file : result)) };
	const files = all.filter((result): result is SavedOutcomeFile => !('outdated' in result));
	const selectedAnalysis = selected?.findings;
	if (files.some((file) => file.status === 'failed')) return { kind: 'failed', files };
	if (files.some((file) => file.status !== 'analysed')) return { kind: 'pending', files };
	// An unknown original is never an empty one: comparing against it would
	// call the finding gone, or existing findings new.
	const compared = [...new Set([...input.targets, selectedFile])];
	const unknown = compared.filter((file) => input.baselines.get(file) === undefined);
	if (unknown.length > 0)
		return {
			kind: 'outdated',
			files: [
				...files.map((entry) =>
					unknown.includes(entry.file) ? outdated(entry.file, 'noBaseline', false).file : entry,
				),
				...unknown
					.filter((file) => !files.some((entry) => entry.file === file))
					.map((file) => outdated(file, 'noBaseline', false).file),
			],
		};
	const baselineOf = (file: string) => input.baselines.get(file) ?? [];
	// Edit targets left unchanged (and still unchanged) keep their baseline findings.
	const after = input.targets.flatMap((target) => {
		const record = input.savedAnalysis(target);
		return files.some((file) => file.file === target) && record?.status === 'complete'
			? record.findings
			: baselineOf(target);
	});
	const before = input.targets.flatMap(baselineOf);
	if (selectedAnalysis !== undefined) {
		const baseline = baselineOf(selectedFile);
		before.push(
			...(baseline.some((finding) => finding.id === input.selected.id) ? baseline : [...baseline, input.selected]),
		);
		after.push(...selectedAnalysis);
	}
	return { kind: 'complete', files, comparison: input.compare(input.selected, before, after) };
}

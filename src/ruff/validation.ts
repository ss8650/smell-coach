import * as path from 'node:path';
import {
	AnalyzerError,
	type CandidateValidationRequest,
	type CandidateValidator,
	type FindingComparison,
	type SnapshotService,
} from '../domain';
import type { ReadSource } from '../snapshots';
import type { CandidateFile } from '../validation/candidate';
import { validateCandidate, type CandidateChecks } from '../validation/validate';
import { runProcess, type ProcessResult, type RunProcess } from '../process';
import { RuffCli } from './cli';
import { checkPythonSyntax, findPython, type FindPython } from './pythonSyntax';
import { compareRuffFindings, groupKey } from './recognise';
import { PREVIEW_NOTE, translateRuff } from './translate';

const RUFF_TIMEOUT_MS = 60_000;

export interface RuffCandidateValidatorOptions {
	// The extension session's shared snapshots, so freshness agrees with review.
	readonly snapshots: SnapshotService;
	readonly cli?: RuffCli;
	readonly read?: ReadSource;
	readonly findPython?: FindPython;
	readonly run?: RunProcess;
}

export class RuffCandidateValidator implements CandidateValidator {
	private readonly cli: RuffCli;
	private readonly findPython: FindPython;
	private readonly run: RunProcess;

	constructor(private readonly options: RuffCandidateValidatorOptions) {
		this.cli = options.cli ?? new RuffCli();
		this.findPython = options.findPython ?? findPython;
		this.run = options.run ?? runProcess;
	}

	validate(request: CandidateValidationRequest, signal: AbortSignal) {
		return validateCandidate(request, signal, this.options.snapshots, this.checks, this.options.read);
	}

	private readonly checks: CandidateChecks = {
		analyzer: 'Ruff',
		syntaxName: 'Python syntax',
		selectedSmellCheckName: 'No new findings of the selected smell type',
		findingKey: groupKey,
		compare: compareRuffFindings,
		checkSyntax: (folder, edited, signal) => this.checkSyntax(folder, edited, signal),
		openAnalysis: (request, signal) => this.openAnalysis(request, signal),
		describeSyntaxError: (folder, error) => `Ruff can't parse ${located(folder, error)}`,
		describeUnrelatedFindings,
	};

	private async checkSyntax(
		folder: string,
		edited: readonly CandidateFile[],
		signal: AbortSignal,
	): ReturnType<CandidateChecks['checkSyntax']> {
		const python = await this.findPython(folder);
		const syntax = await checkPythonSyntax(
			python,
			folder,
			edited.map((file) => ({ file: file.file, source: file.candidate })),
			signal,
			this.run,
		);
		if (syntax.kind === 'notRun') return { status: 'notRun', detail: syntax.detail };
		const errors = syntax.results.flatMap((verdict) => (verdict.ok ? [] : [verdict]));
		return errors.length > 0
			? { status: 'failed', detail: errors.map((error) => located(folder, error)).join('\n') }
			: { status: 'passed', detail: `Python compiled ${count(edited.length, 'edited file')} without running it.` };
	}

	// Compare saved originals and candidates using the same rules as the scan.
	private async openAnalysis(
		request: CandidateValidationRequest,
		signal: AbortSignal,
	): ReturnType<CandidateChecks['openAnalysis']> {
		const folder = request.change.finding.workspaceFolder;
		const code = request.change.finding.smellType.code;
		let executable: string;
		let version: string;
		let selection;
		try {
			executable = await this.cli.find(folder);
			version = await this.cli.version(executable, folder);
			selection = await this.cli.select(executable, folder, version, request.options.extraSmellTypes ?? []);
		} catch (error) {
			return { kind: 'notRun', detail: `Not run: ${ruffMessage(error)}` };
		}
		signal.throwIfAborted();
		if (version !== request.analyzerVersion) {
			return {
				kind: 'notRun',
				detail: `Not run: the project's Ruff is now ${version}, but the finding came from ${request.analyzerVersion}. Rescan, then request a fresh suggestion.`,
			};
		}
		const codes = selection.smellTypes.map((type) => type.code);
		if (!codes.includes(code)) {
			return { kind: 'notRun', detail: `Not run: the project's Ruff can't check ${code}.` };
		}
		const args = [
			'check',
			'--isolated',
			'--no-cache',
			...(selection.preview ? ['--preview'] : []),
			'--select',
			codes.join(','),
			'--output-format',
			'json',
		];
		const analyse = async (file: string, source: Uint8Array) => {
			let output: ProcessResult;
			try {
				output = await this.run(executable, [...args, '--stdin-filename', file, '-'], {
					cwd: folder,
					input: source,
					timeoutMs: RUFF_TIMEOUT_MS,
					signal,
				});
			} catch (error) {
				if ((error as Error).name === 'AbortError') throw error;
				const errno = (error as NodeJS.ErrnoException).code;
				throw errno === 'ENOENT' || errno === 'EACCES'
					? new AnalyzerError('analyzerMissing', "Ruff isn't installed in this project's environment.")
					: new AnalyzerError('analyzerFailed', `Ruff failed: it didn't finish: ${(error as Error).message}`);
			}
			// Exit status 1 only means findings; translateRuff rejects real
			// failures (other statuses, unreadable files, invalid output).
			return translateRuff({
				request: { workspaceFolder: folder, target: { kind: 'files', files: [file] }, options: request.options },
				analyzerVersion: version,
				smellTypes: codes,
				smellTypeCatalog: selection.smellTypes,
				skippedSmellTypes: selection.skipped,
				...(selection.preview ? { analysisNote: PREVIEW_NOTE } : {}),
				analysedFiles: [file],
				...output,
			});
		};
		return { kind: 'ready', analyse };
	}
}

function describeUnrelatedFindings(code: string, comparison: FindingComparison): string {
	const others = comparison.introduced.filter((finding) => finding.smellType.code !== code).length;
	const existing = comparison.retained.filter((finding) => finding.smellType.code !== code).length;
	const notes = [
		others > 0 ? `${count(others, 'new finding')} of other smell types.` : '',
		existing > 0 ? `${count(existing, 'existing unrelated finding')} remain${existing === 1 ? 's' : ''}.` : '',
	]
		.filter(Boolean)
		.join(' ');
	return notes ? ` ${notes}` : '';
}

const ruffMessage = (error: unknown): string =>
	error instanceof AnalyzerError ? error.message : `Ruff failed: ${(error as Error).message}`;

const located = (folder: string, error: { file: string; line?: number; message: string }) =>
	`${path.relative(folder, error.file)}${error.line === undefined ? '' : ` line ${error.line}`}: ${error.message}`;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

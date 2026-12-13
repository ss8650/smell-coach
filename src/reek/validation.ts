import * as path from 'node:path';
import type { CandidateValidationRequest, CandidateValidator, SnapshotService } from '../domain';
import { runProcess } from '../process';
import { validateCandidate, type CandidateChecks } from '../validation/validate';
import { bundleCommand, compareReekFindings, reekKey, reekVersion, REEK_TIMEOUT_MS, translateReek } from './adapter';

const checks: CandidateChecks = {
	analyzer: 'Reek',
	syntaxName: 'Ruby syntax',
	selectedSmellCheckName: 'No new findings of this smell type',
	findingKey: reekKey,
	compare: compareReekFindings,
	describeSyntaxError: (folder, error) => `Reek can't parse ${path.relative(folder, error.file)}.`,

	async checkSyntax(folder, edited, signal) {
		// `ruby -c` compiles standard input without running it.
		const errors: string[] = [];
		for (const file of edited) {
			const check = await runProcess('ruby', ['-c'], {
				cwd: folder,
				input: file.candidate,
				timeoutMs: REEK_TIMEOUT_MS,
				signal,
			});
			if (check.exitCode !== 0) {
				errors.push(`${path.relative(folder, file.file)}: ${check.stderr.trim().replace(/^-:/gm, 'line ')}`);
			}
		}
		return errors.length > 0
			? { status: 'failed', detail: errors.join('\n') }
			: {
					status: 'passed',
					detail: `Ruby compiled ${edited.length} edited file${edited.length === 1 ? '' : 's'} without running it.`,
				};
	},

	async openAnalysis(request, signal) {
		const folder = request.change.finding.workspaceFolder;
		const version = await reekVersion(folder);
		if (version !== request.analyzerVersion) {
			return {
				kind: 'notRun',
				detail: `Not run: the project's Reek is now ${version}, but the finding came from ${request.analyzerVersion}. Rescan.`,
			};
		}
		return {
			kind: 'ready',
			async analyse(file, source) {
				const output = await runProcess(
					...bundleCommand(['reek', '--format', 'json', '--stdin-filename', path.relative(folder, file)]),
					{ cwd: folder, input: source, timeoutMs: REEK_TIMEOUT_MS, signal },
				);
				return translateReek({
					request: { workspaceFolder: folder, target: { kind: 'files', files: [file] }, options: request.options },
					analyzerVersion: version,
					smellTypes: [],
					analysedFiles: [file],
					...output,
				});
			},
		};
	},
};

export class ReekCandidateValidator implements CandidateValidator {
	constructor(private readonly options: { readonly snapshots: SnapshotService }) {}

	validate(request: CandidateValidationRequest, signal: AbortSignal) {
		return validateCandidate(request, signal, this.options.snapshots, checks);
	}
}

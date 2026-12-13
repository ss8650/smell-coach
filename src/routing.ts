import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { AnalyzerSelection, CandidateValidator, Finding, SnapshotService } from './domain';
import { createReekAdapter, REEK_ID } from './reek/adapter';
import { ReekCandidateValidator } from './reek/validation';
import { createRuffAdapter, RuffCandidateValidator } from './ruff';

function usesReek(folder: string): boolean {
	try {
		return /\breek\b/.test(readFileSync(path.join(folder, 'Gemfile'), 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

export interface AnalyzerRouting extends AnalyzerSelection {
	readonly validator: CandidateValidator;
}

export function createAnalyzerRouting(snapshots: SnapshotService): AnalyzerRouting {
	const ruff = { adapter: createRuffAdapter(), validator: new RuffCandidateValidator({ snapshots }) };
	const reek = { adapter: createReekAdapter(), validator: new ReekCandidateValidator({ snapshots }) };
	const forFinding = (finding: Finding) => (finding.smellType.analyzer === REEK_ID ? reek : ruff);
	return {
		name: 'Analyzer',
		languages: [...ruff.adapter.languages, ...reek.adapter.languages],
		forFolder: (folder) => (usesReek(folder) ? reek : ruff).adapter,
		forFinding: (finding) => forFinding(finding).adapter,
		validator: {
			validate: (request, signal) => forFinding(request.change.finding).validator.validate(request, signal),
		},
	};
}

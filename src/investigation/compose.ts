import * as vscode from 'vscode';
import type { InvestigationService, SnapshotService } from '../domain';
import { createVscodeTools } from '../investigationTools';
import { EMPTY_RECIPE, SCREENING_BUDGET } from '../pipeline';
import { readSavedSource } from '../snapshots';
import { providerJudges, type ApiKeyLookup, type ResolvedProvider } from './judges';
import { createPipelineInvestigation, type PipelineInvestigationDeps } from './pipelineInvestigation';

export interface PipelineComposition {
	readonly snapshots: SnapshotService;
	readonly recipesFor: PipelineInvestigationDeps['recipesFor'];
	// Read for every request.
	readonly provider: () => ResolvedProvider;
	readonly apiKey: ApiKeyLookup;
	readonly fetch?: typeof globalThis.fetch;
	// Tinkering only: no recipe steps, so the model chooses every step, with a
	// larger budget than the screening one.
	readonly modelDirected?: boolean;
}

const MODEL_DIRECTED_BUDGET = {
	...SCREENING_BUDGET,
	maxToolCalls: 12,
	maxEvidenceChars: 40_000,
	deadlineMs: 300_000,
};

export function createVscodePipelineInvestigation(composition: PipelineComposition): InvestigationService {
	return createPipelineInvestigation({
		toolsFor: createVscodeTools,
		createJudge: providerJudges(composition.provider, composition.apiKey, composition.fetch),
		model: () => composition.provider().profile,
		recipesFor: composition.modelDirected ? () => ({ recipeFor: () => EMPTY_RECIPE }) : composition.recipesFor,
		snapshots: composition.snapshots,
		readText: editorText,
		budget: composition.modelDirected ? MODEL_DIRECTED_BUDGET : SCREENING_BUDGET,
	});
}

// Read the same text EditorSnapshots hashes.
async function editorText(file: string): Promise<string> {
	const document = vscode.workspace.textDocuments.find(
		(entry) => entry.uri.scheme === 'file' && entry.uri.fsPath === file,
	);
	return document?.getText() ?? (await readSavedSource(file)).content;
}

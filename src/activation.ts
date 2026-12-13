import * as path from 'node:path';
import * as vscode from 'vscode';
import { ApplicationStandIn } from './application/standIn';
import type * as Development from './development';
import type { FindingsStore, FindingApplication, InvestigationService } from './domain';
import { createFindingApplication } from './investigation/application';
import { createVscodePipelineInvestigation } from './investigation/compose';
import type { ModelSettingsHandle } from './modelSettings';
import { outputChannel } from './output';
import { revealEvidence } from './panel';
import { NativeChangeReviewer, type ReviewGuards } from './review';
import type { AnalyzerRouting } from './routing';
import type { EditorSnapshots } from './snapshots/editor';
import type { NativeSnapshotGuards } from './snapshots/nativeGuard';

// Fixture path is absolute or relative to the extension directory.
export const FIXTURE_ENV = 'SMELL_COACH_FIXTURE';
// Development hosts only: the model chooses every step, with a larger budget.
export const MODEL_DIRECTED_ENV = 'SMELL_COACH_MODEL_DIRECTED';
export const FIXTURE_STEP_DELAY_ENV = 'SMELL_COACH_FIXTURE_STEP_DELAY_MS';
const DEFAULT_STEP_DELAY_MS = 400;

export interface TestTransport {
	fetch: typeof globalThis.fetch | undefined;
}

export interface CompositionServices {
	readonly store: FindingsStore;
	readonly snapshots: EditorSnapshots;
	readonly guards: NativeSnapshotGuards;
}

export interface InvestigationComposition {
	readonly investigation: InvestigationService;
	readonly guards?: (guards: ReviewGuards) => ReviewGuards;
	readonly applyEdit?: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;
}

export interface ActivationOptions {
	readonly createApplication?: (services: CompositionServices) => FindingApplication;
	// Omit to use the model pipeline.
	readonly investigation?: (services: CompositionServices) => InvestigationComposition | undefined;
	readonly development?: Development.DevelopmentHandle;
}

const noNetworkInTests: typeof globalThis.fetch = () =>
	Promise.reject(new TypeError('fetch failed: network access is disabled in extension tests'));

export function composeApplication(
	context: vscode.ExtensionContext,
	services: CompositionServices,
	analyzers: AnalyzerRouting,
	settings: ModelSettingsHandle,
	options: ActivationOptions,
): { application: FindingApplication; transport?: TestTransport } {
	const override = options.createApplication?.(services);
	if (override !== undefined) return { application: override };

	const transport: TestTransport | undefined =
		options.investigation === undefined && context.extensionMode === vscode.ExtensionMode.Test
			? { fetch: undefined }
			: undefined;
	const fetch: typeof globalThis.fetch | undefined = transport
		? (input, init) => (transport.fetch ?? noNetworkInTests)(input, init)
		: undefined;
	const { store, snapshots, guards } = services;
	const composition: InvestigationComposition | undefined =
		options.investigation === undefined
			? {
					investigation: createVscodePipelineInvestigation({
						snapshots,
						recipesFor: (finding) => analyzers.forFinding(finding),
						provider: settings.provider,
						apiKey: settings.apiKey,
						...(fetch === undefined ? {} : { fetch }),
						modelDirected:
							context.extensionMode === vscode.ExtensionMode.Development && process.env[MODEL_DIRECTED_ENV] === '1',
					}),
				}
			: options.investigation(services);
	if (composition === undefined) return { application: new ApplicationStandIn() };
	const reviewer = new NativeChangeReviewer({
		store,
		snapshots,
		guards: composition.guards?.(guards) ?? guards,
		compare: (selected, before, after) => analyzers.forFinding(selected).compareFindings(selected, before, after),
		...(composition.applyEdit ? { applyEdit: composition.applyEdit } : {}),
	});
	context.subscriptions.push(reviewer);
	const application = createFindingApplication({
		store,
		snapshots,
		investigation: composition.investigation,
		validator: analyzers.validator,
		reviewer,
		navigate: async (evidence) => {
			await revealEvidence(evidence);
		},
	});
	return transport === undefined ? { application } : { application, transport };
}

export async function developmentOptions(context: vscode.ExtensionContext): Promise<ActivationOptions> {
	const fixture = process.env[FIXTURE_ENV];
	if (context.extensionMode === vscode.ExtensionMode.Production || !fixture) return {};
	const log = (message: string) => {
		outputChannel().info(message);
	};
	let development: typeof Development;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		development = require(context.asAbsolutePath(path.join('dist', 'development.js'))) as typeof Development;
	} catch (error) {
		log(`Fixture development: dist/development.js is missing; run npm run bundle. ${(error as Error).message}`);
		return {};
	}
	const delay = Number(process.env[FIXTURE_STEP_DELAY_ENV] ?? DEFAULT_STEP_DELAY_MS);
	const composition = await development.fixtureDevelopment({
		fixture: path.resolve(context.extensionPath, fixture),
		folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
		stepDelayMs: Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_STEP_DELAY_MS,
		log,
		applyEdit: (edit) => vscode.workspace.applyEdit(edit),
	});
	if (composition === undefined) return {};
	return {
		development: composition.handle,
		investigation: ({ snapshots }) => ({
			investigation: composition.investigation(snapshots),
			guards: composition.guards,
			applyEdit: composition.applyEdit,
		}),
	};
}

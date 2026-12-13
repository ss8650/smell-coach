import * as vscode from 'vscode';
import { composeApplication, developmentOptions, type ActivationOptions, type TestTransport } from './activation';
import { registerApplication } from './application/registration';
import { createAnalysisService, registerAnalysis } from './analysis';
import type { DevelopmentHandle } from './development';
import { registerDiagnostics } from './diagnostics';
import { GatedFindingsStore, registerEnablement } from './enablement';
import type { FindingsStore, FindingApplication } from './domain';
import { registerModelSettings } from './modelSettings';
import { registerOutput } from './output';
import { registerPanel } from './panel';
import type { DocumentationPanel } from './panel/controller';
import { createAnalyzerRouting } from './routing';
import { EditorSnapshots } from './snapshots/editor';
import { NativeSnapshotGuards } from './snapshots/nativeGuard';
import { registerStatusBar } from './statusBar';
import { registerTree } from './tree';
import type { FindingsTreeProvider } from './tree/provider';

export { FIXTURE_ENV, FIXTURE_STEP_DELAY_ENV, MODEL_DIRECTED_ENV } from './activation';
export type { ActivationOptions, CompositionServices, InvestigationComposition, TestTransport } from './activation';

// Extension-host tests access bundled instances through the activation result.
export interface SmellCoachInternals {
	readonly application: FindingApplication;
	readonly snapshots: EditorSnapshots;
	readonly guards: NativeSnapshotGuards;
	readonly store: FindingsStore;
	readonly tree: FindingsTreeProvider;
	readonly panel: DocumentationPanel;
	readonly development?: DevelopmentHandle;
	// A test host must supply a fake fetch to exercise the pipeline.
	readonly transport?: TestTransport;
}

export async function activate(context: vscode.ExtensionContext): Promise<SmellCoachInternals | undefined> {
	return activateWithServices(context, await developmentOptions(context));
}

export function activateWithServices(
	context: vscode.ExtensionContext,
	options: ActivationOptions = {},
): SmellCoachInternals | undefined {
	registerOutput(context);
	const settings = registerModelSettings(context);
	const snapshots = new EditorSnapshots();
	const guards = new NativeSnapshotGuards(snapshots);
	const analyzers = createAnalyzerRouting(snapshots);
	const store = createAnalysisService({ analyzers });
	const { application, transport } = composeApplication(
		context,
		{ store, snapshots, guards },
		analyzers,
		settings,
		options,
	);
	context.subscriptions.push(snapshots, guards, application);
	registerApplication(context, application);
	context.subscriptions.push(store);

	// Turned off, the tree, status bar and diagnostics see no findings; the
	// application and panel keep the real store.
	const enablement = registerEnablement(context);
	const shown = new GatedFindingsStore(store, enablement);
	context.subscriptions.push(shown);
	const tree = registerTree(context, shown, () => enablement.enabled);
	registerStatusBar(context, shown, enablement);
	const panel = registerPanel(context, store, application);
	registerDiagnostics(context, shown, application);
	// Last, so every feature is listening when the first workspace scan starts.
	registerAnalysis(context, store);
	return context.extensionMode === vscode.ExtensionMode.Test
		? {
				store,
				tree,
				panel,
				application,
				snapshots,
				guards,
				...(options.development ? { development: options.development } : {}),
				...(transport ? { transport } : {}),
			}
		: undefined;
}

export function deactivate(): void {
	// Nothing to do: everything is disposed through context.subscriptions.
}

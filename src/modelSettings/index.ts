import * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../contributions';
import {
	API_KEY_ENV,
	API_KEY_SECRET,
	apiKeyFrom,
	describeProvider,
	resolveProvider,
	type ApiKeyLookup,
	type ProviderPreset,
	type ResolvedProvider,
} from '../investigation/judges';
import { outputChannel } from '../output';

export interface ModelSettingsHandle {
	readonly provider: () => ResolvedProvider;
	readonly apiKey: ApiKeyLookup;
}

// The launch configurations override the preset without changing user settings.
export const PROVIDER_ENV = 'SMELL_COACH_MODEL_PROVIDER';

// Development-only override for testing model-chosen investigation steps.
export const MODEL_STEPS_ENV = 'SMELL_COACH_MODEL_STEPS';

export function currentProvider(override?: ProviderPreset, modelSteps?: number): ResolvedProvider {
	const config = vscode.workspace.getConfiguration(SETTINGS.section);
	const resolved = resolveProvider({
		provider: override ?? config.get<ProviderPreset>(SETTINGS.modelProvider, 'local'),
		baseUrl: config.get<string>(SETTINGS.modelBaseUrl, ''),
		model: config.get<string>(SETTINGS.modelName, ''),
	});
	if (modelSteps === undefined) return resolved;
	return {
		...resolved,
		profile: { ...resolved.profile, mechanicsEvidence: `env:${MODEL_STEPS_ENV}`, modelSteps },
	};
}

export function registerModelSettings(context: vscode.ExtensionContext): ModelSettingsHandle {
	const development = context.extensionMode !== vscode.ExtensionMode.Production;
	const fromEnv = development ? process.env[PROVIDER_ENV] : undefined;
	const override: ProviderPreset | undefined = fromEnv === 'local' || fromEnv === 'hosted' ? fromEnv : undefined;
	const stepsEnv = development ? Number.parseInt(process.env[MODEL_STEPS_ENV] ?? '', 10) : Number.NaN;
	const modelSteps = Number.isInteger(stepsEnv) && stepsEnv > 0 ? stepsEnv : undefined;
	const provider = () => currentProvider(override, modelSteps);
	const log = () => {
		const source =
			(override ? ` (from ${PROVIDER_ENV})` : '') +
			(modelSteps ? `, model may choose ${modelSteps} step(s) (from ${MODEL_STEPS_ENV})` : '');
		outputChannel().info(`Explain and Suggest change use: ${describeProvider(provider())}${source}.`);
	};
	log();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${SETTINGS.section}.model`)) log();
		}),
		vscode.commands.registerCommand(COMMANDS.setApiKey, async () => {
			const key = await vscode.window.showInputBox({
				title: 'SmellCoach: API key for the hosted model',
				prompt:
					'Stored in VS Code SecretStorage, never in settings. Used only when smellCoach.model.provider is hosted.',
				password: true,
				ignoreFocusOut: true,
				placeHolder: 'sk-…',
			});
			if (key === undefined) return;
			const trimmedKey = key.trim();
			if (trimmedKey === '') {
				void vscode.window.showWarningMessage('No API key entered; nothing was stored.');
				return;
			}
			await context.secrets.store(API_KEY_SECRET, trimmedKey);
			void vscode.window.showInformationMessage(
				provider().needsKey
					? 'API key stored.'
					: 'API key stored. Set smellCoach.model.provider to hosted to use it; the local model needs no key.',
			);
		}),
		vscode.commands.registerCommand(COMMANDS.clearApiKey, async () => {
			await context.secrets.delete(API_KEY_SECRET);
			void vscode.window.showInformationMessage('API key removed.');
		}),
	);
	const env = development ? { [API_KEY_ENV]: process.env[API_KEY_ENV] } : {};
	return { provider, apiKey: apiKeyFrom(context.secrets, env) };
}

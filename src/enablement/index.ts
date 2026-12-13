import * as vscode from 'vscode';
import { COMMANDS, ENABLED_CONTEXT_KEY, SETTINGS } from '../contributions';
import { Emitter } from '../events';
import type { EnabledState } from './gate';

export { GatedFindingsStore, type EnabledState } from './gate';

const read = (): boolean => vscode.workspace.getConfiguration(SETTINGS.section).get<boolean>(SETTINGS.enabled, true);

// Update the highest-precedence configured scope, defaulting to user settings.
async function write(enabled: boolean): Promise<void> {
	const config = vscode.workspace.getConfiguration(SETTINGS.section);
	const inspected = config.inspect<boolean>(SETTINGS.enabled);
	const target =
		inspected?.workspaceFolderValue !== undefined
			? vscode.ConfigurationTarget.WorkspaceFolder
			: inspected?.workspaceValue !== undefined
				? vscode.ConfigurationTarget.Workspace
				: vscode.ConfigurationTarget.Global;
	await config.update(SETTINGS.enabled, enabled, target);
}

export class Enablement implements EnabledState {
	private readonly emitter = new Emitter<void>();
	private readonly subscriptions: vscode.Disposable[];
	private current = read();
	readonly onDidChange = this.emitter.event;

	constructor() {
		void this.publishContext();
		this.subscriptions = [
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (!event.affectsConfiguration(`${SETTINGS.section}.${SETTINGS.enabled}`)) return;
				const next = read();
				if (next === this.current) return;
				this.current = next;
				void this.publishContext();
				this.emitter.fire();
			}),
			vscode.commands.registerCommand(COMMANDS.turnOff, () => write(false)),
			vscode.commands.registerCommand(COMMANDS.turnOn, () => write(true)),
		];
	}

	get enabled(): boolean {
		return this.current;
	}

	private async publishContext(): Promise<void> {
		await vscode.commands.executeCommand('setContext', ENABLED_CONTEXT_KEY, this.current);
	}

	dispose(): void {
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.emitter.dispose();
	}
}

export function registerEnablement(context: vscode.ExtensionContext): Enablement {
	const enablement = new Enablement();
	context.subscriptions.push(enablement);
	return enablement;
}

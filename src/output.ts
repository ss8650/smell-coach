import * as vscode from 'vscode';
import { COMMANDS, OUTPUT_CHANNEL_NAME } from './contributions';

let channel: vscode.LogOutputChannel | undefined;

export function outputChannel(): vscode.LogOutputChannel {
	channel ??= vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
	return channel;
}

export function registerOutput(context: vscode.ExtensionContext): void {
	const created = outputChannel();
	context.subscriptions.push(
		created,
		{
			dispose: () => {
				channel = undefined;
			},
		},
		vscode.commands.registerCommand(COMMANDS.showOutput, () => {
			created.show(true);
		}),
	);
}

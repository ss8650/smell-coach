// Shared by the extension-host tests.
import * as vscode from 'vscode';

// vscode.Event and the domain's Event both fit.
export type Subscribe<T> = (listener: (value: T) => void) => { dispose(): void };

// Resolves with the first event value that matches. Fails naming what it
// waited for, so a hang says which wait it was.
export function nextEvent<T>(
	event: Subscribe<T>,
	matches: (value: T) => boolean,
	what: string,
	timeoutMs = 10_000,
): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			subscription.dispose();
			reject(new Error(`Timed out waiting for ${what}.`));
		}, timeoutMs);
		const subscription = event((value) => {
			if (matches(value)) {
				clearTimeout(timer);
				subscription.dispose();
				resolve(value);
			}
		});
	});
}

// Resolves once the condition holds: now, or after one of the events.
export function waitFor(
	event: Subscribe<unknown>,
	condition: () => boolean,
	what: string,
	timeoutMs = 10_000,
): Promise<void> {
	if (condition()) {
		return Promise.resolve();
	}
	return nextEvent(event, condition, what, timeoutMs).then(() => undefined);
}

export const itemLabel = (item: vscode.TreeItem): string =>
	typeof item.label === 'string' ? item.label : (item.label?.label ?? '');

export async function previewReady(): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (
			vscode.window.tabGroups.all.flatMap((group) => group.tabs).some((tab) => tab.label.startsWith('Refactor Preview'))
		)
			return;
		// Reopening every poll cancels a multi-file diff before it can load.
		if (attempt % 20 === 0) {
			await vscode.commands.executeCommand('refactorPreview.focus');
			try {
				await vscode.commands.executeCommand('list.focusFirst');
				await vscode.commands.executeCommand('list.select');
			} catch {
				/* The asynchronous native tree may not have input yet. */
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error('Native Refactor Preview did not open.');
}

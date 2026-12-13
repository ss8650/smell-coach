import * as vscode from 'vscode';
import { COMMANDS, FOCUS_FINDINGS_VIEW } from '../contributions';
import type { Disposable, FindingsStore } from '../domain';
import type { EnabledState } from '../enablement';
import { statusBarState } from './model';

// The status bar menu command stays out of the command palette.
export const STATUS_BAR_MENU_COMMAND = 'smellCoach.statusBarMenu';

const ALWAYS_ON: Pick<EnabledState, 'enabled' | 'onDidChange'> = {
	enabled: true,
	onDidChange: () => ({ dispose: () => undefined }),
};

export class FindingsStatusBar implements vscode.Disposable {
	readonly item: vscode.StatusBarItem;
	private readonly subscriptions: Disposable[];

	constructor(
		private readonly store: FindingsStore,
		private readonly enablement: Pick<EnabledState, 'enabled' | 'onDidChange'> = ALWAYS_ON,
	) {
		this.item = vscode.window.createStatusBarItem('smellCoach.findings', vscode.StatusBarAlignment.Left, 0);
		this.item.name = 'SmellCoach';
		this.item.command = STATUS_BAR_MENU_COMMAND;
		this.update();
		this.item.show();
		const update = () => {
			this.update();
		};
		this.subscriptions = [store.onDidChange(update), enablement.onDidChange(update)];
	}

	update(): void {
		const state = statusBarState(this.store.findings.length, this.store.status, this.enablement.enabled);
		this.item.text = state.text;
		this.item.tooltip = state.tooltip;
		this.item.accessibilityInformation = { label: state.tooltip.split('\n')[0] ?? state.tooltip };
		this.item.backgroundColor = state.warning ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
	}

	dispose(): void {
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.item.dispose();
	}
}

interface MenuItem extends vscode.QuickPickItem {
	readonly command: string;
}

async function showMenu(enabled: boolean): Promise<void> {
	const toggle: MenuItem = enabled
		? { label: '$(circle-slash) Turn SmellCoach off', command: COMMANDS.turnOff }
		: { label: '$(check) Turn SmellCoach on', command: COMMANDS.turnOn };
	const items: MenuItem[] = [toggle, { label: '$(lightbulb) Show Code Smells', command: FOCUS_FINDINGS_VIEW }];
	const picked = await vscode.window.showQuickPick(items, { title: 'SmellCoach' });
	if (picked) await vscode.commands.executeCommand(picked.command);
}

export function registerStatusBar(
	context: vscode.ExtensionContext,
	store: FindingsStore,
	enablement?: Pick<EnabledState, 'enabled' | 'onDidChange'>,
): void {
	context.subscriptions.push(
		new FindingsStatusBar(store, enablement),
		vscode.commands.registerCommand(STATUS_BAR_MENU_COMMAND, () => showMenu(enablement?.enabled ?? true)),
	);
}

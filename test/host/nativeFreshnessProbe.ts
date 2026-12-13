// Tests exercise the same snapshots and native guard used by editor composition.
import * as vscode from 'vscode';
import { EditorSnapshots } from '../../src/snapshots/editor';
import { NativeSnapshotGuards } from '../../src/snapshots/nativeGuard';

export async function nativeFreshnessProbe(files: readonly vscode.Uri[], stillValid?: () => boolean) {
	const snapshots = new EditorSnapshots();
	let checks = 0;
	const guards = new NativeSnapshotGuards({
		onDidInvalidate: snapshots.onDidInvalidate,
		capture: (files) => snapshots.capture(files),
		isCurrent: (snapshot) => {
			checks++;
			return snapshots.isCurrent(snapshot);
		},
		dispose: () => {
			/* The probe owns the underlying snapshots below. */
		},
	});
	const guard = guards.create(await snapshots.capture(files.map((file) => file.fsPath)), stillValid);
	return {
		workspaceEdit: () => guard.workspaceEdit(),
		get statCalls() {
			return checks;
		},
		dispose: () => {
			guard.dispose();
			guards.dispose();
			snapshots.dispose();
		},
	};
}

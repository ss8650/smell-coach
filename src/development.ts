// The VSIX excludes this fixture bundle. FixtureInvestigation rechecks the
// matched sources on every run so edits cannot reuse prepared results.
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import type { InvestigationRequest, InvestigationService, SnapshotService } from './domain';
import { FixtureInvestigation, loadFixture, type FixtureControls } from './investigation/fixture';
import type { ReviewGuards } from './review';
import type { NativeSnapshotGuard } from './snapshots/nativeGuard';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface DevelopmentControls extends Mutable<FixtureControls> {
	// Let host tests settle review without focusing the Refactor Preview window.
	acceptance?: 'all' | 'none';
}

export interface DevelopmentHandle {
	readonly fixture: string;
	readonly root: string;
	readonly controls: DevelopmentControls;
	readonly runs: InvestigationRequest[];
}

export interface DevelopmentComposition {
	readonly handle: DevelopmentHandle;
	readonly investigation: (snapshots: SnapshotService) => InvestigationService;
	readonly guards: (guards: ReviewGuards) => ReviewGuards;
	readonly applyEdit: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;
}

export interface DevelopmentOptions {
	readonly fixture: string;
	readonly folders: readonly string[];
	readonly stepDelayMs: number;
	readonly log: (message: string) => void;
	// workspace.applyEdit, injected so this module needs no vscode at runtime.
	readonly applyEdit: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;
}

export async function fixtureDevelopment(options: DevelopmentOptions): Promise<DevelopmentComposition | undefined> {
	let fixture;
	try {
		fixture = await loadFixture(options.fixture);
	} catch (error) {
		options.log(`Fixture development: can't load ${options.fixture}: ${(error as Error).message}`);
		return undefined;
	}
	const prepared = fixture;
	const matches = async (folder: string) => {
		for (const [file, text] of prepared.sources) {
			try {
				if ((await readFile(path.join(folder, file), 'utf8')) !== text) return false;
			} catch {
				return false;
			}
		}
		return true;
	};
	let root: string | undefined;
	for (const folder of options.folders) {
		if (await matches(folder)) {
			root = folder;
			break;
		}
	}
	if (root === undefined) {
		options.log(
			`Fixture development: no workspace folder holds the prepared sources of ${options.fixture} unchanged, so investigation is unavailable.`,
		);
		return undefined;
	}
	options.log(`Fixture development: prepared results of ${fixture.producer} for ${root}. None come from a model.`);
	const controls: DevelopmentControls = { stepDelayMs: options.stepDelayMs };
	const runs: InvestigationRequest[] = [];
	let guard: NativeSnapshotGuard | undefined;
	return {
		handle: { fixture: options.fixture, root, controls, runs },
		investigation: (snapshots) => {
			const inner = new FixtureInvestigation(prepared, root, snapshots, controls);
			return {
				producer: inner.producer,
				provenanceFor: (request) => inner.provenanceFor(request),
				run: (request, signal, progress) => {
					runs.push(request);
					return inner.run(request, signal, progress);
				},
			};
		},
		guards: (guards) => ({
			create: (snapshot, stillValid) => {
				guard = guards.create(snapshot, stillValid);
				return guard;
			},
		}),
		applyEdit: (edit) => {
			if (controls.acceptance === undefined) return options.applyEdit(edit);
			if (controls.acceptance === 'none' || guard === undefined) return Promise.resolve(false);
			// Keep the freshness guard first even when tests skip confirmation.
			const accepted = guard.workspaceEdit();
			for (const [uri, edits] of edit.entries()) accepted.set(uri, edits);
			return options.applyEdit(accepted);
		},
	};
}

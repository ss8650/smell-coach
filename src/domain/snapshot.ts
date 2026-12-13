import type { Disposable, Event } from './store';

// SHA-256 over UTF-8 text for contentHash and raw saved bytes for savedHash.
// Both matter: a clean buffer alone cannot establish the saved baseline.
export interface SourceSnapshot {
	readonly file: string;
	readonly contentHash: string;
	readonly savedHash: string;
	// Saved-file identity/version, when the reader can supply it. Detects a
	// delete/recreate or rewrite even before watcher events arrive.
	readonly savedVersion?: string;
	readonly dirty: boolean;
	// Monotonic within the session, including change/delete/recreate sequences.
	readonly revision: number;
}

export interface SnapshotSet {
	readonly files: readonly SourceSnapshot[];
}

export interface SnapshotService extends Disposable {
	readonly onDidInvalidate: Event<string>;
	capture(files: readonly string[]): Promise<SnapshotSet>;
	isCurrent(snapshot: SnapshotSet): Promise<boolean>;
}

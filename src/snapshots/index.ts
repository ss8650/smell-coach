import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { SnapshotService, SnapshotSet, SourceSnapshot } from '../domain/snapshot';
import { Emitter } from '../events';

// Match editor text by stripping the leading UTF-8 byte order mark.
export const withoutBom = (text: string): string => text.replace(/^\uFEFF/, '');

export const contentHash = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

export interface SourceContent {
	readonly savedVersion?: string;
	readonly content: string;
	readonly saved: Uint8Array;
	readonly dirty: boolean;
}

export type ReadSource = (file: string) => Promise<SourceContent>;

export const readSavedSource: ReadSource = async (file) => {
	const version = async () => {
		const info = await stat(file, { bigint: true });
		return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
	};
	const before = await version();
	const saved = await readFile(file);
	const savedVersion = await version();
	if (before !== savedVersion) throw new Error(`Source changed while reading ${file}.`);
	return { content: withoutBom(saved.toString('utf8')), saved, dirty: false, savedVersion };
};

// Bound folder scans to avoid exhausting file descriptors in large workspaces.
export const MAX_CONCURRENT_READS = 16;

async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await map(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

export class SourceSnapshots implements SnapshotService {
	private readonly revisions = new Map<string, number>();
	private readonly invalidated = new Emitter<string>();
	private disposed = false;
	readonly onDidInvalidate = this.invalidated.event;

	constructor(private readonly read: ReadSource = readSavedSource) {}

	// Invalidate every descendant on directory deletion, even if recreated intact.
	invalidate(target: string): void {
		for (const file of this.revisions.keys()) {
			const relative = path.relative(target, file);
			if (
				file === target ||
				(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
			) {
				this.revisions.set(file, (this.revisions.get(file) ?? 0) + 1);
				this.invalidated.fire(file);
			}
		}
	}

	async capture(files: readonly string[]): Promise<SnapshotSet> {
		if (this.disposed) throw new Error('Source snapshots have been disposed.');
		const unique = [...new Set(files.map((file) => path.resolve(file)))].sort();
		for (const file of unique) if (!this.revisions.has(file)) this.revisions.set(file, 0);
		const snapshots = await mapBounded(unique, MAX_CONCURRENT_READS, (file) => this.captureFile(file));
		if (snapshots.some((snapshot) => this.revisions.get(snapshot.file) !== snapshot.revision)) {
			throw new Error('Source changed while capturing snapshots. Request fresh results.');
		}
		return { files: snapshots };
	}

	async isCurrent(snapshot: SnapshotSet): Promise<boolean> {
		if (this.disposed || snapshot.files.some((file) => this.revisions.get(file.file) !== file.revision)) return false;
		try {
			const current = await this.capture(snapshot.files.map((file) => file.file));
			return (
				current.files.length === snapshot.files.length &&
				current.files.every((file) => {
					const expected = snapshot.files.find((entry) => entry.file === file.file);
					return (
						expected?.contentHash === file.contentHash &&
						file.savedHash === expected.savedHash &&
						file.savedVersion === expected.savedVersion &&
						file.dirty === expected.dirty &&
						file.revision === expected.revision
					);
				})
			);
		} catch {
			return false;
		}
	}

	dispose(): void {
		this.disposed = true;
		this.invalidated.dispose();
		this.revisions.clear();
	}

	private async captureFile(file: string): Promise<SourceSnapshot> {
		const revision = this.revisions.get(file) ?? 0;
		const source = await this.read(file);
		return {
			file,
			contentHash: contentHash(source.content),
			savedHash: contentHash(source.saved),
			dirty: source.dirty,
			revision,
			...(source.savedVersion === undefined ? {} : { savedVersion: source.savedVersion }),
		};
	}
}

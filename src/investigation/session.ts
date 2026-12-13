// Reuse results only while the producer, provenance and captured snapshots match.
import type {
	CandidateValidation,
	Finding,
	InvestigationOperation,
	InvestigationRequest,
	InvestigationResult,
	InvestigationService,
	Provenance,
	SnapshotService,
	SnapshotSet,
	SourceSnapshot,
} from '../domain';

export interface SessionEntry {
	readonly producer: string;
	// provenanceFor(request) when the request was made: the cache identity,
	// whatever the result itself records.
	readonly provenance: Provenance;
	readonly request: InvestigationRequest;
	readonly result: InvestigationResult & { readonly kind: 'explained' | 'suggestion' };
	readonly validation?: CandidateValidation;
}

// Use source identity because Finding.id is unique only within an analysis.
export function findingKey(finding: Finding): string {
	const { analyzer, code } = finding.smellType;
	const { start, end } = finding.range;
	return JSON.stringify([
		analyzer,
		code,
		finding.workspaceFolder,
		finding.file,
		start.line,
		start.column,
		end.line,
		end.column,
		finding.message,
	]);
}

const sameSnapshot = (a: SourceSnapshot, b: SourceSnapshot): boolean =>
	a.file === b.file &&
	a.contentHash === b.contentHash &&
	a.savedHash === b.savedHash &&
	a.savedVersion === b.savedVersion &&
	a.dirty === b.dirty &&
	a.revision === b.revision;

export function sameSnapshots(a: SnapshotSet | undefined, b: SnapshotSet | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	return (
		a.files.length === b.files.length &&
		a.files.every((snapshot) => b.files.some((other) => sameSnapshot(snapshot, other)))
	);
}

export const dependsOn = (set: SnapshotSet | undefined, file: string): boolean =>
	set?.files.some((snapshot) => snapshot.file === file) ?? false;

const entrySnapshots = (entry: SessionEntry): SnapshotSet[] => [
	entry.request.dependencies,
	...(entry.request.operation === 'suggest' && entry.request.basedOn ? [entry.request.basedOn.dependencies] : []),
	entry.result.dependencies,
];

export class SessionResults {
	private readonly entries = new Map<string, SessionEntry>();

	constructor(
		private readonly investigation: InvestigationService,
		private readonly snapshots: SnapshotService,
	) {}

	store(entry: SessionEntry): void {
		this.entries.set(this.key(entry.request.finding, entry.request.operation), entry);
	}

	attachValidation(result: SessionEntry['result'], validation: CandidateValidation): void {
		for (const [key, entry] of this.entries) {
			if (entry.result === result) this.entries.set(key, { ...entry, validation });
		}
	}

	async reusable(
		finding: Finding,
		operation: InvestigationOperation,
		request?: InvestigationRequest,
	): Promise<SessionEntry | undefined> {
		const key = this.key(finding, operation);
		const entry = this.entries.get(key);
		if (entry === undefined) return undefined;
		const provenance = JSON.stringify(this.investigation.provenanceFor(request ?? entry.request));
		const matches =
			entry.producer === this.investigation.producer &&
			JSON.stringify(entry.provenance) === provenance &&
			(request === undefined ||
				(sameSnapshots(request.dependencies, entry.request.dependencies) &&
					(request.operation !== 'suggest' ||
						(entry.request.operation === 'suggest' &&
							sameSnapshots(request.basedOn?.dependencies, entry.request.basedOn?.dependencies)))));
		if (!matches) return undefined;
		for (const set of entrySnapshots(entry)) {
			if (!(await this.snapshots.isCurrent(set))) {
				if (this.entries.get(key) === entry) this.entries.delete(key);
				return undefined;
			}
		}
		return entry;
	}

	invalidate(file: string): void {
		for (const [key, entry] of this.entries) {
			if (entrySnapshots(entry).some((set) => dependsOn(set, file))) this.entries.delete(key);
		}
	}

	clear(): void {
		this.entries.clear();
	}

	private key(finding: Finding, operation: InvestigationOperation): string {
		return JSON.stringify([findingKey(finding), operation]);
	}
}

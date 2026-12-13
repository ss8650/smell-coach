// Analysis continues while the display is off so re-enabling shows current results.
import type {
	AnalysisStatus,
	Disposable,
	Event,
	FileState,
	Finding,
	FindingsStore,
	SavedAnalysisRecord,
	SmellDocumentation,
} from '../domain';
import { Emitter } from '../events';

export interface EnabledState extends Disposable {
	readonly enabled: boolean;
	readonly onDidChange: Event<void>;
}

const IDLE: AnalysisStatus = { kind: 'idle' };

export class GatedFindingsStore implements FindingsStore {
	private readonly emitter = new Emitter<void>();
	private readonly subscriptions: Disposable[];
	readonly onDidChange = this.emitter.event;

	constructor(
		private readonly store: FindingsStore,
		private readonly state: Pick<EnabledState, 'enabled' | 'onDidChange'>,
	) {
		const changed = () => {
			this.emitter.fire();
		};
		this.subscriptions = [store.onDidChange(changed), state.onDidChange(changed)];
	}

	get findings(): readonly Finding[] {
		return this.state.enabled ? this.store.findings : [];
	}

	get files(): readonly string[] {
		return this.state.enabled ? this.store.files : [];
	}

	get status(): AnalysisStatus {
		return this.state.enabled ? this.store.status : IDLE;
	}

	fileState(file: string): FileState | undefined {
		return this.state.enabled ? this.store.fileState(file) : undefined;
	}

	// Review and validation read saved analyses whatever is shown.
	savedAnalysis(file: string): SavedAnalysisRecord | undefined {
		return this.store.savedAnalysis(file);
	}

	documentation(finding: Finding): Promise<SmellDocumentation> {
		return this.store.documentation(finding);
	}

	rescanWorkspace(): Promise<void> {
		return this.store.rescanWorkspace();
	}

	// Leaves the real store to its owner.
	dispose(): void {
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.emitter.dispose();
	}
}

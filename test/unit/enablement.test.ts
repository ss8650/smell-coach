import * as assert from 'node:assert/strict';
import { FakeFindingsStore, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { GatedFindingsStore } from '../../src/enablement/gate';
import { Emitter } from '../../src/events';

class Switch {
	private readonly emitter = new Emitter<void>();
	readonly onDidChange = this.emitter.event;
	constructor(public enabled: boolean) {}
	set(enabled: boolean): void {
		this.enabled = enabled;
		this.emitter.fire();
	}
}

suite('turning SmellCoach off', () => {
	test('hides findings, file states and status while off, and shows them again when on', () => {
		const findings = sampleFindings('/w');
		const store = new FakeFindingsStore({ findings, status: { kind: 'ready', analysedFileCount: 3 } });
		const enabled = new Switch(true);
		const shown = new GatedFindingsStore(store, enabled);
		const file = findings[0]?.file ?? '';
		assert.equal(shown.findings.length, findings.length);
		assert.deepEqual(shown.fileState(file), { kind: 'analysed' });

		enabled.set(false);
		assert.deepEqual(shown.findings, []);
		assert.deepEqual(shown.files, []);
		assert.equal(shown.fileState(file), undefined);
		assert.deepEqual(shown.status, { kind: 'idle' });

		enabled.set(true);
		assert.equal(shown.findings.length, findings.length);
		assert.equal(shown.status.kind, 'ready');
	});

	test('fires on store changes and on switching, and leaves the store to its owner', async () => {
		const store = new FakeFindingsStore({ findings: sampleFindings('/w') });
		const enabled = new Switch(true);
		const shown = new GatedFindingsStore(store, enabled);
		let changes = 0;
		shown.onDidChange(() => {
			changes += 1;
		});
		enabled.set(false);
		store.setFindings([]);
		assert.equal(changes, 2);

		await shown.rescanWorkspace();
		assert.equal(store.rescanCount, 1);
		shown.dispose();
		store.setFindings(sampleFindings('/w'));
		assert.equal(changes, 2);
		assert.equal(store.findings.length > 0, true);
	});
});

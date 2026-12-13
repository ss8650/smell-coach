import type { Disposable, Event } from './domain/store';

export class Emitter<T> implements Disposable {
	private readonly listeners = new Set<(value: T) => void>();
	readonly event: Event<T> = (listener) => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};
	fire(value: T): void {
		for (const listener of [...this.listeners]) listener(value);
	}
	dispose(): void {
		this.listeners.clear();
	}
}

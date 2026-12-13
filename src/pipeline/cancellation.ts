// Cancellation helpers shared by the investigation and the suggested-change
// call: a promise raced against an abort signal, so a judge or tool that
// ignores its signal can't hold the pipeline past cancellation or the deadline.
export const ABORTED: unique symbol = Symbol('aborted');

export async function abortable<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
	if (signal.aborted) {
		return ABORTED;
	}
	let onAbort = (): void => undefined;
	const aborted = new Promise<typeof ABORTED>((resolve) => {
		onAbort = () => {
			resolve(ABORTED);
		};
		signal.addEventListener('abort', onAbort, { once: true });
	});
	try {
		return await Promise.race([work, aborted]);
	} finally {
		signal.removeEventListener('abort', onAbort);
	}
}

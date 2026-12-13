import * as z from 'zod';
import type { PanelView } from './view';

export interface UpdateMessage {
	readonly type: 'update';
	readonly view: PanelView;
}

const count = z.int().nonnegative();
const identifier = z.string().min(1);

// Revisions and result IDs let the host reject clicks from a superseded view.
const actionMessage = z.discriminatedUnion('action', [
	z.object({ type: z.literal('action'), action: z.enum(['revealLocation', 'retryDocumentation']), view: count }),
	// Explain and Suggest change name the section state they were drawn on.
	z.object({ type: z.literal('action'), action: z.enum(['explain', 'suggest']), view: count, basis: identifier }),
	z.object({ type: z.literal('action'), action: z.literal('cancel'), view: count, request: identifier }),
	z.object({ type: z.literal('action'), action: z.literal('preview'), view: count, result: count }),
	// The webview names a link by its position in the result, never by path.
	z.object({
		type: z.literal('action'),
		action: z.literal('revealEvidence'),
		view: count,
		result: count,
		section: z.enum(['explanation', 'suggestion']),
		index: count,
	}),
]);

// What the webview reports after drawing a view, read back from its DOM.
const renderedSummary = z.object({
	heading: z.string(),
	location: z.string(),
	fixability: z.string(),
	outdatedNotice: z.string().nullable(),
	documentationLabel: z.string().nullable(),
	documentationState: z.string(),
	documentationOpen: z.boolean(),
	// data-state of each investigation section, or null when absent.
	explanation: z.string().nullable(),
	suggestion: z.string().nullable(),
	// data-action of every enabled control.
	actions: z.array(z.string()),
	// Labels of the evidence links, in page order.
	evidence: z.array(z.string()),
	// "Python syntax: Passed", in page order.
	checks: z.array(z.string()),
	// Text of the notices inside investigation sections.
	notices: z.array(z.string()),
	// Live-region text after this render.
	announcement: z.string(),
	// data-key of the focused control, if any.
	focused: z.string().nullable(),
});

const webviewMessage = z.discriminatedUnion('type', [
	z.object({ type: z.literal('ready') }),
	z.object({ type: z.literal('rendered'), summary: renderedSummary }),
	actionMessage,
]);

export type ActionMessage = z.infer<typeof actionMessage>;
export type PanelAction = ActionMessage['action'];
export type RenderedSummary = z.infer<typeof renderedSummary>;
export type WebviewMessage = z.infer<typeof webviewMessage>;

export const parseWebviewMessage = (message: unknown): WebviewMessage | undefined =>
	webviewMessage.safeParse(message).data;

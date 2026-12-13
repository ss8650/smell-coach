import type { CheckView, SuggestionSectionView } from '../panel/suggestionView';
import { Button, Icon, Label, Markdown, Notice } from './controls';

type SuggestedView = Extract<SuggestionSectionView, { kind: 'suggested' }>;

const CHECK_ICONS: Readonly<Record<CheckView['status'], string>> = {
	passed: 'pass',
	failed: 'error',
	notRun: 'circle-slash',
};

const Check = ({ check }: { check: CheckView }) => (
	<li class={`check check-${check.status}`}>
		<Icon name={CHECK_ICONS[check.status]} />
		<span class="check-text">
			<span class="check-name">{check.name}</span> <span class="check-status">{check.statusLabel}</span>
			{!check.required && <span class="muted"> (optional)</span>}
			{check.detail && <span class="check-detail">{check.detail}</span>}
		</span>
	</li>
);

export function SuggestedChange({ view }: { view: SuggestedView }) {
	const { preview, review, saved } = view;
	return (
		<>
			<Markdown html={view.reasonHtml} />
			{view.uncertaintyHtml && (
				<>
					<Label>What’s uncertain</Label>
					<Markdown html={view.uncertaintyHtml} />
				</>
			)}
			<Label>{view.files.length === 1 ? 'File' : 'Files'}</Label>
			<ul class="files">
				{view.files.map((file) => (
					<li key={file} class="path">
						{file}
					</li>
				))}
			</ul>
			<Label>Checks</Label>
			{view.checksPending ? (
				<p class="muted">{view.checksPending}</p>
			) : (
				<ul class="checks">
					{view.checks.map((check, index) => (
						<Check key={index} check={check} />
					))}
				</ul>
			)}
			<p class="muted small">{view.checksNote}</p>
			<div class="preview">
				<Button
					intention={{ action: 'preview', result: view.result }}
					focusKey="preview"
					enabled={preview.enabled}
					primary={preview.enabled}
					describedBy={preview.hint && 'preview-hint'}
				>
					Preview change
				</Button>
				{preview.hint && (
					<p class="muted small" id="preview-hint">
						{preview.hint}
					</p>
				)}
			</div>
			{review && <Notice {...review} />}
			{saved && (
				<Notice tone={saved.tone} text={saved.text} detail={saved.detail}>
					{saved.files.length > 0 && (
						<ul class="saved-files">
							{saved.files.map((file) => (
								<li key={file.label}>
									<span class="path">{file.label}</span> <span class="muted">{file.status}</span>
								</li>
							))}
						</ul>
					)}
				</Notice>
			)}
		</>
	);
}

import { abilities, abilityFacts, abilityOf, provides } from "../../../shared/api-formats";
import type { ModelSelectionSettings } from "../../../shared/contract/model-selection";
import { ChevronRight, Copy, Ellipsis, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { type ConnectionProfile, type ConnectionSettings } from "../../connection-settings";
import type { SemanticTriggerSettingsPayload } from "../../../shared/contract/semantic-trigger-settings";
import {
	DEFAULT_BOX_DELEGATE,
	type BoxDecisionSettings,
	type BoxDelegateSettings,
	type BoxId,
	type BoxMetadata,
} from "../../../shared/contract/box";
import { DeletionDialog } from "./DeletionDialog";
import type { ConnectionSettingsController } from "./useConnectionSettingsController";

/** @approved The Decision Model settings the Connections list previews. */
type SettingsPreview<S> = { settings: S | null; loading: boolean };

const rowClass = "flex w-full min-w-0 flex-col gap-0.5 px-4 py-3 text-left";

export function ConnectionProfileList({
	describingModel,
	onOpenDescribingModel,
	imageModel,
	onOpenImageModel,
	controller,
	settings,
	activeProfileId,
	semanticTriggers,
	onOpenSemanticTrigger,
	boxDecisions,
	onOpenBoxDecision,
	boxDelegates,
	defaultDelegate,
	onOpenBoxDelegate,
}: {
	imageModel: SettingsPreview<ModelSelectionSettings>;
	describingModel: SettingsPreview<ModelSelectionSettings>;
	onOpenDescribingModel: () => void;
	onOpenImageModel: () => void;
	controller: ConnectionSettingsController;
	settings: ConnectionSettings;
	activeProfileId: number | null;
	semanticTriggers: SettingsPreview<SemanticTriggerSettingsPayload>;
	onOpenSemanticTrigger: () => void;
	boxDecisions: readonly {
		box: BoxId;
		label: string;
		decision: NonNullable<BoxMetadata["decision"]>;
		editor: SettingsPreview<BoxDecisionSettings>;
	}[];
	onOpenBoxDecision: (box: BoxId) => void;
	boxDelegates: readonly {
		box: BoxId;
		label: string;
		delegate: NonNullable<BoxMetadata["delegate"]>;
		editor: SettingsPreview<BoxDelegateSettings>;
	}[];
	defaultDelegate: SettingsPreview<BoxDelegateSettings>;
	onOpenBoxDelegate: (box: BoxId) => void;
}) {
	const pending = controller.pendingDeletionProfile;
	const feedback = controller.error ? (
		<p className="text-xs text-destructive" role="alert">
			{controller.error}
		</p>
	) : (
		controller.notice && (
			<p className="text-xs text-muted-foreground" role="status">
				{controller.notice}
			</p>
		)
	);
	return (
		<div className="grid grid-cols-1 gap-8">
			{pending === undefined && feedback}
			<section aria-labelledby="connections-title">
				<div className="flex items-center justify-between gap-3">
					<h3 id="connections-title">Providers</h3>
					<PresetMenu controller={controller} />
				</div>
				<p>Services that run your models. Each has one address and key.</p>
				<ProviderRows profiles={settings.profiles} controller={controller} activeProfileId={activeProfileId} />
			</section>

			<section aria-labelledby="describing-model-title">
				<h3 id="describing-model-title">Describing model</h3>
				<p>Describes pictures in Appearance throughout the app.</p>
				<DecisionSummary
					preview={describingModel}
					name="Describing model"
					onOpen={onOpenDescribingModel}
					model={(settings) => settings.model}
					describe={() => "Describing model for every Definition"}
				/>
			</section>

			<section aria-labelledby="image-models-title">
				<h3 id="image-models-title">Image Model</h3>
				<p>Paints Illustrations from a Brief.</p>
				<DecisionSummary
					preview={imageModel}
					name="Image Model"
					onOpen={onOpenImageModel}
					model={(settings) => settings.model}
					describe={() => "Image Model for every Chat"}
				/>
			</section>

			<section aria-labelledby="semanticTriggers-title">
				<h3 id="semanticTriggers-title">Semantic Triggers</h3>
				<p>Chooses the Decision Model and threshold for Lore matching.</p>
				<DecisionSummary
					preview={semanticTriggers}
					name="Semantic Trigger"
					onOpen={onOpenSemanticTrigger}
					model={(settings) => settings.decisionModel}
					describe={(settings) =>
						settings.decisionProfileId === null
							? "Keyword-only matching"
							: `Decision Model · threshold ${settings.triggerThreshold.toFixed(2)}`
					}
				/>
			</section>
			{boxDecisions.map(({ box, label, decision, editor }) => (
				<section key={box} aria-labelledby={`${box}-title`}>
					<h3 id={`${box}-title`}>{label}</h3>
					<p>{decision.summary}</p>
					<DecisionSummary
						preview={editor}
						name={label}
						onOpen={() => onOpenBoxDecision(box)}
						model={(settings) => settings.decisionModel}
						describe={(settings) => (settings.decisionProfileId === null ? decision.off : "Decision Model")}
					/>
				</section>
			))}
			<section aria-labelledby="default-delegate-title">
				<h3 id="default-delegate-title">Default delegate</h3>
				<p>Used by Boxes without their own delegate model.</p>
				<DecisionSummary
					preview={defaultDelegate}
					name="Default delegate"
					onOpen={() => onOpenBoxDelegate(DEFAULT_BOX_DELEGATE)}
					model={(settings) => settings.model}
					describe={(settings) => (settings.profileId === null ? "Delegates without their own model are off" : "Default delegate model")}
				/>
			</section>
			{boxDelegates.map(({ box, label, delegate, editor }) => (
				<section key={`delegate:${box}`} aria-labelledby={`${box}-delegate-title`}>
					<h3 id={`${box}-delegate-title`}>{label} delegate</h3>
					<p>{delegate.summary}</p>
					<DecisionSummary
						preview={editor}
						name={`${label} delegate`}
						onOpen={() => onOpenBoxDelegate(box)}
						model={(settings) => (settings.profileId === null ? (defaultDelegate.settings?.model ?? "") : settings.model)}
						describe={(settings) =>
							settings.profileId !== null
								? "Delegate model"
								: defaultDelegate.settings?.profileId != null
									? "Uses the default delegate model"
									: delegate.off
						}
					/>
				</section>
			))}

			<DeletionDialog controller={controller} />
		</div>
	);
}

function ProviderRows({
	profiles,
	controller,
	activeProfileId,
}: {
	profiles: readonly ConnectionProfile[];
	controller: ConnectionSettingsController;
	activeProfileId: number | null;
}) {
	if (profiles.length === 0)
		return (
			<div className="grid gap-1 rounded-xl border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
				<strong className="text-sm text-foreground">No providers yet</strong>
				Add one to start generating. Chats and imports work without it.
			</div>
		);
	const providers = [...Map.groupBy(profiles, ({ providerId }) => providerId).values()].flatMap((abilities) =>
		abilities[0] === undefined ? [] : [{ profile: abilities[0], abilities }],
	);
	return (
		<ul className="divide-y divide-border overflow-hidden rounded-xl border border-border" aria-label="Providers">
			{providers.map(({ profile, abilities }) => (
				<li key={profile.providerId} className="flex items-center hover:bg-muted/50">
					<button type="button" className={rowClass} onClick={() => controller.chooseProfile(profile)}>
						<span className="flex items-center gap-2 text-sm font-semibold">
							<span className="truncate">{profile.displayName}</span>
							{abilities.some(({ id }) => id === activeProfileId) && (
								<span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-xs font-medium text-primary">This Chat</span>
							)}
						</span>
						<span className="truncate text-xs text-muted-foreground">
							{abilities.map(({ apiFormat }) => abilityFacts(abilityOf(apiFormat)).label).join(", ")}
							{" · "}
							{profile.credentialState === "saved" ? (
								"Key saved"
							) : (
								<span className="text-destructive">{profile.credentialState === "none" ? "No key" : "Key unreadable"}</span>
							)}
						</span>
					</button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								size="icon-sm"
								variant="ghost"
								className="mr-2 text-muted-foreground"
								aria-label={`More actions for ${profile.displayName}`}
							>
								<Ellipsis aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuItem onSelect={() => controller.duplicateProfile(profile)}>
								<Copy aria-hidden="true" /> Duplicate
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem variant="destructive" onSelect={() => controller.requestProfileDeletion(profile)}>
								<Trash2 aria-hidden="true" /> Delete
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</li>
			))}
		</ul>
	);
}

function DecisionSummary<S>({
	preview,
	name,
	model,
	describe,
	onOpen,
}: {
	preview: SettingsPreview<S>;
	name: string;
	model: (settings: S) => string;
	describe: (settings: S) => string;
	onOpen: () => void;
}) {
	const { settings } = preview;
	return (
		<button
			type="button"
			className="flex w-full items-center justify-between gap-3 rounded-xl border border-border text-left hover:bg-muted/50"
			onClick={onOpen}
		>
			<span className={rowClass}>
				{settings === null ? (
					<>
						<span className="text-sm font-semibold">{preview.loading ? "Loading…" : "Unavailable"}</span>
						<span className="text-xs text-muted-foreground">{preview.loading ? `Reading ${name} settings` : "Open to retry"}</span>
					</>
				) : (
					<>
						<span className={`truncate font-semibold ${model(settings) ? "font-mono text-[0.8rem]" : "text-sm"}`}>
							{model(settings) || "Off"}
						</span>
						<span className="truncate text-xs text-muted-foreground">{describe(settings)}</span>
					</>
				)}
			</span>
			<ChevronRight className="mr-4 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
		</button>
	);
}

function PresetMenu({ controller }: { controller: ConnectionSettingsController }) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" size="sm" variant="outline" aria-label="Add provider">
					<Plus aria-hidden="true" /> Add
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-64">
				{abilities.map((ability) => (
					<DropdownMenuGroup key={ability}>
						<DropdownMenuLabel>{abilityFacts(ability).label}</DropdownMenuLabel>
						{controller.presets
							.filter((preset) => provides(preset.profile.apiFormat, ability))
							.map((preset) => (
								<DropdownMenuItem key={preset.id} className="flex-col items-start gap-0.5" onSelect={() => controller.choosePreset(preset)}>
									<span className="font-medium">{preset.label}</span>
									<span className="text-xs text-muted-foreground">{preset.description}</span>
								</DropdownMenuItem>
							))}
					</DropdownMenuGroup>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

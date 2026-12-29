import { abilities, abilityFacts, abilityOf, formatFacts, offeredFormats, provides, type Ability } from "../../../shared/api-formats";
import { useState } from "react";
import { ChevronDown, ChevronLeft, CircleCheck, CircleX, Zap } from "lucide-react";
import { AppSelect } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { CONNECTION_ADAPTER_LABELS, type ConnectionProfileDraft, type TestConnectionResult } from "../../connection-settings";
import { isBaseUrl } from "../../../shared/connection-url";
import { Switch } from "@/components/ui/switch";
import { DeletionDialog } from "./DeletionDialog";
import { SaveFooter } from "../../SaveFooter";
import { ConflictBanner } from "../../ConflictBanner";
import { useSaveGuard, useNavigationRequest } from "../../SaveGuard";
import { CredentialField } from "./CredentialField";
import { HeaderEditor } from "./HeaderEditor";
import { ModelCombobox } from "./ModelCombobox";
import type { ConnectionSettingsController } from "./useConnectionSettingsController";

export function ConnectionProfileEditor({ controller }: { controller: ConnectionSettingsController }) {
	const navigate = useNavigationRequest();
	const [validationVisible, setValidationVisible] = useState(false);
	const {
		draft,
		selectedProfile,
		selectedProfileId,
		credentialDraft,
		headerEditorData,
		testModelId,
		testResult,
		testPending,
		discoveryPending,
		discoveryCatalog,
		refreshModelsDisabledReason,
		resolvedRequestUrl,
		setDraft,
		setCredentialDraft,
		setHeaderEditorData,
	} = controller;
	useSaveGuard({ dirty: controller.dirty, saving: controller.saving, save: controller.applyDraft, discard: controller.discardDraft });
	const updateDraft = (patch: Partial<ConnectionProfileDraft>) => setDraft({ ...draft, ...patch });
	const modelOptions = Array.from(new Set([...discoveryCatalog, ...draft.pinnedModels]));
	const updateModel = (value: string) => updateDraft({ pinnedModels: value.length > 0 ? [value, ...draft.pinnedModels.slice(1)] : [] });
	const ability = abilityOf(draft.apiFormat);
	const { mayWaitForever, testable } = abilityFacts(ability);
	const requiresTimeout = !mayWaitForever;
	const { providerProfiles } = controller;
	// A saved provider picks its Ability with the switches, so only that Ability's formats are left to choose.
	const formatOptions = offeredFormats
		.filter((format) => providerProfiles.length === 0 || provides(format, ability))
		.map((value) => ({ value, label: formatFacts(value).label }));
	const customEndpoint = requiresTimeout || draft.adapter === "openai-compatible";
	const requestUrlField = (
		<Field
			htmlFor="connection-request-url"
			label="Request URL"
			helper={
				resolvedRequestUrl === ""
					? "Add a trailing slash to a base URL. Without it, the URL is treated as the exact endpoint."
					: `Sends to ${resolvedRequestUrl}. Add a trailing slash to a base URL.`
			}
		>
			<input
				id="connection-request-url"
				className="field-input"
				value={draft.requestUrl}
				onChange={(event) => updateDraft({ requestUrl: event.target.value })}
				placeholder="https://example.com/v1/"
				autoComplete="url"
			/>
		</Field>
	);
	const modelsUrlField = (
		<Field
			htmlFor="connection-models-url"
			label="Models URL"
			helper="Optional exact endpoint that lists model IDs for the picker. It gets the API key only on the Request URL’s host."
		>
			<input
				id="connection-models-url"
				className="field-input"
				value={draft.modelsUrl}
				onChange={(event) => updateDraft({ modelsUrl: event.target.value })}
				placeholder="https://example.com/v1/models"
				autoComplete="url"
			/>
		</Field>
	);
	const provider =
		ability === "chat" || ability === "images" ? CONNECTION_ADAPTER_LABELS[draft.adapter] : formatFacts(draft.apiFormat).label;
	const title = draft.displayName.trim() || "New connection";

	return (
		<>
			<div
				className="panel-body settings-panel-body"
				onBlur={(event) => {
					if (event.target.matches("input, textarea, [role='combobox']")) setValidationVisible(true);
				}}
			>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="-ml-2 mb-3 text-muted-foreground"
					onClick={() => navigate(controller.closeEditor)}
				>
					<ChevronLeft aria-hidden="true" /> Connections
				</Button>
				<div className="mb-6 grid gap-0.5">
					<h3 className="truncate text-base! font-semibold">{title}</h3>
					<p className="text-xs text-muted-foreground">
						{[title !== provider && provider, providerProfiles.length === 0 && "Not saved yet"].filter(Boolean).join(" · ")}
					</p>
				</div>

				{controller.conflict && (
					<ConflictBanner
						message="This Connection changed elsewhere after you opened it. Your edits were not saved and are still here."
						onKeepMine={controller.keepMine}
						onLoadSaved={controller.discardDraft}
					/>
				)}
				<div className="grid gap-4">
					<Field htmlFor="connection-display-name" label="Name">
						<input
							id="connection-display-name"
							className="field-input"
							value={draft.displayName}
							onChange={(event) => updateDraft({ displayName: event.target.value })}
							placeholder="e.g. Local model"
							autoComplete="off"
						/>
					</Field>
					{requestUrlField}
					<CredentialField
						value={credentialDraft}
						onChange={setCredentialDraft}
						saved={(selectedProfile ?? providerProfiles[0])?.credentialState ?? "none"}
						pending={controller.saving}
						onRemove={selectedProfile && (() => void controller.resetCredential())}
					/>
					{providerProfiles.length > 0 && <AbilitySwitches controller={controller} current={ability} />}
					{formatOptions.length > 1 && (
						<Field htmlFor="connection-api-format" label="API Format">
							<AppSelect
								id="connection-api-format"
								className="field-input"
								value={draft.apiFormat}
								onValueChange={(value) => {
									const format = formatOptions.find((option) => option.value === value)?.value ?? "chat-completions";
									updateDraft({ apiFormat: format, timeoutMs: abilityFacts(abilityOf(format)).timeoutMs });
								}}
								options={formatOptions}
							/>
						</Field>
					)}
					{customEndpoint && modelsUrlField}
					<Field
						htmlFor={`connection-model-${selectedProfileId ?? "new"}`}
						label="Default model"
						helper={testable ? "Saved as the default model and used for connection tests." : "Saved as the default model."}
					>
						<ModelCombobox
							id={`connection-model-${selectedProfileId ?? "new"}`}
							value={testModelId}
							options={modelOptions}
							onChange={updateModel}
							refreshDisabledReason={refreshModelsDisabledReason}
							refreshing={discoveryPending}
							onRefresh={() => void controller.refreshModels()}
						/>
					</Field>
					{controller.notice && (
						<p role="status" className="text-xs text-muted-foreground">
							{controller.notice}
						</p>
					)}
					{testable && (
						<div className="grid justify-items-start gap-2">
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={testPending || !controller.canSave}
								onClick={() => void controller.testDraft()}
							>
								<Zap aria-hidden="true" /> {testPending ? "Testing…" : "Test connection"}
							</Button>
							{testResult !== null && <TestOutcome result={testResult} />}
							<small className="text-xs text-muted-foreground">Sends one real request, which the provider may bill. Doesn’t save.</small>
						</div>
					)}
				</div>

				<details className="group mt-8 border-t border-border pt-4">
					<summary className="flex cursor-pointer list-none items-center justify-between gap-3 [&::-webkit-details-marker]:hidden">
						<span className="text-sm font-semibold">Advanced</span>
						<ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
					</summary>
					<div className="mt-4 grid gap-4">
						{!customEndpoint && modelsUrlField}
						{(selectedProfile !== undefined || providerProfiles.length === 0) && (
							<Field label="Custom headers" helper="Saved values are never shown. Replace or remove them individually.">
								<HeaderEditor data={headerEditorData} onChange={setHeaderEditorData} />
							</Field>
						)}
						{ability === "images" && (
							<Field htmlFor="image-connection-adapter" label="AI SDK adapter">
								<AppSelect
									id="image-connection-adapter"
									className="field-input"
									value={draft.adapter}
									onValueChange={(value) => updateDraft({ adapter: value === "openrouter" ? value : "openai-compatible" })}
									options={Object.entries(CONNECTION_ADAPTER_LABELS)
										.filter(([value]) => value !== "deepseek")
										.map(([value, label]) => ({ value, label }))}
								/>
							</Field>
						)}
						{!requiresTimeout && (
							<>
								<Field htmlFor="connection-model-backend" label="Model backend">
									<AppSelect
										id="connection-model-backend"
										className="field-input"
										value={draft.modelBackend}
										onValueChange={(value) => updateDraft({ modelBackend: value === "ai-sdk" ? "ai-sdk" : "automatic" })}
										options={[
											{ value: "automatic", label: "Automatic" },
											{ value: "ai-sdk", label: "AI SDK" },
										]}
									/>
								</Field>
								<Field htmlFor="connection-adapter" label="AI SDK adapter">
									<AppSelect
										id="connection-adapter"
										className="field-input"
										value={draft.adapter}
										onValueChange={(value) =>
											updateDraft({ adapter: value === "deepseek" || value === "openrouter" ? value : "openai-compatible" })
										}
										options={Object.entries(CONNECTION_ADAPTER_LABELS).map(([value, label]) => ({ value, label }))}
									/>
								</Field>
								<Field htmlFor="connection-output-token" label="Output limit field">
									<AppSelect
										id="connection-output-token"
										className="field-input"
										value={draft.outputTokenRepresentation}
										onValueChange={(value) =>
											updateDraft({
												outputTokenRepresentation:
													value === "max_tokens" || value === "max_completion_tokens" || value === "omit" ? value : "automatic",
											})
										}
										options={[
											{ value: "automatic", label: "Automatic" },
											{ value: "max_tokens", label: "max_tokens" },
											{ value: "max_completion_tokens", label: "max_completion_tokens" },
											{ value: "omit", label: "Don’t send a limit" },
										]}
									/>
								</Field>
								<Field
									htmlFor="connection-system-placement"
									label="System placement"
									helper="Strict sends system blocks before history first, and later ones as user messages."
								>
									<AppSelect
										id="connection-system-placement"
										className="field-input"
										value={draft.systemPlacement}
										onValueChange={(value) => updateDraft({ systemPlacement: value === "none" ? "none" : "strict" })}
										options={[
											{ value: "strict", label: "Strict" },
											{ value: "none", label: "None, as authored" },
										]}
									/>
								</Field>
							</>
						)}
						<div className="grid gap-1.5">
							<div className="flex items-center justify-between gap-3">
								<label htmlFor="connection-timeout" className="text-[13px] font-medium text-muted-foreground">
									{requiresTimeout ? "Request timeout" : "Stream inactivity timeout"}
								</label>
								<span className="flex items-center gap-2 text-xs text-muted-foreground">
									<span className="w-20">
										<input
											id="connection-timeout"
											className="field-input text-right tabular-nums"
											type="number"
											min="0"
											step="1"
											value={draft.timeoutMs === null ? "" : draft.timeoutMs / 1000}
											onChange={(event) =>
												updateDraft({
													timeoutMs: event.target.value.length === 0 ? null : Math.round(Number(event.target.value) * 1000),
												})
											}
											placeholder={requiresTimeout ? "Required" : "Off"}
										/>
									</span>
									seconds
								</span>
							</div>
							<small className="text-xs text-muted-foreground">
								{requiresTimeout
									? "Abandons a request that takes longer than this."
									: "Aborts a stream that stays quiet this long. Blank or zero disables it."}
							</small>
						</div>
					</div>
				</details>
			</div>
			<DeletionDialog controller={controller} />
			<SaveFooter
				dirty={controller.dirty}
				saving={controller.saving}
				valid={!controller.conflict}
				error={controller.error ?? (validationVisible ? controller.validationError : null)}
				onSave={() => {
					setValidationVisible(true);
					if (controller.canSave) void controller.applyDraft();
				}}
			/>
		</>
	);
}

function AbilitySwitches({ controller, current }: { controller: ConnectionSettingsController; current: Ability }) {
	const navigate = useNavigationRequest();
	const { providerProfiles } = controller;
	const shareable = providerProfiles.every(({ requestUrl }) => isBaseUrl(requestUrl));
	return (
		<Field
			label="Abilities"
			helper={shareable ? "Each keeps its own models and timeout." : "To add one, save a Request URL that ends in a slash."}
		>
			<ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
				{abilities.map((ability) => {
					const { label } = abilityFacts(ability);
					const saved = providerProfiles.find((profile) => provides(profile.apiFormat, ability));
					const drafting = saved === undefined && ability === current;
					const open = () => navigate(() => controller.chooseAbility(ability));
					return (
						<li
							key={ability}
							className="flex items-center gap-3 pr-4 aria-current:bg-muted"
							aria-current={ability === current || undefined}
						>
							<button
								type="button"
								className="flex min-w-0 flex-1 items-baseline gap-2 px-4 py-3 text-left text-sm font-medium disabled:text-muted-foreground"
								aria-label={`${label} settings`}
								disabled={saved === undefined && !drafting}
								onClick={() => {
									if (ability !== current) open();
								}}
							>
								{label}
								{drafting ? (
									<span className="text-xs font-normal text-muted-foreground">Not saved yet</span>
								) : (
									<span className="truncate font-mono text-xs font-normal text-muted-foreground">{saved?.pinnedModels[0]}</span>
								)}
							</button>
							<Switch
								aria-label={label}
								checked={saved !== undefined || drafting}
								disabled={controller.saving || (saved === undefined ? !shareable && !drafting : providerProfiles.length === 1)}
								onCheckedChange={(on) => {
									if (on) open();
									else if (saved !== undefined) controller.requestProfileDeletion(saved, "ability");
									else controller.dropAbility();
								}}
							/>
						</li>
					);
				})}
			</ul>
		</Field>
	);
}

function TestOutcome({ result }: { result: TestConnectionResult }) {
	const passed = result.outcome === "available" && result.value.outcome === "success";
	const Icon = passed ? CircleCheck : CircleX;
	return (
		<p role="status" className={`flex items-start gap-1.5 text-xs ${passed ? "text-foreground" : "text-destructive"}`}>
			<Icon className={`mt-px size-3.5 shrink-0 ${passed ? "text-primary" : ""}`} aria-hidden="true" />
			{result.outcome === "available"
				? result.value.message
				: result.outcome === "invalid" || result.outcome === "unusable"
					? result.reason
					: "The connection could not be reached."}
		</p>
	);
}

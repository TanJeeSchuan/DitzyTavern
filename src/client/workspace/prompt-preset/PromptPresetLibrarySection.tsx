import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ComponentProps } from "react";
import { PromptPresetManagerDialog } from "./PromptPresetManagerDialog";

export function PromptPresetLibrarySection({
	onSelect,
	...manager
}: ComponentProps<typeof PromptPresetManagerDialog> & { onSelect: (presetId: number) => void }) {
	const { presets, selectedId, pending } = manager;
	return (
		<section aria-label="Prompt Preset selection" className="flex flex-col gap-3">
			<div className="flex flex-col gap-1 text-xs text-muted-foreground">
				<span id="chat-preset-label">Preset for this Chat</span>
				<Select value={String(selectedId)} disabled={pending} onValueChange={(value) => onSelect(Number(value))}>
					<SelectTrigger className="w-full font-medium" aria-labelledby="chat-preset-label">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{presets.map((preset) => (
							<SelectItem key={preset.id} value={String(preset.id)}>
								{preset.name}
								{preset.isBuiltIn ? " (built-in)" : ""}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<PromptPresetManagerDialog {...manager} />
		</section>
	);
}

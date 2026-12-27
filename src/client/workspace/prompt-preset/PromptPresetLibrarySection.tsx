import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TriangleAlert } from "lucide-react";
import type { ComponentProps } from "react";
import { PromptPresetManagerDialog } from "./PromptPresetManagerDialog";

export function PromptPresetLibrarySection({
	cacheRisks,
	onSelect,
	...manager
}: ComponentProps<typeof PromptPresetManagerDialog> & { cacheRisks: string[]; onSelect: (presetId: number) => void }) {
	const { presets, selectedId, pending } = manager;
	return (
		<section aria-label="Prompt Preset selection" className="flex flex-col gap-3">
			<div className="flex flex-col gap-1 text-xs text-muted-foreground">
				<div className="flex min-h-6 items-center justify-between gap-2 pointer-coarse:min-h-10">
					<span id="chat-preset-label">Preset for this Chat</span>
					{cacheRisks.length > 0 && (
						<Popover>
							<PopoverTrigger asChild>
								<Button variant="ghost" size="xs" className="text-(color:--primary-hover)">
									<TriangleAlert aria-hidden="true" className="size-3.5" /> Cache risk
								</Button>
							</PopoverTrigger>
							<PopoverContent align="end" aria-label="Prompt cache warning">
								<p className="font-medium text-balance">Move {new Intl.ListFormat("en").format(cacheRisks)} below Chat history.</p>
								<p className="text-muted-foreground">
									Keep any surrounding tags with each block. Changes above Chat history can make the provider process every message again.
								</p>
							</PopoverContent>
						</Popover>
					)}
				</div>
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

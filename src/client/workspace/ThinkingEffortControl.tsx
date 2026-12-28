import { SegmentedControl } from "@/components/ui/segmented-control";
import type { ThinkingEffort } from "../../shared/contract/generation-settings";

const PROVIDER_DEFAULT = "default";
const OPTIONS = [
	{ value: PROVIDER_DEFAULT, label: "Provider default" },
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium" },
	{ value: "high", label: "High" },
] as const;

export function ThinkingEffortControl({ value, onChange }: { value: ThinkingEffort; onChange: (value: ThinkingEffort) => void }) {
	return (
		<SegmentedControl
			value={value ?? PROVIDER_DEFAULT}
			onValueChange={(next) => onChange(next === PROVIDER_DEFAULT ? null : next)}
			label="Thinking effort"
			options={OPTIONS}
		/>
	);
}

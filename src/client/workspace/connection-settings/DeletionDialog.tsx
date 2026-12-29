import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { abilityFacts, abilityOf, type Ability } from "../../../shared/api-formats";
import type { ConnectionSettingsController } from "./useConnectionSettingsController";

const afterDeletion = {
	chat: "Chats using it will need another connection before they can generate.",
	embeddings: "Tasks using its embedding models stop until you choose another.",
	images: "Painting needs another Image Model.",
	decisions: "Semantic Triggers and Boxes using it will need another Decision Model.",
} satisfies Record<Ability, string>;

export function DeletionDialog({ controller }: { controller: ConnectionSettingsController }) {
	const { pendingDeletionProfile: pending, deletionScope, settings, error } = controller;
	const whole = deletionScope === "provider";
	const deleted =
		settings?.profiles.filter(({ id, providerId }) => (whole ? providerId === pending?.providerId : id === pending?.id)) ?? [];
	return (
		<Dialog
			open={pending !== undefined}
			onOpenChange={(open) => {
				if (!open) controller.requestProfileDeletion(null);
			}}
		>
			<DialogContent showCloseButton={false} className="sm:max-w-sm">
				<DialogHeader>
					<DialogTitle>
						{whole ? "Delete" : `Turn off ${pending && abilityFacts(abilityOf(pending.apiFormat)).label} for`} {pending?.displayName}?
					</DialogTitle>
					<DialogDescription>{deleted.map(({ apiFormat }) => afterDeletion[abilityOf(apiFormat)]).join(" ")}</DialogDescription>
				</DialogHeader>
				{error && (
					<p className="text-xs text-destructive" role="alert">
						{error}
					</p>
				)}
				<DialogFooter>
					<Button type="button" variant="ghost" onClick={() => controller.requestProfileDeletion(null)}>
						Cancel
					</Button>
					<Button type="button" variant="destructive" onClick={() => void controller.deletePendingProfile()}>
						{whole && <Trash2 aria-hidden="true" />} {whole ? "Delete" : "Turn off"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

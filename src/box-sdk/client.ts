// @approved
//  What a Box's client files may use from the host, beside the shared entry.
export type { MoveStaging } from "../client/box-windows/registry";
export { useBoxSetupDraft } from "../client/box-windows/useBoxSetupDraft";
export { useBoxRead } from "../client/box-windows/useBoxRead";
export { followsChanges } from "../client/server-changes";
export { boxDigestKey, digestWindow, useBoxStatus } from "../client/box-windows/PassageTimeline";
export type { CastParticipant, ConversationSummary } from "../client/conversation";
export { BoxBlockNotice } from "../client/box-windows/BoxBlockNotice";
export { boxApi } from "../client/lib/eden";
export { requestData, requestOutcome } from "../client/lib/request-outcome";
export type { Portrait as PortraitImage } from "../shared/contract/image";
export { Portrait } from "../client/story/Portrait";
export { ProseEditor } from "../client/editor/ProseEditor";
export { Alert, AlertDescription } from "@/components/ui/alert";
export { Button } from "@/components/ui/button";
export { Field } from "@/components/ui/field";
export { Input } from "@/components/ui/input";
export { SegmentedControl } from "@/components/ui/segmented-control";
export { Textarea } from "@/components/ui/textarea";
export { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
export {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
export { PanelHeader } from "../client/PanelHeader";
export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
export { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
export { useConnectionSettingsQuery } from "../client/connection-settings-query";
export { useAsyncEffect } from "../client/lib/use-async";
export { ProfileModelPicker } from "../client/ProfileModelPicker";
export { SaveFooter } from "../client/SaveFooter";
export { useSaveGuard } from "../client/SaveGuard";
export { NumberGroup, NumberRow } from "../client/workspace/NumberControls";
export { ThinkingEffortControl } from "../client/workspace/ThinkingEffortControl";
export { CONVERSATION_UNREACHABLE_NOTICE, runConversationCommand } from "../client/conversation-command-runner";
export { cancelBoxCatchUp, digestBoxPassage, startBoxCatchUp, type BoxDigest } from "../client/box-digest";
export type { BoxClientDefinition, BoxInspectorProps } from "../client/box-windows/registry";
export type { BoxTrace } from "../shared/contract/box-generation";
export { createBoxLens } from "../client/box-windows/lens";
export { openDefinitionDraft, type DefinitionDraft } from "../client/characters/definition-draft";
export { CodeView } from "../client/box-windows/CodeView";

import { useReducer } from "react";
import { discardStagedImport } from "../import-chat";
import { ImportChatPanel } from "../ImportChatPanel";
import { useVisitSignal } from "../lib/visit";
import { createChatImportFlowState, reduceChatImportFlow } from "../import-chat-flow";

export function ImportChatSurface({
	onImportLaunched,
	onClose,
}: {
	onImportLaunched: (conversationId: number) => void;
	onClose: () => void;
}) {
	const [flow, dispatch] = useReducer(reduceChatImportFlow, undefined, createChatImportFlowState);
	const signal = useVisitSignal();

	const close = () => {
		discardStagedImport(flow.handle?.token ?? null);
		dispatch({ type: "reset" });
		onClose();
	};

	return (
		<aside className="details-panel" data-open="true">
			<ImportChatPanel
				flow={flow}
				signal={signal}
				onDispatch={dispatch}
				onImportLaunched={onImportLaunched}
				onBackToList={close}
				onClose={close}
			/>
		</aside>
	);
}

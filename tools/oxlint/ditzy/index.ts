import { eslintCompatPlugin } from "@oxlint/plugins";

import { boxFileLayerRule } from "./rules/box-file-layer.ts";
import { noBoxBoundaryImportsRule } from "./rules/no-box-boundary-imports.ts";
import { noContractDefinitionOutsideContractRule } from "./rules/no-contract-definition-outside-contract.ts";
import { noConversationInternalImportsRule } from "./rules/no-conversation-internal-imports.ts";
import { noConversationTableWritesRule } from "./rules/no-conversation-table-writes.ts";
import { noEmDashInCopyRule } from "./rules/no-em-dash-in-copy.ts";
import { noLayerDependenciesInSharedRule } from "./rules/no-layer-dependencies-in-shared.ts";
import { noLiteralInputLimitRule } from "./rules/no-literal-input-limit.ts";
import { noManualConversationTransactionRule } from "./rules/no-manual-conversation-transaction.ts";
import { noRawServerFetchRule } from "./rules/no-raw-server-fetch.ts";
import { noReexportModuleRule } from "./rules/no-reexport-module.ts";
import { noSnapshotTestsRule } from "./rules/no-snapshot-tests.ts";
import { noServerRuntimeImportsInClientRule } from "./rules/no-server-runtime-imports-in-client.ts";
import { noTypeAliasRenameRule } from "./rules/no-type-alias-rename.ts";
import { noUnguardedBoxHookRule } from "./rules/no-unguarded-box-hook.ts";

import { noBoxTablesRule } from "./rules/no-box-tables.ts";
import { noInterpolatedSqlRule } from "./rules/no-interpolated-sql.ts";
import { noConfidenceDecisionRule } from "./rules/no-confidence-decision.ts";
import { purePromptCompilerRule } from "./rules/pure-prompt-compiler.ts";
const ditzyPlugin = eslintCompatPlugin({
	meta: { name: "ditzy" },
	rules: {
		"pure-prompt-compiler": purePromptCompilerRule,
		"no-confidence-decision": noConfidenceDecisionRule,
		"no-interpolated-sql": noInterpolatedSqlRule,
		"no-box-tables": noBoxTablesRule,
		"box-file-layer": boxFileLayerRule,
		"no-box-boundary-imports": noBoxBoundaryImportsRule,
		"no-contract-definition-outside-contract": noContractDefinitionOutsideContractRule,
		"no-conversation-internal-imports": noConversationInternalImportsRule,
		"no-conversation-table-writes": noConversationTableWritesRule,
		"no-em-dash-in-copy": noEmDashInCopyRule,
		"no-layer-dependencies-in-shared": noLayerDependenciesInSharedRule,
		"no-literal-input-limit": noLiteralInputLimitRule,
		"no-manual-conversation-transaction": noManualConversationTransactionRule,
		"no-raw-server-fetch": noRawServerFetchRule,
		"no-reexport-module": noReexportModuleRule,
		"no-server-runtime-imports-in-client": noServerRuntimeImportsInClientRule,
		"no-snapshot-tests": noSnapshotTestsRule,
		"no-type-alias-rename": noTypeAliasRenameRule,
		"no-unguarded-box-hook": noUnguardedBoxHookRule,
	},
});

export default ditzyPlugin;

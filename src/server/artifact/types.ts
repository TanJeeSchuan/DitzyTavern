// Public contract of the generic Conversation artifact seam. Artifact
// metadata rows are committed atomically with their Conversation through the
// creation seam, while the exact bytes live outside SQLite in the managed
// artifact directory. Ordinary Conversation snapshots never contain artifact
// content; all access goes through these operations.
//
// The wire shape of an artifact inspection is owned by the shared Chat
// import contract (importDetailsArtifact); every exported representation
// here derives from it so the two can never drift.
import type { ImportCleanupReason, ImportDetailsArtifact } from "../../shared/contract/chat-import";

// The committed metadata of one stored artifact: the wire artifact shape
// without the derived availability.
export type ArtifactMetadata = Omit<ImportDetailsArtifact, "availability">;

// Reading the exact stored bytes. Absent or failing-verification files are a
// typed cleaned-up outcome, never an exception: the native Chat, canonical
// archive, and normal Conversation commands remain usable.
export type ArtifactReadResult =
	| {
			status: "available";
			artifact: ArtifactMetadata;
			bytes: Buffer;
	  }
	| {
			status: "cleaned-up";
			artifact: ArtifactMetadata;
			reason: ImportCleanupReason;
	  };

// Download result: the exact stored bytes plus response metadata derived
// from the stored original leaf filename. Only the metadata is sanitized;
// the bytes are never altered.
export type ArtifactDownloadResult =
	| {
			status: "available";
			artifact: ArtifactMetadata;
			bytes: Buffer;
			contentDisposition: string;
	  }
	| {
			status: "cleaned-up";
			artifact: ArtifactMetadata;
			reason: ImportCleanupReason;
	  };

export interface ArtifactModule {
	// Inspects one artifact by its (namespace, key) identity within the
	// Conversation, including derived availability. Undefined when the
	// Conversation owns no artifact with that identity.
	getArtifact(conversationId: number, namespace: string, key: string): ImportDetailsArtifact | undefined;
	// Download variant: adds sanitized response metadata (Content-Disposition
	// built from the stored original leaf filename) without changing the
	// bytes.
	downloadArtifact(conversationId: number, namespace: string, key: string): ArtifactDownloadResult | undefined;
}

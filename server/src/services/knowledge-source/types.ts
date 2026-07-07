/** Cold-path document reference relative to the wiki root (e.g. wiki/foo.md). */
export type KnowledgeDocumentRef = {
  path: string;
};

/**
 * Reads canonical markdown from an external source during background sync only.
 * Hot-path retrieval always uses the Postgres chunk index.
 */
export interface KnowledgeSourceAdapter {
  /** Commit SHA, etag snapshot, etc. */
  getFingerprint(): Promise<string>;
  /** Lists markdown documents to index (bounded by adapter config). */
  listDocuments(): Promise<KnowledgeDocumentRef[]>;
  readDocument(path: string): Promise<string>;
}

export type GitHubKnowledgeSourceConfig = {
  apiBase: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;
  /** Repo-relative wiki root prefix, e.g. paperclip-wiki */
  rootPath?: string;
  maxDocuments?: number;
  maxFileBytes?: number;
};

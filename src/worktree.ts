export {
  applyIntegration,
  attemptRef,
  integrationBranch,
  integrationRef,
  parseRawDiffZ,
  resolveWorktreeCacheRoot,
  taskBranch,
  taskRef,
} from "./worktree/git.ts";
export { WorktreeManager } from "./worktree/manager.ts";
export type {
  ApplyIntegrationMode,
  ApplyIntegrationResult,
  ApplyIntegrationStrategy,
  DiffStatAndPatchResult,
  RunVerifyCommandsResult,
} from "./worktree/types.ts";

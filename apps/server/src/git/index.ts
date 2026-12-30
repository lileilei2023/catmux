export {
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_GH_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  GitCommandError,
  validateRefName,
  validateTaskId,
  buildSafeGitEnv,
  execCommand,
  execGit,
  execGitOrThrow,
  execGh,
  execGhOrThrow,
  type ExecResult,
  type ExecOptions,
  type CommandRunner,
  type GhExecFn,
  type GitExecOptions,
  type GhExecOptions,
} from './exec.js';

export {
  FALLBACK_AUTHOR_NAME,
  FALLBACK_AUTHOR_EMAIL,
  resolveBaseRef,
  getTaskWorktreePaths,
  createWorktree,
  getFallbackIdentityArgs,
  commitCandidate,
  isContentMerged,
  safeCleanWorktree,
  type ResolvedBaseRef,
  type CreateWorktreeResult,
  type CommitCandidateResult,
  type SafeCleanOptions,
  type SafeCleanResult,
} from './worktree.js';

export {
  DEFAULT_MAX_FILE_BYTES,
  isProtectedName,
  isSafeRelativePath,
  readFileSafe,
  getGitChanges,
  getGitDiff,
  type GitFileChange,
  type GitChangesSummary,
} from './diff.js';

export {
  createTrainBranch,
  boardTrainCarriage,
  type CreateTrainBranchResult,
  type CarriageEjectReason,
  type BoardTrainCarriageParams,
  type BoardTrainCarriageResult,
} from './train.js';

export {
  publishTaskDraftPr,
  publishTrainPr,
  importGitHubIssues,
  syncPrSignals,
  type PublishTaskDraftPrParams,
  type PublishTaskDraftPrResult,
  type PublishTrainPrParams,
  type PublishTrainPrOutput,
  type ImportGitHubIssuesParams,
  type ImportedIssueDraft,
  type SyncPrSignalsParams,
  type TrustedPrComment,
  type FailedCiCheck,
  type PrSignalsResult,
} from './pr.js';

export {
  Vault,
  VaultError,
  UnexpectedStatusError,
  pushableFields,
  compareProjectsByRank,
  TURN_ON_HISTORY_SUBJECT,
  SCRATCH_MAX_CHARS,
} from "./vault.js";
export { compareByManualRank } from "./ordering.js";
export { compareByRank } from "./ranking.js";
export type { LoadResult } from "./vault.js";
export type {
  VaultOptions,
  TransitionOptions,
  MoveItemOptions,
  AgendaBand,
  AgendaSection,
  DeleteResult,
  DeleteProjectResult,
  MoveProjectResult,
  BulkUpdateResult,
  TrashEntry,
  ScratchTrashEntry,
  RemoveScratchResult,
  GitStatus,
  TurnOnHistoryOptions,
  TurnOnHistoryResult,
  HistoryQuery,
} from "./vault.js";
export {
  sessionStart,
  agentMatches,
  isHandoff,
  latestHandoff,
  isFrictionNote,
  NEEDS_USER_LABEL,
  REVIEW_LABEL_PREFIX,
  reviewLabel,
  isReviewLabelFor,
} from "./session-start.js";
export type { AgentMatch, HeldItem, ReviewRequest, SessionStart, SessionStartOptions } from "./session-start.js";
export { listEveryItem } from "./every-item.js";
export { itemDependencies } from "./item-dependencies.js";
export type { DependencyRow, ItemDependencies } from "./item-dependencies.js";
export { parseGitLog, diffFrontmatter, diffArray, keyFromPath } from "./history.js";
export type {
  EntryChange,
  FieldChange,
  FileChange,
  FileChangeKind,
  HistoryEntry,
  HistoryPage,
} from "./history.js";
export { diffLines } from "./text-diff.js";
export type { DiffLine, TextDiff } from "./text-diff.js";
export * from "./schema.js";
export { parseFrontmatter, serializeFrontmatter } from "./markdown.js";
export {
  RANK_GAP,
  rankBetween,
  toPosixPath,
  fromPosixPath,
  todayIso,
  // Exported for consumers that surface errors to people: the write paths
  // validate with zod's .parse(), whose default message is the raw issue array.
  formatZodError,
} from "./util.js";
export {
  parseDescription,
  serializeDescription,
  isLosslessDescription,
} from "./description.js";
export type { Block, Inline } from "./description.js";
export { isSyncedPath, syncedRootFor } from "./links.js";
export { classifyLinkTarget } from "./link-target.js";
export type { LinkTargetKind } from "./link-target.js";
export { cadencePeriod, isTickedFor, isSettledForWindow } from "./recurrence.js";
export type { Tickable } from "./recurrence.js";
export {
  blocksToWiki,
  buildPushPlan,
  buildUpdatePlan,
  changedSincePush,
  fieldsTheMapCanFill,
  jiraMapPath,
  loadJiraMap,
  writeJiraMap,
  adfToMarkdown,
  isAdfDoc,
  markdownToAdf,
  selectPushable,
  toJiraCsv,
  JiraMapSchema,
} from "./jira.js";
export {
  apiRoot,
  createJiraClient,
  normaliseBaseUrl,
  resolveCloudId,
  retryAfterMs,
  JiraError,
} from "./jira-client.js";
export type {
  JiraAuthKind,
  JiraClient,
  JiraClientOptions,
  JiraErrorKind,
  JiraMyself,
} from "./jira-client.js";
export {
  issueUrl,
  pushTargetProblem,
  sendPushPlan,
  uncertainAttemptSearchUrl,
} from "./jira-push.js";
export type {
  PushAttempt,
  PushJournal,
  PushOutcome,
  PushProgress,
  SendOptions,
} from "./jira-push.js";
export { diffIssue, readIssueState, sendUpdates } from "./jira-update.js";
export type {
  JiraFieldChange,
  IssueDiff,
  IssueState,
  UpdateChoice,
  UpdateOutcome,
  UpdateProgress,
  UpdateSendOptions,
} from "./jira-update.js";
export {
  ALWAYS_SENT,
  distinctFields,
  fetchFieldsFor,
  fetchIssueTypes,
  fetchProject,
  fetchProjectMeta,
  fieldOn,
  issueTypeNamed,
  requiredGaps,
  searchAssignable,
  searchUsers,
  shapeFieldValue,
  valueKindFor,
} from "./jira-meta.js";
export type {
  FieldValueKind,
  IssueTypeMeta,
  JiraFieldMeta,
  JiraFieldSchema,
  JiraUser,
  ProjectMeta,
  ShapeContext,
  ShapedValue,
} from "./jira-meta.js";
export type {
  JiraMap,
  JiraMapEdit,
  JiraPushBlocker,
  JiraPushPlan,
  JiraIssueDraft,
  JiraIssueUpdate,
  JiraUpdatePlan,
  PushPlanOptions,
  JiraCsvColumn,
  JiraCsvOptions,
  JiraCsvResult,
  PushSelection,
} from "./jira.js";

/**
 * 存储层对外出口。
 *
 * 落库侧三件事：建库与迁移（`schema.ts`）、凭据来源口径（`credentials.ts`）、
 * 只增不改的写入层（`sqlite-store.ts`）。
 */
export {
  APPEND_ONLY_MARK,
  BATCH_STATUS_VOCABULARY,
  CLAIM_STATUS_VOCABULARY,
  CONFIRMATION_STATUS_VOCABULARY,
  HOLD_REASON_VOCABULARY,
  ITEM_RECEIPT_STATUS_VOCABULARY,
  MIGRATIONS,
  MIGRATION_CONFLICT_CODE,
  MigrationConflictError,
  RECEIPT_VERDICT_VOCABULARY,
  STEP_STATUS_VOCABULARY,
  WRITEBACK_STATUS_VOCABULARY,
  applyMigrations,
  describeDuplicateTraces,
  findDuplicateStepTraces,
  indexExists,
  inspectMigrationState,
  listTables,
  listTriggers,
  openStoreDatabase,
  type DuplicateStepTraceGroup,
  type Migration,
  type MigrationState,
} from './schema.ts';

export {
  ACTION_CREDENTIAL_SOURCES,
  CREDENTIAL_ENV_VARS,
  NO_CREDENTIAL_SOURCE,
  containsCredentialValue,
  credentialSourceFor,
  redactCredentialValues,
  type CredentialEnvVar,
} from './credentials.ts';

export {
  AUDIT_ACTION_LABELS_ZH,
  AUDIT_ACTION_VOCABULARY,
  AUDIT_ACTION_WORKFLOW_ACTION,
  AUDIT_ERROR_CODES,
  AUDIT_OPERATOR_ACTION_KIND,
  AuditStoreError,
  SqliteAuditStore,
  isAuditAction,
  mapAuditOperatorRow,
  parseCredentialSource,
  scanDatabaseForCredentialValues,
  type AuditAction,
  type AuditQuery,
  type AuditRecordInput,
  type AuditRow,
  type AuditSink,
  type AuditStoreContext,
  type ConfirmationAuditInput,
  type SubmissionAuditInput,
  type WritebackAuditInput,
} from './audit-store.ts';

export {
  SqliteRunStore,
  mapAuditRow,
  mapStepTraceRow,
  type AuditEventRow,
  type StoreAuditContext,
  type StepTraceRow,
} from './sqlite-store.ts';

export { SqliteRunReadSource } from './run-read-source.ts';

export {
  SqliteBatchStore,
  mapBatchRow,
  type BatchStateRow,
  type BatchStoreContext,
} from './batch-store.ts';

export { SqliteSettlementReceiptStore } from './receipt-store.ts';

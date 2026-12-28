export {
  assertLoginUrl,
  buildJwtAssertion,
  MAX_ASSERTION_TTL_SECONDS,
  SALESFORCE_LOGIN_URLS,
  SalesforceConfigError,
  type AssertionInput,
  type SalesforceLoginUrl,
} from './jwt.ts';
export {
  certificateExpiryStatus,
  EXPIRY_ALERT_DAYS,
  inspectCredentials,
  type CertificateStatus,
  type CredentialInfo,
} from './certificate.ts';
export {
  exchangeJwtAssertion,
  fetchHttpPost,
  mapTokenError,
  orgOfGrant,
  SalesforceAuthError,
  SalesforceOrgMismatch,
  tokenEndpoint,
  type HttpPost,
  type SalesforceAuthErrorCode,
  type TokenGrant,
} from './token-client.ts';
export {
  SALESFORCE_API_HOST_SUFFIX,
  trustedInstanceOrigin,
  type TrustedInstanceOrigin,
} from './instance-host.ts';
export {
  createJwtConnection,
  DEFAULT_TOKEN_MAX_AGE_SECONDS,
  getAccessToken,
  getConnection,
  invalidateAccessToken,
  listConnections,
  SalesforceConnectionNotFound,
  type AccessToken,
  type JwtConnectionInput,
  type SalesforceConnectionView,
  type TokenOptions,
} from './connection-store.ts';
export {
  bitmapFieldNames,
  changeKind,
  decodeConsumerEvent,
  idempotencyKeys,
  parseEventSchema,
  type ChangeEventHeader,
  type ChangeKind,
  type ChangeType,
  type DecodedEvent,
  type EventSchema,
} from './pubsub/avro.ts';
export {
  createPubSubClient,
  PUBSUB_ENDPOINT_HOSTS,
  PUBSUB_ENDPOINT_PORTS,
  pubSubMetadata,
  type PubSubAuth,
  type PubSubClient,
} from './pubsub/client.ts';
export {
  classifyPubSubError,
  PubSubError,
  REPLAY_ID_CORRUPTED,
  type PubSubErrorInfo,
  type PubSubErrorKind,
} from './pubsub/errors.ts';
export { MAX_NUM_REQUESTED, PUBSUB_DEFAULT_ENDPOINT, PUBSUB_PROTO_SHA256 } from './pubsub/proto.ts';
export {
  advanceReplayCursor,
  getReplayCursor,
  listResyncRequests,
  ReplayCursorConflict,
  type ReplayCursor,
  type ResyncReason,
  type ResyncRequest,
} from './pubsub/replay-store.ts';
export {
  runSubscription,
  type CdcHandler,
  type SubscriberOptions,
  type SubscriptionOutcome,
} from './pubsub/subscriber.ts';
export {
  planBatches,
  SfNumber,
  SfReference,
  type CollectionRequest,
  type SfValue,
  type WriteBackRecord,
} from './writeback/batch.ts';
export { getApiBudgetShare, setApiBudgetShare } from './writeback/budget.ts';
export {
  ApiUsageGate,
  shareBasisPoints,
  classifyHttpError,
  fetchHttpRequest,
  MAX_COLLECTION_RECORDS,
  parseLimitInfo,
  parseRetryAfter,
  SALESFORCE_REST_API_VERSION,
  SalesforceApiError,
  sendCollection,
  type ApiUsageGateOptions,
  type HttpRequest,
  type RecordError,
  type RecordResult,
  type RestSession,
  type SalesforceApiErrorKind,
} from './writeback/collections.ts';
export {
  CREDIT_STATUS_LABELS,
  FIELD_MAP,
  INVOICE_STATUS_LABELS,
  invoicePdfLink,
  mapToRecords,
  parseWriteBackPayload,
  publicHttpsOrigin,
  writeBackRecords,
  WRITEBACK_TOPICS,
  type FieldKind,
  type FieldRule,
  type SectionMap,
  type WriteBackPayloadV1,
} from './writeback/mapping.ts';
export {
  SALESFORCE_WRITEBACK_HANDLER,
  salesforceWriteBackHandler,
  writeBack,
  WriteBackRecordError,
  type RecordFailure,
  type WriteBackEvent,
  type WriteBackHandler,
  type WriteBackHandlerDeps,
  type WriteBackReport,
} from './writeback/writeback.ts';
export * from './inbound/index.ts';
export * from './polling/index.ts';
export * from './billing/index.ts';
export * from './reconcile/index.ts';
export * from './connection-setup.ts';
export * from './certificate-expiry.ts';

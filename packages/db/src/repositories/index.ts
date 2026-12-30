/**
 * The repository layer: every query xecret makes, in one place.
 *
 * Two rules hold across all of it, and both are checked by the tests in this
 * directory rather than left to review:
 *
 *  1. **Every tenant-scoped query filters on `org_id`**, even when the caller
 *     has already checked. Where a table has no `org_id` of its own —
 *     `environments`, `secrets`, `secret_versions` — the filter is reached
 *     through an explicit join, and that join *is* the isolation boundary
 *     (threat T2). A "simplification" that drops it removes the boundary.
 *  2. **Credentials never come back out.** No listing function selects a
 *     `token_hash`, and that is achieved with explicit column lists rather than
 *     by discarding fields afterwards — a column that is never selected cannot
 *     be logged by accident (threat T6).
 *
 * Functions take an `Executor` rather than holding a connection, so the same
 * function works standalone and inside a transaction. The caller owns the
 * transaction boundary; a repository never opens one behind the caller's back.
 */

export {
  clampPageSize,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  FieldConflictError,
  isTransactionRace,
  QuotaExceededError,
  RepositoryError,
} from './shared';
export type { Executor, RepositoryErrorCode, Transaction } from './shared';

export {
  findUserByEmail,
  findUserById,
  findUserByWorkosId,
  isUniqueViolation,
  softDeleteUser,
  touchLastLogin,
  updateUserProfile,
  upsertUserFromWorkosIdentity,
} from './users';
export type { IdentityLinkOutcome, UpsertedUser, User, UserProfilePatch } from './users';

export {
  createSession,
  deleteExpiredSessions,
  deleteSpentSignInConfirmations,
  findSessionByTokenHash,
  findSessionFreshAuth,
  listUserSessions,
  lockSessions,
  markSessionUnlocked,
  revokeAllUserSessions,
  revokeSession,
  revokeSessionForSignOut,
  sessionLookupQuery,
  spendSignInConfirmation,
  touchSession,
  userSessionsQuery,
} from './sessions';
export type {
  AuthenticatedSession,
  CreateSessionParams,
  SessionDevice,
  SessionUser,
} from './sessions';

export {
  clearSignInFailures,
  findSignInFailures,
  pruneSignInFailures,
  refundSignInAttempt,
  spendSignInAttempt,
} from './sign-in-failures';
export type { SignInAttempt, SignInFailureState, SignInThrottlePolicy } from './sign-in-failures';

export {
  findRetainedRecoveryWrap,
  listRetainedVaults,
  loadRetainedVault,
  purgeExpiredRetainedVaults,
  countRetainedRecoveryFailure,
  restoreRetainedGrants,
  retainVaultForReset,
} from './retained-vaults';
export type {
  PurgedRetainedVault,
  RestoredGrantSeed,
  RestoreResult,
  RestoreSkipReason,
  RestoreTarget,
  RetainedGrantRecord,
  RetainedVaultMaterial,
  RetainedVaultReceipt,
  RetainedVaultSummary,
} from './retained-vaults';

export {
  DELETED_DATA_RETENTION_DAYS,
  deletedSecretRetentionDays,
  listEnvironmentsDueForPurge,
  listOrganizationsDueForPurge,
  listOrganizationsWithDeletedSecrets,
  listProjectsDueForPurge,
  purgeDeletedSecrets,
  purgeEnvironment,
  purgeOrganization,
  purgeProject,
} from './deleted-data';
export type {
  OrganizationDueForPurge,
  OrganizationWithDeletedSecrets,
  PurgedEnvironment,
  PurgedOrganization,
  PurgedProject,
  PurgedSecret,
} from './deleted-data';

export {
  listArchiveGrants,
  listArchiveSecrets,
  loadArchiveVault,
  measureArchiveSecrets,
} from './vault-archive';
export { VAULT_RETENTION_DAYS, VAULT_RETENTION_MS } from '../schema/retained-vaults';
export type {
  ArchiveGrantRecord,
  ArchiveSecretMeasure,
  ArchiveSecretRecord,
  ArchiveVaultRecord,
} from './vault-archive';

export {
  changePassphrase,
  completeRecovery,
  createVault,
  deleteVault,
  enrollPasskey,
  findRecoveryWrap,
  findVaultKeys,
  hasVault,
  listPasskeys,
  loadVault,
  recordRecoveryAttempt,
  recordUnlockAttempt,
  regenerateRecoveryCodes,
  removePasskey,
  resetVault,
  setAutoLockMinutes,
  touchPasskeyUsage,
} from './vault';
export type {
  ChangePassphraseParams,
  CompleteRecoveryParams,
  CreateVaultParams,
  EnrollPasskeyParams,
  PasskeyRecord,
  RecoveryWrapMatch,
  RecoveryWrapSeed,
  VaultKeyRecord,
  VaultRecord,
} from './vault';

export {
  attemptPinUnlock,
  disablePinPepper,
  listPinPeppers,
  mintPinPepper,
  pinDeviceQuery,
  pinDevicesQuery,
  revokeAllPinPeppers,
} from './vault-pin';
export type { MintPinPepperParams, PinAttemptOutcome, PinDeviceRecord } from './vault-pin';

export {
  accountLockQuery,
  countNonSsoAccess,
  countOrganizationsHeldBy,
  findOrganizationById,
  findOrganizationByIdWithEntitlements,
  findOrganizationBySlugWithEntitlements,
  findOrgByWorkosOrgId,
  findWorkosHome,
  organizationByIdWithEntitlementsQuery,
  organizationBySlugWithEntitlementsQuery,
  organizationSlugFor,
  listMemberAddresses,
  listOrganizationsForUser,
  organizationsForUserQuery,
  organizationsHeldByQuery,
  personalOrganizationNameSeed,
  provisionOrganization,
  setOrgWorkosOrgId,
  softDeleteOrganization,
  updateOrganization,
  updateOrgSsoSettings,
} from './organizations';
export type {
  AccessOutsideSso,
  Environment,
  HeldOrganizations,
  Organization,
  OrganizationMembership,
  OrganizationPatch,
  OrganizationWithEntitlements,
  OrgSsoSettingsChange,
  OrgSsoSettingsPatch,
  OrgWorkosLink,
  Project,
  ProvisionedOrganization,
  ProvisionOrganizationParams,
} from './organizations';

export {
  countAwaitingOrganizations,
  countOpenFreeOrganizations,
  freeOrganizationAllowance,
  openFreeOrganizationsQuery,
  settleAwaitingPaidPlan,
} from './free-allowance';
export type { AllowanceSettlement, FreeAllowance } from './free-allowance';

export {
  accountMembershipSummary,
  addMember,
  findMembership,
  findMemberWithUser,
  listGrantsForMember,
  listGrantsForMembers,
  listGrantsForOrganization,
  listMembers,
  loadAuthorizationContext,
  loadOrganizationAuthorizationContexts,
  lockOrganization,
  memberGrantsQuery,
  membersPageQuery,
  membershipQuery,
  reinstateMember,
  removeAccessGrant,
  removeMember,
  suspendMember,
  toAuthorizationContext,
  updateMemberRole,
  upsertAccessGrant,
  wasRemovedFrom,
  wouldStrandOrganization,
} from './membership';
export type {
  AccessGrantParams,
  AccountMembership,
  AddMemberParams,
  AuthorizationContext,
  AuthorizationContextParams,
  MemberChange,
  MemberChangeGuard,
  MemberGrant,
  MemberListEntry,
  MemberPage,
  MemberRecord,
  MemberRef,
  MemberStatus,
  OwnershipChange,
  RemoveAccessGrantParams,
  RoleChangeResult,
  UpdateMemberRoleParams,
  WrittenMemberRecord,
} from './membership';

export {
  createCustomRole,
  deleteCustomRole,
  listCustomRoles,
  setMemberCustomRole,
  toEngineCustomRole,
  updateCustomRole,
} from './custom-roles';
export type {
  CreateCustomRoleParams,
  CustomRoleAssignment,
  CustomRoleCeiling,
  CustomRoleDefinition,
  CustomRoleEdit,
  CustomRoleHolder,
  CustomRoleListEntry,
  CustomRoleRecord,
  DeleteCustomRoleParams,
  MemberCustomRoleChange,
  SetMemberCustomRoleParams,
  UpdateCustomRoleParams,
  UpdatedCustomRole,
} from './custom-roles';

export {
  createProject,
  findProjectById,
  findProjectBySlug,
  listProjects,
  restoreProject,
  softDeleteProject,
  updateProject,
} from './projects';
export type {
  CreateProjectParams,
  PageRequest,
  ProjectListItem,
  ProjectPage,
  ProjectRecord,
  UpdateProjectParams,
} from './projects';

export {
  addEnvKeyGrants,
  deleteGrantsForUser,
  canClaimInvitationGrants,
  findActiveGrantsForPrincipal,
  findGrantsForPrincipalOnKeys,
  findGrantForPrincipal,
  findPendingInvitationForGrant,
  initializeEnvironmentKeys,
  listClaimableInvitationGrants,
  listGrantsForEnvironment,
  listMemberSealingKeys,
  listPendingKeyGrants,
  listSealableServiceTokens,
  loadEnvironmentKeyState,
  loadMemberKeyPresence,
  queuePendingKeyGrant,
  readInvitationGrants,
  removeEnvKeyGrant,
  removeMemberGrantsForEnvironment,
  removePendingKeyGrant,
  rotateEnvDataKey,
  setInvitationPublicKey,
} from './env-keys';
export type {
  AddEnvKeyGrantsParams,
  ClaimableInvitationRecord,
  EnvDataKeyRecord,
  EnvironmentKeyState,
  EnvKeyGrantRecord,
  EnvKeyGrantSeed,
  InitializeEnvironmentKeysParams,
  InvitationGrantRecord,
  MemberSealingKeys,
  PendingInvitationForGrant,
  PendingKeyGrantRecord,
  RotateEnvDataKeyParams,
} from './env-keys';

export {
  createEnvironment,
  findEnvironmentById,
  findEnvironmentBySlug,
  listEnvironments,
  listEnvironmentsForOrganization,
  loadEnvironmentKeyChain,
  lockEnvironmentMode,
  readEnvironmentMode,
  softDeleteEnvironment,
  toBytes,
  toCipherAlgorithm,
  UnsupportedAlgorithmError,
  updateEnvironment,
  withinOrganization,
} from './environments';
export type {
  CreateEnvironmentParams,
  EnvironmentKeyChain,
  EnvironmentKeyInit,
  EnvironmentRecord,
  OrganizationEnvironment,
  UpdateEnvironmentParams,
} from './environments';

export {
  addSecretVersion,
  countSecrets,
  createSecret,
  findSecretByName,
  getSecretVersion,
  listSecretVersions,
  listSecrets,
  loadEnvironmentHistory,
  loadEnvironmentSecrets,
  loadEnvironmentSecretsAt,
  loadSecretsForEnvironments,
  reencryptVersionsInPlace,
  sealNotesInPlace,
  restoreSecret,
  softDeleteSecret,
  updateSecretMetadata,
  writerColumns,
} from './secrets';
export type {
  AddSecretVersionParams,
  CreateSecretParams,
  HistorySecret,
  ReencryptedVersion,
  SecretListItem,
  SecretMaterial,
  SecretPage,
  SecretPayload,
  SecretRecord,
  SecretVersionPage,
  SecretVersionSummary,
  SecretWriterRef,
  UpdateSecretMetadataParams,
} from './secrets';

export {
  EncryptionUpgradeConflict,
  loadEncryptionUpgradeObligations,
  upgradeEnvironmentEncryption,
} from './encryption-upgrade';
export type {
  EncryptionUpgradeObligations,
  EncryptionUpgradeRefusal,
  UpgradedSecret,
  UpgradedVersion,
  UpgradeEnvironmentParams,
  UpgradeEnvironmentResult,
} from './encryption-upgrade';

export {
  acceptInvitation,
  createInvitation,
  deleteExpiredInvitations,
  findInvitationByToken,
  findInvitationByTokenHash,
  invitationClaimQuery,
  joinOrganizationJustInTime,
  listInvitations,
  pendingInvitationsQuery,
  revokeInvitation,
  seatUsage,
} from './invitations';
export type {
  AcceptedInvitation,
  AcceptInvitationParams,
  CreateInvitationParams,
  InvitationClaim,
  InvitationListEntry,
  InvitationRecord,
  IssuedInvitation,
  JustInTimeJoin,
  SeatUsage,
} from './invitations';

export {
  consumeReauthProof,
  findFreshSignIn,
  issueReauthProof,
  markReauthCodeSent,
  recordFreshSignIn,
  recordReauthMfaPending,
  reserveReauthCodeSend,
  releaseReauthGuess,
  reserveReauthGuess,
} from './reauth';
export type { CodeSendReservation, GuessReservation, Reauthentication } from './reauth';

export {
  consumeAllCliAuthCodesForUser,
  consumeCliAuthCode,
  consumeCliAuthCodeByValue,
  createCliAuthCode,
  deleteExpiredCliAuthCodes,
} from './cli-auth';
export type { CliAuthCodeGrant, CreateCliAuthCodeParams, IssuedCliAuthCode } from './cli-auth';

export {
  createCliToken,
  createServiceToken,
  findCliTokenByHash,
  findCliTokenById,
  findServiceTokenByHash,
  isIpAllowed,
  listCliTokens,
  listServiceTokens,
  revokeAllCliTokensForUser,
  revokeCliTokensOfUser,
  revokeCliToken,
  revokeServiceToken,
  touchCliTokenUsage,
  touchServiceTokenUsage,
} from './tokens';
export type {
  CliTokenPrincipal,
  CliTokenSummary,
  CreateCliTokenParams,
  CreateServiceTokenParams,
  IssuedToken,
  ServiceTokenPrincipal,
  ServiceTokenSummary,
} from './tokens';

export { appendAuditEvents, clampAuditRange, MAX_AUDIT_RANGE_DAYS, queryAuditLogs } from './audit';
export type { AuditCursor, AuditLogFilter, AuditLogRecord, AuditPage, AuditWindow } from './audit';

export {
  claimWebhookEvent,
  createFreeSubscription,
  entitlementColumns,
  entitlementsFromRow,
  findSubscription,
  findUsage,
  loadEntitlements,
  recordFetches,
  recordMeteredUnits,
  setBilledSeats,
  subscriptionQuery,
  updateSubscription,
  usageQuery,
} from './subscriptions';
export type {
  SubscriptionEntitlementRow,
  SubscriptionPatch,
  SubscriptionRecord,
  UsageCounterRecord,
} from './subscriptions';

export {
  addFetchCounts,
  awaitingActivation,
  billedByDodo,
  billingCounts,
  carriesProviderIds,
  claimBillingAlert,
  claimBillingRequest,
  claimReminder,
  claimSeatSync,
  clearSeatSync,
  completeBillingRequest,
  completeSeatSync,
  confirmReschedule,
  consumeCheckout,
  countOrgsWithDodoCustomer,
  currentUsage,
  deadLetterSeatSync,
  deferSeatSync,
  detachFromProvider,
  ensureSeatSync,
  failSeatSync,
  findBillingOrganization,
  findCheckout,
  findCheckoutByNonce,
  findOpenCheckout,
  findOrgIdByDodoCustomer,
  findOrgIdByDodoSubscription,
  findOrgIdByInvoicedPayment,
  findSeatSync,
  listAwaitingActivation,
  listDueSeatSyncs,
  listEndedCancellations,
  listLapsedTrials,
  listLongHolds,
  listMeterableUsage,
  listOwnerRecipients,
  listProviderSubscriptions,
  listSeatSyncs,
  listUnpaidTrialHolds,
  liveOrganizationExists,
  lockSubscription,
  markMeteredUnitsSent,
  operatorBillingEdit,
  operatorManaged,
  oweReschedule,
  pruneBillingRequests,
  pruneReminders,
  queueBilledSeatSync,
  queueSeatSync,
  raiseCurrentUsageAllowance,
  recordCheckout,
  recordLicenseKey,
  recordTrial,
  releaseBillingRequest,
  releaseSeatSync,
  reminderSentSince,
  SEAT_SYNC_MAX_ATTEMPTS,
  SEAT_SYNC_SCHEDULED_CHANGE,
  seatedMemberCount,
  seatSyncGeneration,
  settleReschedule,
  trialAlreadyUsed,
  upgradeRequestedSince,
  USAGE_PERIOD_START,
  writeSubscriptionState,
} from './billing';
export type {
  BillingRequestClaim,
  CheckoutRecord,
  MeterableUsage,
  OperatorBillingEdit,
  ProviderSubscriptionPatch,
  SeatSyncRecord,
} from './billing';

export {
  addPlatformAdmin,
  isPlatformAdmin,
  listPlatformAdmins,
  removePlatformAdmin,
} from './platform-admins';
export type { AdminChangeActor, PlatformAdminListing } from './platform-admins';

export {
  ADMIN_OWNER_EMAILS_SHOWN,
  containsPattern,
  countAdminTotals,
  figuresOf,
  findUserForAdmin,
  listOrganizationMembersForAdmin,
  listOrganizationsForAdmin,
  listUserOrganizationsForAdmin,
  listUsersForAdmin,
  organizationFiguresForAdmin,
} from './admin-monitoring';
export type {
  AdminCursor,
  AdminOrganizationFigures,
  AdminOrganizationMember,
  AdminPage,
  AdminTotals,
  AdminUserListing,
  AdminUserMembership,
} from './admin-monitoring';

export {
  applyPlanGrant,
  createPromoCode,
  endPlanGrant,
  findOrganizationsForAdmin,
  findPromoCode,
  findPromoCodeById,
  listGrantsEndingBy,
  listPlanGrants,
  listPromoCodes,
  promoCodeExists,
  revokePromoCode,
  spendGrantRedemption,
} from './plan-grants';
export type {
  AdminOrganization,
  GrantablePlan,
  GrantListing,
  GrantRefusal,
  NewPromoCode,
  PlanGrantOutcome,
  PlanGrantRequest,
  PromoCodeListing,
  PromoCodeRecord,
  RedemptionRefusal,
} from './plan-grants';

export {
  countUsableServiceTokens,
  findEnvironmentsBySlugs,
  findProjectsReferencingEnvironments,
  listChildEnvironments,
  listProductionChildEnvironments,
  listProductionEnvironmentsReferencing,
  loadEnvironmentsByIds,
  loadEnvironmentsOfProjects,
  listUserEmails,
  loadSecretGraphMetadata,
  lockProjectEnvironments,
  lockReferenceGraph,
  setEnvironmentParent,
} from './references';
export type { GraphEnvironmentRecord, GraphSecretRecord } from './references';

export {
  countLiveCliDevices,
  countLiveEnvironments,
  countLiveProjects,
  countLiveServiceTokens,
  liveServiceToken,
  lockCapacity,
} from './capacity';
export type { CapacityScope } from './capacity';

export {
  deleteOverride,
  deleteOverridesForMember,
  listOverrides,
  MAX_OVERRIDES_PER_ENVIRONMENT,
  upsertOverride,
} from './overrides';
export type { OverrideOwner, OverrideRecord } from './overrides';

export {
  abandonDelivery,
  claimDeliveries,
  claimDueDeliveries,
  countWebhooks,
  createWebhook,
  deleteWebhook,
  disableWebhookForFailures,
  ENQUEUE_CHUNK,
  enqueueDeliveries,
  findWebhook,
  findWebhookWithSecret,
  listDeliveries,
  listEnabledWebhooksForEvent,
  listEnabledWebhooksForEvents,
  listWebhooks,
  loadOrgKeyForSealing,
  loadOrgKeyVersion,
  pruneWebhookDeliveries,
  recordDeliveryAttempt,
  releaseDeliveries,
  releaseStaleClaims,
  STALE_CLAIM_MS,
  updateWebhook,
} from './webhooks';
export type {
  ClaimedDelivery,
  CreateWebhookParams,
  DeliveryOutcome,
  DeliveryRecord,
  WebhookPatch,
  WebhookRecord,
  WebhookSecretMaterial,
  WebhookWithSecret,
} from './webhooks';

export {
  claimReadAlertDigest,
  foldWholeIpv4Sightings,
  listAdministratorAddresses,
  listOrgsOwedReadAlerts,
  listReadAlertRecipients,
  listReadSightings,
  markSightingsNotEmailed,
  loadNotificationPreferences,
  loadOrgPolicies,
  pruneReadSightings,
  recordReadSighting,
  saveNotificationPreferences,
  saveSecretPolicy,
  saveTokenPolicy,
  takeOwedSightings,
  updateEnvironmentPolicy,
} from './policies';
export type {
  EnvironmentPolicyPatch,
  NotificationPreferences,
  OrgPolicies,
  OwedSighting,
  SightingParams,
  SightingRecord,
} from './policies';

export {
  abandonShareLink,
  beginNotebookRekey,
  countLiveNotePages,
  countLiveShareLinks,
  createNotebook,
  deleteNotebook,
  deleteNoteFileRow,
  findNotebook,
  findNoteFile,
  findNoteOrgSettings,
  findNotePage,
  findNoteVersion,
  findShareLink,
  finishNotebookRekey,
  forgetNoteObjectDeletions,
  insertNoteFile,
  insertNotePage,
  insertNoteVersion,
  insertShareLink,
  latestNoteVersionAt,
  listNotePageGrants,
  listNoteShareCandidates,
  listNotePages,
  listNoteVersions,
  listShareLinks,
  liveShareLinkBytes,
  lockNoteSpace,
  makeNotebookRecoverable,
  markNoteFilesReferenced,
  MAX_LIVE_SHARE_LINKS,
  MAX_SHARE_OPEN_FAILURES,
  moveNotePage,
  NOTE_LIST_PAGE_SIZE,
  NOTE_OBJECT_PREFIX,
  NOTE_SHARE_LINK_KEEP_DAYS,
  NOTE_TRASH_DAYS,
  NOTE_UNREFERENCED_GRACE_HOURS,
  noteObjectKey,
  noteStorageBytes,
  noteUsageCounts,
  orgKeepsEscrow,
  orgPagesToReseal,
  ownedOrganizationEntitlementRows,
  pagesRestoredWith,
  countLiveNoteFolders,
  countNoteKinds,
  pruneNoteVersions,
  purgeNotePage,
  purgeNotesData,
  queueNoteObjectDeletion,
  rekeyOrgPage,
  reserveShareAttempt,
  releaseShareAttempt,
  endShareLink,
  shareLinkStillAllowed,
  referencedNoteFileIds,
  rekeyPersonalPage,
  removeMemberNoteGrants,
  removeNotePageGrant,
  resealNotebook,
  resealNotePageGrant,
  restoreNotePage,
  revokeShareLink,
  saveNoteOrgSettings,
  setNotePageFlags,
  setNotePageGrantRole,
  setOrgPageEscrow,
  spendShareView,
  takeNoteObjectDeletions,
  trashNotePage,
  updateNotePageContent,
  upsertNotePageGrants,
} from './notes';
export type {
  EscrowColumns,
  NewNotePage,
  NotebookRecord,
  NoteFileRecord,
  NoteGrantListing,
  NoteGrantView,
  NoteGrantWrite,
  NoteOrgSettingsRecord,
  NotePageContentChange,
  NotePageRecord,
  NotePageSummary,
  NotePurgeReport,
  NoteShareCandidate,
  NoteShareLinkRecord,
  NoteSpace,
  NoteVersionRecord,
} from './notes';

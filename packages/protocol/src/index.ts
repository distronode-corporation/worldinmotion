// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

export { b64u, bytesEqual, canon, canonBytes, fitsUtf8, fromUtf8, hash, hmacSha256, sha256, utf8 } from "./encoding.ts";
export { hasDuplicateKeys, parseJson } from "./json.ts";
export { deviceIdFromSignPub, isId22, isName, isUlid, randomBytes, ulid, ulidTime } from "./ids.ts";
export { decodeKeys, deviceKeysFromSecrets, encodeKeys, generateDeviceKeys, type DeviceKeys, type EncodedKeys } from "./keys.ts";
export { signObject, verifyObject, type SignType } from "./sign.ts";
export { fail, LIMITS, ok, PROTOCOL, WIRE_VERSION, type Result } from "./limits.ts";
export {
  addressSchema,
  deviceRecordSchema,
  isMeshId,
  isRelayUrl,
  isRoom,
  joinDeviceSchema,
  relayDialUrl,
  roomName,
  roomSchema,
  rosterRefSchema,
  rosterSchema,
  safeParse,
  sessionAddressSchema,
  type DeviceRecord,
  type From,
  type JoinDevice,
  type Roster,
  type RosterRef,
} from "./schema.ts";
export {
  createGenesisRoster,
  createGenesisRosterWith,
  detectFork,
  findDevice,
  isRecoveryName,
  makeDeviceRecord,
  nextRoster,
  nextRosterWith,
  rosterRef,
  verifyGenesisRoster,
  verifyNextRoster,
  verifyRosterChain,
  type PublicKeys,
  type RosterChange,
} from "./roster.ts";
export {
  admitJoin,
  createInvite,
  createJoin,
  createJoinWith,
  inviteIdFromSecret,
  spkiPin,
  joinBodySchema,
  joinProof,
  parseInvite,
  sasFor,
  verifyJoin,
  verifyJoinProof,
  type InviteCode,
  type JoinBody,
} from "./invite.ts";
export { checkFreshness, dedupeExpiry, SeqTracker, type SeqObservation, type SeqTrackerJSON } from "./replay.ts";
export { findSecrets, frameCiForAgent, frameForAgent, frameNotice, sanitizeForDisplay, type AgentMessage, type CiLabel } from "./agent.ts";
export { hasHidden, replaceHidden } from "./hidden.ts";
export {
  blobChunkCount,
  fileSchema,
  isFileName,
  openBlob,
  sealBlob,
  type BlobChunk,
  type FileInfo,
} from "./blob.ts";
export { leaseKey } from "./lease.ts";
export {
  formatShortCode,
  isShortCode,
  newShortKey,
  openRdv,
  parseShortCode,
  rdvAnswerSchema,
  rdvId,
  rdvKey,
  sealRdv,
  HOSTED_RELAY,
  SHORT_CODE_RELAY,
  type RdvAnswer,
} from "./shortcode.ts";
export { createRecoveryIdentity, createRecoveryKeys, parseRecoveryCode, recoveryCode, verifyRecoveryChain, recoverySummary } from "./recovery.ts";
export {
  cardSchema,
  clientInfoSchema,
  workInfoSchema,
  openMessage,
  openMessageWith,
  PAUSE_MAX_MS,
  PAUSE_RULES,
  pauseSchema,
  plaintextSchema,
  pollSchema,
  RESULT_STATUSES,
  sealMessage,
  sealMessageWith,
  type KeyringReceiver,
  type SealOptions,
  type Card,
  type ClientInfo,
  type WorkInfo,
  type MessageKind,
  type PauseInfo,
  type Plaintext,
  type Poll,
  type Receiver,
  type ResultStatus,
  type SendHeader,
} from "./message.ts";
export {
  isPermitInput,
  PERMIT_CWD_MAX,
  PERMIT_INPUT_MAX,
  PERMIT_MAX_MS,
  permitDecisionBody,
  permitDecisionSchema,
  permitDigest,
  permitRequestSchema,
  permitSchema,
  permitVerdict,
  type PermitDecision,
  type PermitInfo,
  type PermitRequest,
} from "./permit.ts";
export { createPrekey, prekeyDeleteAt, prekeyId, prekeySchema, prekeyUsable, verifyPrekey, type Prekey } from "./prekey.ts";
export { signAuth, signAuthWith, signRecoverAuth, verifyAuth, verifyRecoverAuth, type AuthFields } from "./auth.ts";
export { CLOSE } from "./close.ts";
export { localKeyring, openBox, sealBox, signObjectWith, type BoxRequest, type Keyring, type Opened, type OpenRequest, type SealRequest } from "./keyring.ts";
export * from "./frames.ts";
export { isVectorKey, VECTOR_SEED_PUBLIC_KEYS } from "./vector-keys.ts";
export { relayInfoSchema, type RelayInfoDocument } from "./info.ts";
export { baseClaims, GITHUB_ISSUER, GITLAB_ISSUER, JWKS_URLS, JwksCache, parseJwks, parseJwt, unverifiedPayload, verifyJwtSignature, type BaseClaims, type Jwk, type Jwt, type JwksFetch } from "./jwt.ts";
export {
  checkCiPlaintext,
  checkCiTimes,
  checkSendAudience,
  CI_ISSUERS,
  CI_REF_MAX,
  ciAtFresh,
  ciCandidateTags,
  ciClaims,
  ciDedupeExpiry,
  ciNoticeOf,
  ciOneTimeKey,
  ciOpenRequest,
  ciRecipientCode,
  ciRefMatches,
  ciRuleRefSchema,
  ciRuleTag,
  ciSenderId,
  githubAudience,
  githubCountingKey,
  githubSeen,
  isCiFullRef,
  isCiRefPattern,
  isCiRuleRef,
  gitlabAudience,
  gitlabCountingKey,
  parseCiRecipientCode,
  parseCiRequest,
  sealCiNotice,
  verifyCiPrekey,
  verifyCiToken,
  type CiClaims,
  type CiRecipient,
  type CiSealOptions,
  type GithubClaims,
  type GithubSeen,
  type GitlabClaims,
  type KeyLookup,
} from "./ci.ts";
export {
  CI_SENT_STATUSES,
  ciDeliverFrameSchema,
  ciNoticeSchema,
  ciPlaintextSchema,
  ciPrekeyAnswerSchema,
  ciPrekeyRequestSchema,
  ciRulesAnswerSchema,
  ciRulesFrameSchema,
  ciSendRequestSchema,
  ciSentSchema,
  type CiDeliverFrame,
  type CiNotice,
  type CiPlaintext,
  type CiPrekeyRequest,
  type CiRequest,
  type CiRulesFrame,
  type CiSendRequest,
  type CiSentStatus,
  type CiVia,
} from "./ci-schema.ts";

// OIDC errors can contain the entire callback, token response or identity in their
// causes. Translate recognized failures to a closed vocabulary. Never print an Error,
// its message, or a value from the provider just because it looks like an identifier.
import { randomUUID } from 'node:crypto';
import * as oidc from 'openid-client';
import { SignInError } from './sso.js';

const providerErrors = new Set([
  'access_denied', 'invalid_request', 'unauthorized_client', 'unsupported_response_type', 'invalid_scope',
  'server_error', 'temporarily_unavailable', 'invalid_client', 'invalid_grant', 'unsupported_grant_type',
  'interaction_required', 'login_required', 'account_selection_required', 'consent_required',
]);

const networkCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function providerFailure(stage, code) {
  return { stage, category: 'provider_error', ...(providerErrors.has(code) ? { providerError: code } : {}) };
}

const clientCodes = new Map([
  ['OAUTH_INVALID_RESPONSE', 'invalid_response'],
  ['OAUTH_RESPONSE_IS_NOT_CONFORM', 'unexpected_status'],
  ['OAUTH_RESPONSE_IS_NOT_JSON', 'unexpected_content_type'],
  ['OAUTH_PARSE_ERROR', 'parse_error'],
  ['OAUTH_MISSING_SERVER_METADATA', 'metadata_missing'],
  ['OAUTH_INVALID_SERVER_METADATA', 'metadata_invalid'],
  ['OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED', 'metadata_mismatch'],
  ['OAUTH_HTTP_REQUEST_FORBIDDEN', 'https_required'],
  ['OAUTH_REQUEST_PROTOCOL_FORBIDDEN', 'unsupported_protocol'],
  ['OAUTH_UNSUPPORTED_OPERATION', 'unsupported_operation'],
  ['OAUTH_TIMEOUT', 'timeout'],
  ['OAUTH_ABORT', 'aborted'],
  ['OAUTH_JWT_CLAIM_COMPARISON_FAILED', 'claim_mismatch'],
  ['OAUTH_JWT_TIMESTAMP_CHECK_FAILED', 'claim_time_invalid'],
  ['OAUTH_KEY_SELECTION_FAILED', 'key_selection_failed'],
]);

const callbackChecks = new Map([
  ['unexpected "state" response parameter value', 'state_mismatch'],
  ['response parameter "state" missing', 'state_missing'],
  ['no authorization code in "callbackParameters"', 'code_missing'],
  ['unexpected "iss" (issuer) response parameter value', 'issuer_mismatch'],
  ['response parameter "iss" (issuer) missing', 'issuer_missing'],
  ['"state" parameter must be provided only once', 'duplicate_state'],
  ['"code" parameter must be provided only once', 'duplicate_code'],
]);

// openid-client wraps oauth4webapi's more specific check in ClientError.cause.
// Several unrelated checks report the same top-level OAUTH_INVALID_RESPONSE.
function clientFailure(stage, error) {
  const { code, cause } = error;
  const category = clientCodes.get(code);
  const oidcError = error instanceof oidc.ClientError ? 'ClientError' : 'OperationProcessingError';
  const details = { oidcError, ...(category ? { oidcCode: code } : {}) };
  if (cause instanceof Response) {
    details.providerStatus = cause.status;
    if (stage === 'grant') stage = 'token_exchange';
  }
  const check = cause?.cause;
  const message = typeof cause?.message === 'string' ? cause.message : '';
  const attribute = check?.attribute ?? cause?.attribute;
  if (['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'].includes(attribute)) details.attribute = attribute;
  if (stage === 'grant' && code === 'OAUTH_INVALID_RESPONSE') {
    const reason = callbackChecks.get(message);
    if (reason) return { stage: 'authorization_response', category: reason, ...details };
    if (message === 'Invalid JWT') return { stage: 'id_token', category: 'malformed_token', ...details };
    if (check?.body) {
      const field = /^"response" body "(id_token|access_token|token_type|expires_in|refresh_token|scope)" property /.exec(message)?.[1];
      if (field) {
        const problem = check.body[field] === undefined ? 'missing' : 'invalid';
        return { stage: 'token_exchange', category: `${field}_${problem}`, ...details };
      }
      stage = 'token_exchange';
    }
  }
  if (check?.claims) {
    const invalid = /^(?:unexpected )?JWT "(iss|aud|exp|iat|nbf|sub|nonce)" .* claim (missing|type)$/.exec(message);
    if (invalid) return { stage: 'id_token', category: invalid[2] === 'missing' ? 'claim_missing' : 'claim_invalid', claim: invalid[1], ...details };
    if (['iss', 'aud', 'exp', 'iat', 'nbf', 'sub', 'nonce', 'azp', 'auth_time'].includes(check.claim)) details.claim = check.claim;
    stage = 'id_token';
  }
  return { stage, category: category || 'client_error', ...details };
}

function describe(stage, error) {
  if (stage === 'authorization_response') return providerFailure(stage, error);
  if (stage === 'account' && [400, 403, 409].includes(error.status)) return { stage, category: 'account_rejected' };
  if (error instanceof SignInError) {
    if (!error.cause) return { stage: error.stage, category: error.category };
    stage = error.stage;
    error = error.cause;
  }
  if (error instanceof oidc.ResponseBodyError) {
    return { ...providerFailure('token_exchange', error.error), providerStatus: error.status,
      oidcError: 'ResponseBodyError', oidcCode: 'OAUTH_RESPONSE_BODY_ERROR' };
  }
  if (error instanceof oidc.WWWAuthenticateChallengeError) {
    return { stage: 'token_exchange', category: 'authentication_challenge', providerStatus: error.status,
      oidcError: 'WWWAuthenticateChallengeError', oidcCode: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE' };
  }
  if (error instanceof oidc.ClientError || (error?.name === 'OperationProcessingError' && clientCodes.has(error.code))) {
    return clientFailure(stage, error);
  }
  if (error instanceof TypeError && error.code === 'ERR_INVALID_URL') return { stage, category: 'invalid_url' };
  const networkCode = error?.cause?.code;
  if (networkCodes.has(networkCode)) return { stage, category: 'network_error', networkCode };
  return { stage, category: stage === 'discovery' ? 'discovery_failed' : 'internal_error' };
}

/** One event per failed request. Only the server-generated ID goes to the browser. */
export function logSignInFailure(stage, status, error) {
  const requestId = randomUUID();
  console.error(JSON.stringify({
    event: 'oidc_sign_in_failed', timestamp: new Date().toISOString(), requestId, status, ...describe(stage, error),
  }));
  return requestId;
}

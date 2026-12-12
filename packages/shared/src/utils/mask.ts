/**
 * Credential masking utilities
 *
 * Provides consistent masking of sensitive credentials for display.
 */

export type CredentialType = 'api_key' | 'oauth_token' | 'generic';

export interface MaskOptions {
  /** Type of credential for type-specific masking */
  type?: CredentialType;
  /** Text to show when value is null/undefined */
  notSetText?: string;
}

export function isMaskedCredential(value: string | undefined | null): boolean {
  if (!value) {
    return false;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  return trimmed.includes('•') || trimmed.includes('...') || /^\*+$/.test(trimmed);
}

import { z } from 'zod';
import { endpointIdSchema, parseSessionAddress } from './endpoints.js';
import { nonBlankStringSchema, threadIdSchema, validateNonBlankString } from './primitives.js';

export const MAX_CONTACTS = 10_000;

export const contactAliasSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((alias) => alias === alias.trim() && alias === alias.toLocaleLowerCase('en-US'), {
    message: 'Contact alias must be normalized',
  });

export const contactSchema = z.object({
  alias: contactAliasSchema,
  endpointId: endpointIdSchema,
  threadId: threadIdSchema,
  project: nonBlankStringSchema.optional(),
  displayLabel: nonBlankStringSchema.optional(),
  lastSeenAt: z.iso.datetime().optional(),
});

export type Contact = z.infer<typeof contactSchema>;

export interface ContactInput {
  readonly alias: string;
  readonly endpointId: string;
  readonly threadId: string;
  readonly project?: string;
  readonly displayLabel?: string;
  readonly lastSeenAt?: string;
}

export interface PeerSummary {
  readonly address: string;
  readonly parentThreadId?: string | null;
  readonly endpointId: string;
  readonly threadId: string;
  readonly alias?: string;
  readonly project?: string;
  readonly displayLabel?: string;
  readonly lastSeenAt?: string;
  readonly status?: string;
  readonly live: boolean;
}

export type FindPeersResult =
  | { readonly kind: 'none'; readonly matches: readonly [] }
  | { readonly kind: 'one'; readonly matches: readonly [PeerSummary] }
  | { readonly kind: 'many'; readonly matches: readonly PeerSummary[] };

export function normalizeContactAlias(alias: string): string {
  return contactAliasSchema.parse(
    validateNonBlankString(alias, 'Contact alias').toLocaleLowerCase('en-US'),
  );
}

function looksLikeThreadId(value: string): boolean {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.trim());
}

export function assertUsableAlias(alias: string): void {
  if (parseSessionAddress(alias) || looksLikeThreadId(alias)) {
    throw new Error('A contact alias cannot be a session address or UUID');
  }
}

export function validateContact(input: ContactInput): Contact {
  const alias = normalizeContactAlias(input.alias);
  assertUsableAlias(alias);
  return contactSchema.parse({ ...input, alias });
}

export function findPeers(query: string, peers: readonly PeerSummary[]): FindPeersResult {
  const normalizedQuery = validateNonBlankString(query, 'Contact query').toLocaleLowerCase('en-US');
  const exactAlias = peers.filter((peer) => peer.alias === normalizedQuery);
  if (exactAlias.length > 0) {
    assertUsableAlias(normalizedQuery);
  }
  if (exactAlias.length === 1 && exactAlias[0] !== undefined) {
    return { kind: 'one', matches: [exactAlias[0]] };
  }
  const threadIdQuery = looksLikeThreadId(normalizedQuery);
  const addressQuery = parseSessionAddress(query);
  const matches = peers.filter((peer) => {
    if (addressQuery) {
      return peer.endpointId === addressQuery.endpointId && peer.threadId === addressQuery.threadId;
    }
    if (threadIdQuery) {
      return peer.threadId.toLowerCase() === normalizedQuery;
    }
    return [peer.alias, peer.project, peer.displayLabel, peer.threadId]
      .filter((value): value is string => value !== undefined)
      .some((value) => value.toLocaleLowerCase('en-US').includes(normalizedQuery));
  });
  if (matches.length === 0) {
    return { kind: 'none', matches: [] };
  }
  if (matches.length === 1 && matches[0] !== undefined) {
    return { kind: 'one', matches: [matches[0]] };
  }
  return { kind: 'many', matches };
}

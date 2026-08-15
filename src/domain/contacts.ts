import { z } from 'zod';
import { endpointIdSchema } from './endpoints.js';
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

export function validateContact(input: ContactInput): Contact {
  return contactSchema.parse({ ...input, alias: normalizeContactAlias(input.alias) });
}

export function findPeers(query: string, peers: readonly PeerSummary[]): FindPeersResult {
  const normalizedQuery = validateNonBlankString(query, 'Contact query').toLocaleLowerCase('en-US');
  const exactAlias = peers.filter((peer) => peer.alias === normalizedQuery);
  if (exactAlias.length === 1 && exactAlias[0] !== undefined) {
    return { kind: 'one', matches: [exactAlias[0]] };
  }
  const matches = peers.filter((peer) =>
    [peer.alias, peer.project, peer.displayLabel, peer.threadId]
      .filter((value): value is string => value !== undefined)
      .some((value) => value.toLocaleLowerCase('en-US').includes(normalizedQuery)),
  );
  if (matches.length === 0) {
    return { kind: 'none', matches: [] };
  }
  if (matches.length === 1 && matches[0] !== undefined) {
    return { kind: 'one', matches: [matches[0]] };
  }
  return { kind: 'many', matches };
}

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { validateNonBlankString, validateThreadId } from './primitives.js';

export const endpointIdSchema = z.string().regex(/^ep_[A-Za-z0-9_-]{22}$/);
export const endpointSourceSchema = z.enum(['explicit', 'environment', 'default', 'registered']);

export const endpointCandidateSchema = z
  .object({
    endpointId: endpointIdSchema,
    socketPath: z.string().trim().min(1),
    source: endpointSourceSchema,
    profile: z.enum(['current', 'peer']).optional(),
    includeLoaded: z.boolean().optional(),
    label: z.string().trim().min(1).optional(),
  })
  .refine(
    (candidate) => resolve(candidate.socketPath) === candidate.socketPath,
    'Endpoint socket path must be canonical and absolute',
  )
  .refine(
    (candidate) => candidate.endpointId === endpointIdForCanonicalPath(candidate.socketPath),
    'Endpoint id does not match its canonical socket path',
  );

export type EndpointSource = z.infer<typeof endpointSourceSchema>;

export type EndpointCandidate = Readonly<z.infer<typeof endpointCandidateSchema>>;

export interface SessionAddress {
  readonly endpointId: string;
  readonly threadId: string;
}

export async function canonicalizeSocketPath(socketPath: string): Promise<string> {
  const absolutePath = resolve(validateNonBlankString(socketPath, 'Socket path'));
  try {
    return await realpath(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return absolutePath;
    }
    throw error;
  }
}

export function validateEndpointId(value: string, label = 'Endpoint id'): string {
  const result = endpointIdSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`${label} is invalid`);
  }
  return result.data;
}

export function endpointIdForCanonicalPath(canonicalSocketPath: string): string {
  const digest = createHash('sha256')
    .update(validateNonBlankString(canonicalSocketPath, 'Canonical socket path'))
    .digest('base64url')
    .slice(0, 22);
  return `ep_${digest}`;
}

export async function createEndpointCandidate(
  socketPath: string,
  source: EndpointSource,
  label?: string,
): Promise<EndpointCandidate> {
  const canonicalSocketPath = await canonicalizeSocketPath(socketPath);
  const validatedSource = endpointSourceSchema.safeParse(source);
  if (!validatedSource.success) {
    throw new Error('Endpoint source is invalid');
  }
  const validatedLabel =
    label === undefined ? undefined : validateNonBlankString(label, 'Endpoint label');
  return endpointCandidateSchema.parse({
    endpointId: endpointIdForCanonicalPath(canonicalSocketPath),
    socketPath: canonicalSocketPath,
    source: validatedSource.data,
    ...(validatedLabel === undefined ? {} : { label: validatedLabel }),
  });
}

export async function validateEndpointCandidate(value: unknown): Promise<EndpointCandidate> {
  const parsed = endpointCandidateSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Endpoint candidate is invalid');
  }
  if ((await canonicalizeSocketPath(parsed.data.socketPath)) !== parsed.data.socketPath) {
    throw new Error('Endpoint candidate socket path is not canonical');
  }
  return parsed.data;
}

export function formatSessionAddress(endpointId: string, threadId: string): string {
  return `${validateEndpointId(endpointId)}:${validateThreadId(threadId)}`;
}

export function parseSessionAddress(value: string): SessionAddress | null {
  const address = validateNonBlankString(value, 'Session address');
  const separatorIndex = address.indexOf(':');
  if (separatorIndex === -1) {
    return null;
  }
  const endpointId = address.slice(0, separatorIndex);
  if (!endpointId.startsWith('ep_')) {
    return null;
  }
  return {
    endpointId: validateEndpointId(endpointId),
    threadId: validateThreadId(address.slice(separatorIndex + 1), 'Target thread id'),
  };
}

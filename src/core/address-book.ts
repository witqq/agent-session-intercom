import type { CodexThread } from '../app-server/schemas.js';
import type { Contact, PeerSummary } from '../domain/contacts.js';
import { formatSessionAddress } from '../domain/endpoints.js';
import { sessionProjectName, type EndpointDiscoveryResult } from './discover-sessions.js';

export interface ContactObservation {
  readonly endpointId: string;
  readonly threadId: string;
  readonly project?: string;
  readonly displayLabel?: string;
  readonly lastSeenAt?: string;
}

export function contactObservation(endpointId: string, thread: CodexThread): ContactObservation {
  const rawProject = sessionProjectName(thread);
  const project = rawProject === null || rawProject.trim().length === 0 ? undefined : rawProject;
  const displayLabel = thread.name?.trim();
  const lastSeenAt = timestampToIso(thread.updatedAt);
  return {
    endpointId,
    threadId: thread.id,
    ...(project === undefined ? {} : { project }),
    ...(displayLabel === undefined || displayLabel.length === 0 ? {} : { displayLabel }),
    ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
  };
}

export function contactObservations(
  endpoints: readonly EndpointDiscoveryResult[],
): ContactObservation[] {
  return endpoints.flatMap((endpoint) =>
    endpoint.sessions.map((session) => contactObservation(session.endpointId, session.thread)),
  );
}

export function buildPeerSummaries(
  endpoints: readonly EndpointDiscoveryResult[],
  contacts: readonly Contact[],
): PeerSummary[] {
  const peers = new Map<string, PeerSummary>();
  const contactsByAddress = new Map(
    contacts.map((contact) => [
      formatSessionAddress(contact.endpointId, contact.threadId),
      contact,
    ]),
  );
  const sessionsByAddress = new Map(
    endpoints.flatMap((endpoint) => endpoint.sessions).map((session) => [session.address, session]),
  );
  for (const contact of contacts) {
    const address = formatSessionAddress(contact.endpointId, contact.threadId);
    peers.set(address, {
      address,
      endpointId: contact.endpointId,
      threadId: contact.threadId,
      alias: contact.alias,
      ...(contact.project === undefined ? {} : { project: contact.project }),
      ...(contact.displayLabel === undefined ? {} : { displayLabel: contact.displayLabel }),
      ...(contact.lastSeenAt === undefined ? {} : { lastSeenAt: contact.lastSeenAt }),
      live: false,
    });
  }
  for (const observation of contactObservations(endpoints)) {
    const address = formatSessionAddress(observation.endpointId, observation.threadId);
    const contact = contactsByAddress.get(address);
    const session = sessionsByAddress.get(address);
    peers.set(address, {
      address,
      endpointId: observation.endpointId,
      threadId: observation.threadId,
      ...(contact === undefined ? {} : { alias: contact.alias }),
      ...(observation.project === undefined ? {} : { project: observation.project }),
      ...(observation.displayLabel === undefined ? {} : { displayLabel: observation.displayLabel }),
      ...(observation.lastSeenAt === undefined ? {} : { lastSeenAt: observation.lastSeenAt }),
      ...(session === undefined ? {} : { status: session.thread.status.type }),
      ...(session?.thread.parentThreadId === undefined
        ? {}
        : { parentThreadId: session.thread.parentThreadId }),
      live: true,
    });
  }
  return [...peers.values()].sort((left, right) => left.address.localeCompare(right.address));
}

function timestampToIso(timestamp: number | undefined): string | undefined {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp < 0) {
    return undefined;
  }
  return new Date(timestamp * 1_000).toISOString();
}

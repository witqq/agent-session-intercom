import { type EndpointCandidate, validateEndpointCandidate } from '../domain/endpoints.js';
import {
  EndpointRegistryFullError,
  registeredEndpointSchema,
  type LocalStateStore,
  type RegisteredEndpoint,
} from '../state/local-state.js';

export type EndpointRegistrationStatus = 'registered' | 'registry-full';

export async function registerEndpointIfCapacity(
  store: LocalStateStore,
  candidate: EndpointCandidate,
): Promise<EndpointRegistrationStatus> {
  try {
    await store.addEndpoint(await toRegisteredEndpoint(candidate));
    return 'registered';
  } catch (error) {
    if (error instanceof EndpointRegistryFullError) {
      return 'registry-full';
    }
    throw error;
  }
}

export async function toRegisteredEndpoint(
  candidate: EndpointCandidate,
  addedAt = new Date().toISOString(),
): Promise<RegisteredEndpoint> {
  const validatedCandidate = await validateEndpointCandidate(candidate);
  return registeredEndpointSchema.parse({
    endpointId: validatedCandidate.endpointId,
    socketPath: validatedCandidate.socketPath,
    addedAt,
    ...(validatedCandidate.label === undefined ? {} : { label: validatedCandidate.label }),
  });
}

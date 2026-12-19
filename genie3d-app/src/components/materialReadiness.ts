export interface MaterialCapability {
  learned_backend_ready?: boolean;
  available?: boolean;
  summary?: string;
}

export interface MaterialCapabilities {
  advanced_pbr?: MaterialCapability;
  semantic_materials?: MaterialCapability;
}

export function materialReadiness(capability: MaterialCapability | undefined, failed: boolean) {
  const ready = capability?.learned_backend_ready === true && capability.available === true;
  return {
    ready,
    label: ready ? 'Trained backend ready' : capability ? 'Backend setup required' : failed ? 'Backend status unavailable' : 'Checking backend…',
    description: capability?.summary ?? 'Connect to the local backend to check material availability.',
  };
}

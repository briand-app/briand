import { defineModule, recordCodecs } from '@enbox/api';
import type { FleetTierId } from './fleet-tiers';
import type { ConnectorRegistrationEntry, FidesTaintLabel, UserCapabilitySpec } from './capability-contract';

/**
 * Owner-Custodied Compute Fleet & Worker Pool Protocol.
 * Manages personal VMs, stateful worker identities (encrypted PortableIdentity escrow),
 * multi-worker workflows, and user-defined tool capabilities.
 */
export const WORKER_FLEET_PROTOCOL_URI = 'https://enbox.id/protocols/worker-fleet/v1';

export type MachineStatus = 'running' | 'suspended' | 'stopped';
export type WorkerStatus = 'active' | 'idle' | 'running' | 'sleeping' | 'proposal_ready' | 'retired';
export type WorkflowStatus = 'queued' | 'running' | 'awaiting_acceptance' | 'completed' | 'failed';

export interface FleetMachineRecord {
  schemaVersion: 1;
  machineId: string;
  volumeId: string;
  coordinatorDid: string;
  tier: FleetTierId;
  region: string;
  cpus: number;
  memoryMb: number;
  volumeGb: number;
  maxLots: number;
  maxConcurrentLots: number;
  idleTimeoutSeconds: number;
  status: MachineStatus;
  activeComputeSeconds: number;
  updatedAt: string;
}

export interface FleetWorkerRecord {
  schemaVersion: 1;
  slotIndex: number;
  workerDid: string;
  name: string;
  role: string;
  specialty: string;
  /** Encrypted PortableIdentity escrow so only the owner's DWN key decrypts worker keys. */
  portableIdentity: Record<string, unknown>;
  dwnEndpoints: string[];
  activeGrantIds: string[];
  status: WorkerStatus;
  createdAt: string;
  updatedAt: string;
}

export interface FleetWorkflowStep {
  stepId: string;
  slotIndex: number;
  workerDid: string;
  task: string;
  dependsOn: string[];
  grantedProtocols?: string[];
  status: 'queued' | 'running' | 'completed' | 'failed';
  runId?: string;
  proposalId?: string;
  outputSummary?: string;
  taintLabels?: FidesTaintLabel[];
  autoCommitted?: boolean;
  committedRecordId?: string;
}

export interface FleetWorkflowRecord {
  schemaVersion: 1;
  workflowId: string;
  title: string;
  goal: string;
  steps: FleetWorkflowStep[];
  status: WorkflowStatus;
  autoCommittedCount?: number;
  pendingProposalCount?: number;
  createdAt: string;
  updatedAt: string;
}

export type FleetCapabilityRecord = UserCapabilitySpec;
export type FleetConnectorRecord = ConnectorRegistrationEntry;
export type { ConnectorRegistrationEntry };

/** Owner-custodied Worker Fleet registry in the user's main DWN. Escrows each
 * worker's PortableIdentity encrypted at rest so workers survive machine/volume replacement. */
export const WorkerFleetProtocol = defineModule({
  definition: {
    module: WORKER_FLEET_PROTOCOL_URI,
    published: false,
    types: {
      machine: {
        schema: 'https://enbox.id/schemas/worker-fleet/machine/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      worker: {
        schema: 'https://enbox.id/schemas/worker-fleet/worker/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      workflow: {
        schema: 'https://enbox.id/schemas/worker-fleet/workflow/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      capability: {
        schema: 'https://enbox.id/schemas/worker-fleet/capability/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      connector: {
        schema: 'https://enbox.id/schemas/worker-fleet/connector/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      machine: {
        $size: { max: 65_536 },
      },
      worker: {
        $size: { max: 131_072 },
        $tags: {
          $requiredTags: ['slotKey'],
          $allowUndefinedTags: false,
          slotKey: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
      workflow: {
        $size: { max: 262_144 },
      },
      capability: {
        $size: { max: 131_072 },
      },
      connector: {
        $size: { max: 131_072 },
        $tags: {
          $requiredTags: ['clientId'],
          $allowUndefinedTags: false,
          clientId: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  } as const,
  codecs: {
    machine: recordCodecs.json<FleetMachineRecord>(),
    worker: recordCodecs.json<FleetWorkerRecord>(),
    workflow: recordCodecs.json<FleetWorkflowRecord>(),
    capability: recordCodecs.json<FleetCapabilityRecord>(),
    connector: recordCodecs.json<FleetConnectorRecord>(),
  },
});

/**
 * Pub/Sub API gRPC client (RQ-0036 F1, ADR-0032): TLS to the configured endpoint, auth as call
 * metadata (`accesstoken`, `instanceurl`, `tenantid`). The endpoint must be a documented Pub/Sub
 * API host and port (RQ-0218, DL-1317) or a loopback address for the local fake server;
 * plaintext is allowed only to loopback.
 */
import {
  credentials,
  Metadata,
  type Client,
  type ClientDuplexStream,
  type ServiceClientConstructor,
  type ServiceError,
} from '@grpc/grpc-js';
import {
  loadPubSubPackage,
  PUBSUB_DEFAULT_ENDPOINT,
  type FetchRequestMessage,
  type FetchResponseMessage,
  type SchemaInfoMessage,
} from './proto.ts';
import type { TrustedInstanceOrigin } from '../instance-host.ts';
import { SalesforceConfigError } from '../jwt.ts';
import { requireTrustedOrigin } from '../request-origin.ts';

export interface PubSubAuth {
  /** OAuth access token of the integration user (T-0063 connection store). */
  accessToken: string;
  /** https://<my domain>.my.salesforce.com, checked: from `getAccessToken` (T-0321). */
  instanceUrl: TrustedInstanceOrigin;
  /** The 18-character org id. */
  tenantId: string;
}

/** Call metadata; the instance URL is re-checked first (`untrusted_instance_url`, T-0321). */
export function pubSubMetadata(auth: PubSubAuth): Metadata {
  const instanceUrl = requireTrustedOrigin(auth.instanceUrl);
  const m = new Metadata();
  m.set('accesstoken', auth.accessToken);
  m.set('instanceurl', instanceUrl);
  m.set('tenantid', auth.tenantId);
  return m;
}

export type SubscribeCall = ClientDuplexStream<FetchRequestMessage, FetchResponseMessage>;

export interface PubSubClient {
  subscribe(metadata: Metadata): SubscribeCall;
  getSchema(schemaId: string, metadata: Metadata): Promise<SchemaInfoMessage>;
  close(): void;
}

type RawPubSubClient = Client & {
  Subscribe(metadata: Metadata): SubscribeCall;
  GetSchema(
    req: { schemaId: string },
    metadata: Metadata,
    cb: (err: ServiceError | null, res?: SchemaInfoMessage) => void,
  ): void;
};

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/;

/** The documented Pub/Sub API hosts: global and Germany (RQ-0218 S1, S2). */
export const PUBSUB_ENDPOINT_HOSTS: readonly string[] = Object.freeze([
  'api.pubsub.salesforce.com',
  'api.deu.pubsub.salesforce.com',
]);
/** The documented ports (RQ-0218 S1). */
export const PUBSUB_ENDPOINT_PORTS: readonly string[] = Object.freeze(['443', '7443']);

/** `host:port` with a documented host and port (host case-insensitive); nothing else. */
function isSalesforcePubSubEndpoint(endpoint: string): boolean {
  const m = /^([A-Za-z0-9.-]+):(\d+)$/.exec(endpoint);
  return (
    m !== null &&
    PUBSUB_ENDPOINT_HOSTS.includes((m[1] ?? '').toLowerCase()) &&
    PUBSUB_ENDPOINT_PORTS.includes(m[2] ?? '')
  );
}

/**
 * A client for the Pub/Sub API endpoint. The access token goes to this endpoint as call metadata,
 * so it must be a documented Salesforce Pub/Sub host and port, or a loopback test server; anything
 * else throws SalesforceConfigError before a channel exists (T-0321, INFO-1).
 */
export function createPubSubClient(
  endpoint: string = PUBSUB_DEFAULT_ENDPOINT,
  opts: { insecure?: boolean } = {},
): PubSubClient {
  const loopback = LOOPBACK.test(endpoint);
  if (opts.insecure && !loopback) {
    throw new SalesforceConfigError(
      'pubsub: plaintext gRPC is only allowed to a loopback test server',
    );
  }
  if (!loopback && !isSalesforcePubSubEndpoint(endpoint)) {
    throw new SalesforceConfigError(
      `pubsub: the endpoint must be one of ${PUBSUB_ENDPOINT_HOSTS.join(', ')} on port ${PUBSUB_ENDPOINT_PORTS.join(' or ')}`,
    );
  }
  const pkg = loadPubSubPackage().grpc as unknown as {
    eventbus: { v1: { PubSub: ServiceClientConstructor } };
  };
  const raw = new pkg.eventbus.v1.PubSub(
    endpoint,
    opts.insecure ? credentials.createInsecure() : credentials.createSsl(),
  ) as unknown as RawPubSubClient;
  return {
    subscribe: (metadata) => raw.Subscribe(metadata),
    getSchema: (schemaId, metadata) =>
      new Promise((resolve, reject) => {
        raw.GetSchema({ schemaId }, metadata, (err, res) => {
          if (err || !res) reject(err ?? new Error('pubsub: empty GetSchema response'));
          else resolve(res);
        });
      }),
    close: () => {
      raw.close();
    },
  };
}

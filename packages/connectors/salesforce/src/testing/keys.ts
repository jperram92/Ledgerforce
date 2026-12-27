/**
 * Test-only key material, generated at runtime (never committed). The minimal self-signed v3
 * certificate writer that started here (DL-0108) is production code since T-0518
 * (`certificate-writer.ts`, ADR-0151); this keeps the test helpers' signatures.
 */
import { generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { writeSelfSignedCertificate } from '../certificate-writer.ts';

export interface TestKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  privateKeyPem: string;
}

export function generateTestKeyPair(modulusLength = 2048): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength });
  return {
    privateKey,
    publicKey,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/**
 * Self-signed certificate PEM for `keys`, valid from notBefore to notAfter (second precision).
 * T-0518: delegates to the production writer (ADR-0151), which this helper started as.
 */
export function selfSignedCertificate(
  keys: Pick<TestKeyPair, 'privateKey' | 'publicKey'>,
  notBefore: Date,
  notAfter: Date,
  commonName = 'ledgerforce-test-integration',
  random: Buffer = randomBytes(8),
): string {
  return writeSelfSignedCertificate(keys, { commonName, notBefore, notAfter, serial: random });
}

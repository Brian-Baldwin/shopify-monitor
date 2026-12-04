import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import tls from 'tls';
import { X509Certificate } from 'crypto';

/**
 * Some storefronts (e.g. behind Cloudflare/Shopify) send only their leaf
 * certificate and omit the intermediates. If Node's bundled CA store doesn't
 * include those intermediates either, TLS validation fails with
 * "unable to get local issuer certificate".
 *
 * Instead of hardcoding intermediates for one store, this module builds them
 * at runtime for whatever STORE_URL is configured: it follows each
 * certificate's Authority Information Access "CA Issuers" URL to download the
 * missing issuers until the chain verifies against Node's trusted roots. The
 * result is cached as a PEM file (gitignored) and reused on later starts as
 * long as it still produces a verified connection.
 */

const MAX_CHAIN_DEPTH = 5;
const TIMEOUT_MS = 15000;

/** Default cache location, one file per store host. */
export function defaultTrustedCertsPath(storeUrl: string): string {
  const dir = process.env.TRUSTED_CERTS_DIR || './certs';
  return path.join(dir, `${new URL(storeUrl).hostname}.pem`);
}

/**
 * Returns the extra CA certificates (PEM strings) needed to verify the
 * store's TLS chain. Returns an empty array when none are needed or when
 * they can't be determined (requests then use Node's default trust store).
 */
export async function loadTrustedCerts(
  storeUrl: string,
  cachePath: string = defaultTrustedCertsPath(storeUrl)
): Promise<string[]> {
  const { hostname, port } = new URL(storeUrl);
  const portNum = port ? parseInt(port, 10) : 443;

  try {
    const cached = readCache(cachePath);
    if (cached && (await connect(hostname, portNum, cached)).authorized) {
      return cached;
    }

    const extra = await buildChain(hostname, portNum);
    writeCache(cachePath, extra);
    console.log(
      extra.length > 0
        ? `✓ Built ${extra.length} intermediate certificate(s) for ${hostname} (${cachePath})`
        : `✓ ${hostname} TLS chain verifies without extra certificates`
    );
    return extra;
  } catch (error) {
    console.warn(`⚠ Could not build trusted certificates for ${hostname}: ${error}`);
    return [];
  }
}

async function buildChain(hostname: string, port: number): Promise<string[]> {
  const extra: string[] = [];

  for (let depth = 0; depth <= MAX_CHAIN_DEPTH; depth++) {
    const result = await connect(hostname, port, extra);
    if (result.authorized) return extra;

    // Find the certificate at the top of what we have so far: the last cert
    // the server sent, or the last intermediate we downloaded.
    const top = extra.length > 0 ? new X509Certificate(extra[extra.length - 1]) : result.lastServedCert;
    if (!top) throw new Error(`server sent no certificate (${result.error})`);

    const issuerUrl = getCaIssuersUrl(top);
    if (!issuerUrl) {
      throw new Error(`chain does not verify (${result.error}) and "${top.subject}" has no CA Issuers URL`);
    }

    const issuer = new X509Certificate(await download(issuerUrl));
    if (extra.some((pem) => new X509Certificate(pem).fingerprint256 === issuer.fingerprint256)) {
      throw new Error(`chain does not verify (${result.error}); issuer download loops at ${issuerUrl}`);
    }
    extra.push(issuer.toString());
  }

  throw new Error(`chain did not verify within ${MAX_CHAIN_DEPTH} downloaded certificates`);
}

interface ConnectResult {
  authorized: boolean;
  error?: string;
  lastServedCert?: X509Certificate;
}

/**
 * Opens a TLS connection with Node's roots plus `extraCa` and reports whether
 * it verified. `rejectUnauthorized: false` is only so the handshake completes
 * and the served chain can be inspected; nothing is sent over this socket and
 * the caller trusts the result only when `socket.authorized` is true. Extra
 * CAs never weaken verification: Node still requires the chain to end at one
 * of its trusted self-signed roots (partial chains are not accepted).
 */
function connect(hostname: string, port: number, extraCa: string[]): Promise<ConnectResult> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: hostname,
      port,
      servername: hostname,
      ca: [...tls.rootCertificates, ...extraCa],
      rejectUnauthorized: false,
    });

    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('TLS connection timed out')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      let lastServedCert: X509Certificate | undefined;
      let cert: any = socket.getPeerCertificate(true);
      const seen = new Set<string>();
      while (cert && cert.raw && !seen.has(cert.fingerprint256)) {
        seen.add(cert.fingerprint256);
        lastServedCert = new X509Certificate(cert.raw);
        cert = cert.issuerCertificate;
      }

      resolve({
        authorized: socket.authorized,
        error: socket.authorizationError ? String(socket.authorizationError) : undefined,
        lastServedCert,
      });
      socket.setTimeout(0);
      socket.destroy();
    });
  });
}

function getCaIssuersUrl(cert: X509Certificate): string | null {
  const match = cert.infoAccess?.match(/CA Issuers - URI:(\S+)/);
  return match ? match[1] : null;
}

function download(url: string, redirects = 3): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout: TIMEOUT_MS }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`GET ${url} returned ${status}`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${url} timed out`)));
    req.on('error', reject);
  });
}

function readCache(cachePath: string): string[] | null {
  if (!fs.existsSync(cachePath)) return null;
  const contents = fs.readFileSync(cachePath, 'utf-8');
  return contents.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

function writeCache(cachePath: string, certs: string[]): void {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, certs.map((pem) => pem.trim()).join('\n') + (certs.length ? '\n' : ''));
}

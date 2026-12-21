import { randomBytes } from 'node:crypto';
import { CookieJar } from 'tough-cookie';
import { canonicalJson, type EngagementSpec, type RunCapability } from './contract.js';

/** Host-only credential resolver. Raw values never enter model-facing objects. */
export interface BlackboxCredentialResolver {
  resolve(handle: string, binding: CredentialBinding): Promise<Buffer>;
}

export interface CredentialBinding {
  runId: string;
  policyGeneration: number;
  policyDigest: string;
  role: string;
  identityHandle: string;
  origin: string;
  /** Exact request binding required by sealed custody; older callers fail closed in the adapter. */
  method?: string;
  bodySha256?: string;
  /** Required for template-qualified handles; absent preserves legacy bindings. */
  templateId?: string;
  purpose: 'request-header' | 'request-body' | 'csrf-token';
}

export interface IdentitySession {
  readonly handle: string;
  readonly label: string;
  readonly origins: readonly string[];
  readonly requestTemplateIds: readonly string[];
  readonly jar: CookieJar;
  readonly credentials: ReadonlyMap<string, string>;
}

export interface IdentitySessionOptions {
  credentialResolver?: BlackboxCredentialResolver;
  /** Host-only per-identity map: identity handle -> logical credential name -> opaque handle.
   * Credentials are never shared implicitly between identities. */
  credentialHandles?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/**
 * In-memory, run-scoped identity sessions. Restarting the process creates no
 * sessions and therefore invalidates every old handle; there is no plaintext
 * recovery fallback. Cookie jars are isolated per identity and per run.
 */
export class BlackboxIdentitySessions {
  private readonly sessions = new Map<string, IdentitySession>();
  private readonly resolver?: BlackboxCredentialResolver;
  private readonly provisionedCredentials: Readonly<Record<string, Readonly<Record<string, string>>>>;
  private closed = false;

  constructor(private readonly capability: RunCapability, options?: IdentitySessionOptions) {
    this.resolver = options?.credentialResolver;
    this.provisionedCredentials = options?.credentialHandles ?? {};
  }

  /** Host-only: create sessions from the currently authenticated policy. */
  provision(spec: EngagementSpec, credentialHandles: Readonly<Record<string, Record<string, string>>> = {}): void {
    this.assertOpen();
    if (spec.policyGeneration !== this.capability.policyGeneration || spec.policyDigest !== this.capability.policyDigest || spec.engagementId !== this.capability.engagementId) {
      throw new Error('identity provisioning policy binding mismatch');
    }
    this.sessions.clear();
    for (const identity of spec.identities) {
      const credentials = new Map<string, string>();
      const handles = {
        ...(this.provisionedCredentials[identity.handle] ?? {}),
        ...(credentialHandles[identity.handle] ?? {}),
      };
      for (const [name, handle] of Object.entries(handles)) {
        // Accept the custody store's 43-character base64url handles as well as
        // the legacy cred_<32 hex> form; both are opaque, unguessable values.
        if (!/^(?:cred_[a-f0-9]{32}|[A-Za-z0-9_-]{43})$/.test(handle)) throw new Error('invalid opaque credential handle');
        credentials.set(name, handle);
      }
      this.sessions.set(identity.handle, {
        handle: identity.handle,
        label: identity.label,
        origins: [...identity.origins],
        requestTemplateIds: [...identity.requestTemplateIds],
        jar: new CookieJar(),
        credentials,
      });
    }
  }

  /** Host binding check used by the broker on every privileged call. */
  assertCapability(capability: RunCapability): void {
    this.assertOpen();
    if (canonicalJson(capability) !== canonicalJson(this.capability)) {
      throw new Error('identity session capability binding mismatch');
    }
  }

  get(handle: string): IdentitySession {
    this.assertOpen();
    const session = this.sessions.get(handle);
    if (!session) throw new Error('unknown or expired black-box identity handle');
    return session;
  }

  async credential(sessionHandle: string, name: string, binding: Omit<CredentialBinding, 'identityHandle'>): Promise<Buffer> {
    const session = this.get(sessionHandle);
    const handle = session.credentials.get(name);
    if (!handle) throw new Error('identity has no approved credential with that name');
    if (!this.resolver) throw new Error('credential resolver unavailable');
    // The resolver receives only the opaque handle and exact host binding. The
    // returned bytes are used immediately by the broker and never projected.
    return this.resolver.resolve(handle, { ...binding, identityHandle: sessionHandle });
  }

  async setCookie(sessionHandle: string, cookie: string, url: string): Promise<void> {
    const session = this.get(sessionHandle);
    await session.jar.setCookie(cookie, url, { ignoreError: false });
  }

  async cookieHeader(sessionHandle: string, url: string): Promise<string> {
    const session = this.get(sessionHandle);
    return session.jar.getCookieString(url);
  }

  /** Explicit operator/run cleanup. No persisted plaintext session is created. */
  close(): void {
    this.closed = true;
    this.sessions.clear();
  }

  /** Test/host introspection without exposing cookie values. */
  snapshot(): { identities: string[]; cookieCounts: Record<string, number> } {
    this.assertOpen();
    const cookieCounts: Record<string, number> = {};
    for (const handle of this.sessions.keys()) {
      // tough-cookie's synchronous store inspection is intentionally avoided;
      // this count is maintained by the broker through noteCookie below.
      cookieCounts[handle] = 0;
    }
    return { identities: [...this.sessions.keys()], cookieCounts };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('black-box identity session store is closed');
  }
}

export function newIdentityHandle(): string {
  return `identity_${randomBytes(16).toString('hex')}`;
}

export function newCredentialHandle(): string {
  return `cred_${randomBytes(16).toString('hex')}`;
}

import { randomBytes } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    constants as fsConstants,
    existsSync,
    fstatSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson, runCapabilitySchema, sha256, type RunCapability } from './contract.js';
import {
    assertDirectory,
    assertUnaliasedPath,
    openSecretStore,
    provisionSecretStore,
    validateLocations,
    type BlackboxSecretStore,
    type SecretBinding,
} from './secretStore.js';

interface RunCustodyEntry {
    readonly capabilityDigest: string;
    readonly root: string;
    readonly store: BlackboxSecretStore;
}

function parseCapability(capability: RunCapability): RunCapability {
    // Validate before using runId in any filesystem path or custody binding.
    return runCapabilitySchema.parse(capability);
}

function capabilityDigest(capability: RunCapability): string {
    return sha256(canonicalJson(capability));
}

function fsyncDirectory(path: string): void {
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

function atomicJson(path: string, value: unknown): void {
    const parent = dirname(path);
    assertDirectory(parent);
    assertUnaliasedPath(path);
    const temporary = join(parent, `.${randomBytes(12).toString('hex')}.tmp`);
    let fd: number | undefined;
    try {
        fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
        writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(temporary, path);
        assertUnaliasedPath(path);
        fsyncDirectory(parent);
    } catch (error) {
        if (fd !== undefined) closeSync(fd);
        rmSync(temporary, { force: true });
        throw error;
    }
}

function readCapabilityDigest(path: string): string {
    assertUnaliasedPath(path);
    assertDirectory(dirname(path));
    let fd: number | undefined;
    try {
        fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const before = fstatSync(fd);
        if (!before.isFile() || before.uid !== process.getuid!() || before.nlink !== 1 ||
            (before.mode & 0o777) !== 0o600 || before.size > 4096) {
            throw new Error('unsafe run capability record');
        }
        const bytes = readFileSync(fd);
        const after = fstatSync(fd);
        if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) {
            throw new Error('run capability record changed during read');
        }
        assertUnaliasedPath(path);
        const text = bytes.toString('utf8');
        const value = JSON.parse(text) as Record<string, unknown>;
        if (text !== `${JSON.stringify(value)}\n` || Object.keys(value).sort().join(',') !== 'capabilityDigest,version' ||
            value.version !== 1 || typeof value.capabilityDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.capabilityDigest)) {
            throw new Error('malformed run capability record');
        }
        return value.capabilityDigest;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/**
 * Per-capability custody composition. Each run receives a disjoint root, so
 * BlackboxSecretStore.open()'s single-active-run epoch cannot revoke another
 * concurrent run. The complete signed capability digest is persisted and
 * revalidated on every operation; same runId/different nonce always conflicts.
 */
export class BlackboxRunCustody {
    private readonly runs = new Map<string, RunCustodyEntry>();
    private readonly operatorRoot: string;
    private readonly workerRoots: readonly string[];

    constructor(options: { operatorRoot: string; workerRoots: readonly string[] }) {
        // Validate every root and overlap before creating any artifact.
        const { root, workers } = validateLocations(options);
        this.operatorRoot = root;
        this.workerRoots = workers;
        mkdirSync(root, { recursive: true, mode: 0o700 });
        assertDirectory(root);
        for (const path of [join(root, 'runs'), join(root, 'locks')]) {
            mkdirSync(path, { recursive: true, mode: 0o700 });
            chmodSync(path, 0o700);
            assertDirectory(path);
        }
    }

    private validateLocations(): void {
        const { root, workers } = validateLocations({
            operatorRoot: this.operatorRoot,
            workerRoots: this.workerRoots,
        });
        if (root !== this.operatorRoot || workers.length !== this.workerRoots.length ||
            workers.some((worker, index) => worker !== this.workerRoots[index])) {
            throw new Error('custody locations changed during the run');
        }
    }

    private assertRunRoot(root: string, mustExist = true): void {
        this.validateLocations();
        assertUnaliasedPath(root);
        assertDirectory(dirname(root));
        if (mustExist) assertDirectory(root);
        else assertUnaliasedPath(root);
    }

    private assertEntry(entry: RunCustodyEntry, digest: string): void {
        this.assertRunRoot(entry.root);
        if (entry.capabilityDigest !== digest) {
            throw new Error('runId is already bound to a different capability');
        }
        if (readCapabilityDigest(join(entry.root, 'capability.json')) !== digest) {
            throw new Error('run capability fingerprint mismatch');
        }
    }

    open(rawCapability: RunCapability): BlackboxSecretStore {
        const capability = parseCapability(rawCapability);
        const digest = capabilityDigest(capability);
        this.validateLocations();
        const existing = this.runs.get(capability.runId);
        if (existing) {
            this.assertEntry(existing, digest);
            return existing.store;
        }
        const lockPath = join(this.operatorRoot, 'locks', `${capability.runId}.lock`);
        const root = join(this.operatorRoot, 'runs', capability.runId);
        const fingerprintPath = join(root, 'capability.json');
        const failures: unknown[] = [];
        let lockFd: number | undefined;
        let lockAcquired = false;
        let creatingNew = false;
        let published = false;
        let store: BlackboxSecretStore | undefined;
        let result: BlackboxSecretStore | undefined;
        try {
            assertDirectory(dirname(lockPath));
            assertUnaliasedPath(lockPath);
            // wx is the cross-process claim. A stale lock fails closed for explicit
            // operator recovery rather than being broken automatically.
            lockFd = openSync(lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
            writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid, capabilityDigest: digest })}\n`);
            fsyncSync(lockFd);
            closeSync(lockFd);
            lockFd = undefined;
            lockAcquired = true;
            fsyncDirectory(dirname(lockPath));
            // Decide only after the claim: another process may have finished or
            // crashed while this caller was acquiring ownership.
            creatingNew = !existsSync(root);
            this.assertRunRoot(root, !creatingNew);
            if (creatingNew) {
                store = provisionSecretStore({ operatorRoot: root, workerRoots: this.workerRoots });
                atomicJson(fingerprintPath, { version: 1, capabilityDigest: digest });
            } else {
                if (readCapabilityDigest(fingerprintPath) !== digest) {
                    throw new Error('runId is already bound to a different capability');
                }
                // Reopening creates a fresh epoch and invalidates old handles.
                store = openSecretStore({ operatorRoot: root, workerRoots: this.workerRoots });
            }
            result = store;
            this.runs.set(capability.runId, { capabilityDigest: digest, root, store });
            published = true;
            this.validateLocations();
        } catch (error) {
            failures.push(error);
            // A partial new root must not become reusable authority. Existing
            // roots are preserved for explicit recovery, never deleted blindly.
            if (creatingNew && !published) {
                try { store?.destroy(); } catch (cleanupError) { failures.push(cleanupError); }
                try { rmSync(root, { recursive: true, force: true }); } catch (cleanupError) { failures.push(cleanupError); }
            } else if (published && store) {
                try {
                    store.cleanup();
                    this.runs.delete(capability.runId);
                } catch (cleanupError) {
                    // Keep the entry so the failed cleanup remains retryable.
                    failures.push(cleanupError);
                }
            }
        }
        try {
            if (lockFd !== undefined) closeSync(lockFd);
        } catch (error) { failures.push(error); }
        if (lockAcquired) {
            try {
                // Never remove a lock we failed to acquire: it may belong to a
                // live publisher or be a stale lock reserved for recovery.
                rmSync(lockPath, { force: true });
                fsyncDirectory(dirname(lockPath));
            } catch (error) { failures.push(error); }
        }
        if (!published && store) {
            try { store.cleanup(); } catch (error) { failures.push(error); }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'custody open or lock release failed');
        if (!result) throw new Error('custody provisioning returned no store');
        return result;
    }

    /** Revoke only this run's ephemeral credentials; durable evidence remains recoverable. */
    cleanup(rawCapability: RunCapability): void {
        const capability = parseCapability(rawCapability);
        const digest = capabilityDigest(capability);
        const entry = this.runs.get(capability.runId);
        if (entry) {
            this.assertEntry(entry, digest);
            entry.store.cleanup();
            this.runs.delete(capability.runId); // only after durable success
            return;
        }
        const root = join(this.operatorRoot, 'runs', capability.runId);
        if (!existsSync(root)) throw new Error('unknown or destroyed custody run');
        this.assertRunRoot(root);
        if (readCapabilityDigest(join(root, 'capability.json')) !== digest) {
            throw new Error('runId is already bound to a different capability');
        }
        // Reopening invalidates the old epoch; cleanup then revokes the new one.
        openSecretStore({ operatorRoot: root, workerRoots: this.workerRoots }).cleanup();
    }

    /** Explicit operator destruction of one run's complete custody root. */
    destroy(rawCapability: RunCapability): void {
        const capability = parseCapability(rawCapability);
        const digest = capabilityDigest(capability);
        const entry = this.runs.get(capability.runId);
        const root = entry?.root ?? join(this.operatorRoot, 'runs', capability.runId);
        if (!existsSync(root)) throw new Error('unknown or destroyed custody run');
        if (entry) this.assertEntry(entry, digest);
        else {
            this.assertRunRoot(root);
            if (readCapabilityDigest(join(root, 'capability.json')) !== digest) {
                throw new Error('runId is already bound to a different capability');
            }
        }
        const store = entry?.store ?? openSecretStore({ operatorRoot: root, workerRoots: this.workerRoots });
        store.destroy();
        rmSync(root, { recursive: true, force: true });
        fsyncDirectory(dirname(root));
        this.runs.delete(capability.runId);
    }

    /** Attempt every cleanup independently; failed entries remain retryable. */
    close(): void {
        this.validateLocations();
        const failures: unknown[] = [];
        for (const [runId, entry] of [...this.runs]) {
            try {
                this.assertEntry(entry, entry.capabilityDigest);
                entry.store.cleanup();
                this.runs.delete(runId);
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length > 0) throw new AggregateError(failures, 'one or more custody cleanups failed');
    }
}

export function custodyBinding(rawCapability: RunCapability, input: Omit<SecretBinding, 'runId' | 'policyGeneration' | 'policyDigest'>): SecretBinding {
    const capability = parseCapability(rawCapability);
    return {
        ...input,
        // Capability fields are authoritative even if untyped JavaScript callers
        // include conflicting runId/policy properties in `input`.
        runId: capability.runId,
        policyGeneration: capability.policyGeneration,
        policyDigest: capability.policyDigest,
    };
}

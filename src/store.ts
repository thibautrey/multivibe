import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Account,
  ApplicationPolicy,
  AppliedPayment,
  CreditEntry,
  ModelAlias,
  OAuthFlowState,
  OAuthStateFile,
  StoredProxyApiKey,
  StoreSettings,
  StoreFile,
  User,
} from "./types.js";
import { ACCOUNT_FLUSH_INTERVAL_MS } from "./config.js";
import { inferAccountLocation, migrateModelAlias } from "./smart-routing.js";
import { grantedCostOf, normalizeEmail, quotaState, rollUsagePeriod, rollUserWindows } from "./users.js";
import { lowBalanceDecision } from "./low-balance.js";
import { autoRechargeDecision } from "./auto-recharge.js";
import { monthlyCreditDue, monthlyCreditPeriod } from "./monthly-credit.js";

const DEFAULT_FILE: StoreFile = {
  accounts: [],
  modelAliases: [],
  proxyApiKeys: [],
  applicationPolicies: [],
  users: [],
  settings: {},
};
const DEFAULT_OAUTH_FILE: OAuthStateFile = { states: [] };

type AccountCatalogSnapshot = Omit<Account, "usage" | "state">;

const MAX_CREDIT_LEDGER = 500;
const MAX_PAYMENT_AWARDS = 500;
/** A replay gap spans one analytics batch; a bounded ring is plenty. */
const MAX_ACCOUNTED_TRACES = 2000;
const roundUsd = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * Replay guard for one member's usage.
 *
 * `queue` is a FIFO of trace ids in the order they were accounted: `head`
 * marks the oldest live entry and everything before it has been dropped by
 * the cap. `ids` answers "was this trace already accounted" in O(1), so
 * recording a trace no longer scans (or copies) a 2 000-entry array.
 * `dirty` says the persisted `accountedTraceIds` mirror is stale; it is
 * rewritten on the next read or flush, not per trace.
 */
type AccountedTraceIndex = {
  ids: Set<string>;
  queue: string[];
  head: number;
  dirty: boolean;
};

/**
 * A low-balance email the store decided to send after a balance movement.
 *
 * The store owns the crossing state (`lowBalanceEmails.lastNotifiedAt`) and the
 * notifier owns delivery, so the account file stays free of transport details
 * and a test can observe the alert without an SMTP server.
 */
export type LowBalanceAlertNotice = {
  userId: string;
  /** Credit the member sees: period allowance plus prepaid balance. */
  remainingUsd: number;
  thresholdUsd: number;
  /** Marker written for this attempt, used to release it on a failed send. */
  notifiedAt: number;
};

/** A charge the store decided to attempt on the member's saved card. */
export type AutoRechargeNotice = {
  userId: string;
  remainingUsd: number;
  thresholdUsd: number;
  packId: string;
  /** Marker written for this attempt, used to match the async outcome. */
  attemptedAt: number;
};

export type AutoRechargeOutcome = {
  status: "pending" | "succeeded" | "failed";
  paymentId?: string;
  reason?: string;
};

/** A scheduled free monthly credit the store just added to a wallet. */
export type MonthlyCreditGrant = {
  userId: string;
  amountUsd: number;
  balanceUsd: number;
  /** UTC month key (`YYYY-MM`) of the grant. */
  period: string;
  grantedAt: number;
};

function appendCreditEntry(
  user: User,
  entry: {
    kind: CreditEntry["kind"];
    amountUsd: number;
    actor?: string;
    note?: string;
    paymentId?: string;
  },
): void {
  const record: CreditEntry = {
    id: randomUUID(),
    at: Date.now(),
    balanceAfterUsd: roundUsd(user.walletUsd ?? 0),
    ...entry,
  };
  user.creditLedger = [record, ...(user.creditLedger ?? [])].slice(0, MAX_CREDIT_LEDGER);
}

/** Keep the idempotency map bounded; oldest payment ids are forgotten first. */
function prunePaymentAwards(user: User): void {
  const awards = user.paymentAwards;
  if (!awards) return;
  const keys = Object.keys(awards);
  if (keys.length <= MAX_PAYMENT_AWARDS) return;
  for (const key of keys.slice(0, keys.length - MAX_PAYMENT_AWARDS)) delete awards[key];
}

function accountCatalogSnapshot(account: Account): AccountCatalogSnapshot {
  const { usage: _usage, state: _state, ...catalogConfiguration } = account;
  return structuredClone(catalogConfiguration);
}

async function ensureFile(filePath: string, seed: object) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.access(filePath);
  } catch {
    await writeJsonAtomic(filePath, seed);
  }
  await fs.chmod(filePath, 0o600);
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.tmp-${randomUUID()}`;
  // Compact on purpose: this document is rewritten under traffic and the
  // indentation was most of its size. No reader depends on the whitespace.
  await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fs.rename(tmp, filePath);
  await fs.chmod(filePath, 0o600);
}

/**
 * Advisory cross-process lock on the account store.
 *
 * `accounts.json` has two writers in the shipped container: this Node process
 * and the Rust edge (`start-multivibe.sh` starts both). Each rewrites the whole
 * document from its own memory, so an unlocked read-modify-write in either
 * one silently deletes the other's additions. A single O_EXCL lock file, taken
 * for the read *and* the write, is what makes "last writer wins" impossible.
 *
 * The file is not `fs.open`-locked because Node has no portable advisory lock;
 * `wx` creation is atomic on every filesystem this ships on. A lock older than
 * `STORE_LOCK_STALE_MS` is broken so a crashed writer cannot wedge the store.
 */
const STORE_LOCK_TIMEOUT_MS = 10_000;
const STORE_LOCK_STALE_MS = 30_000;

export function storeLockPath(filePath: string): string {
  return `${filePath}.lock`;
}

export async function withStoreLock<T>(
  filePath: string,
  work: () => Promise<T>,
): Promise<T> {
  const lockPath = storeLockPath(filePath);
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  while (handle === null) {
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      const age = await fs
        .stat(lockPath)
        .then((stat) => Date.now() - stat.mtimeMs)
        .catch(() => Number.POSITIVE_INFINITY);
      if (age > STORE_LOCK_STALE_MS) {
        await fs.unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`account store lock is held: ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  const held = handle;
  try {
    return await work();
  } finally {
    await held.close().catch(() => undefined);
    await fs.unlink(lockPath).catch(() => undefined);
  }
}

export async function cleanupOrphanedTmpFiles(dataDir: string): Promise<void> {
  await fs.mkdir(dataDir, { recursive: true });
  const entries = await fs.readdir(dataDir);
  await Promise.all(
    entries
      .filter((f) => f.endsWith(".tmp-"))
      .map((f) => fs.unlink(path.join(dataDir, f)))
  );
}

export class AccountStore {
  private inMemoryAccounts: Account[] = [];
  private inMemoryModelAliases: ModelAlias[] = [];
  private inMemoryProxyApiKeys: StoredProxyApiKey[] = [];
  private inMemoryApplicationPolicies: ApplicationPolicy[] = [];
  private inMemoryUsers: User[] = [];
  // Tombstones for entries this process removed on purpose. Without them the
  // read-before-write merge would re-adopt a key the operator just revoked,
  // because the Rust edge may still hold the pre-deletion document.
  private removedProxyApiKeys = new Set<string>();
  private removedApplicationPolicies = new Set<string>();
  private inMemorySettings: StoreSettings = {};
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushPromise: Promise<void> | null = null;
  // Blue-green handover. Once another instance has taken over the public
  // socket, this process must never rewrite the document again: a late flush
  // would restore the members, credits and usage it still holds in memory and
  // erase what the new instance wrote since the switch.
  private handoverFrozen = false;
  // `mtime:size` of the document this process last read for the merge. The
  // merge only needs to run when the other writer changed the file.
  private mergedFileStamp: string | undefined;
  // Identity indexes kept in sync with `inMemoryUsers`, so a request that only
  // needs one member never scans the list.
  private userById = new Map<string, User>();
  private userByEmail = new Map<string, User>();
  // Deep-cloned member snapshots for the current store revision. Several calls
  // inside one HTTP request share them instead of re-running the period roll
  // and `structuredClone` for every member; any mutation bumps `revision` and
  // invalidates the snapshot.
  private usersSnapshot: { revision: number; users: User[] } | null = null;
  private accountedTraces = new Map<string, AccountedTraceIndex>();
  private lowBalanceNotifier: ((notice: LowBalanceAlertNotice) => void) | undefined;
  private autoRechargeNotifier:
    | ((notice: AutoRechargeNotice) => Promise<AutoRechargeOutcome> | AutoRechargeOutcome)
    | undefined;
  private monthlyCreditNotifier: ((grant: MonthlyCreditGrant) => void) | undefined;
  // Persistence writes use their own generation so a mutation that arrives
  // during a flush cannot be lost.
  private revision = 0;
  // Model discovery only depends on account configuration and aliases. Runtime
  // telemetry (usage, selection timestamps, blocks, and errors) must not make
  // an otherwise fresh catalog stale.
  private catalogRevision = 0;
  private accountCatalogSnapshots = new Map<string, AccountCatalogSnapshot>();
  private modelAliasCatalogSnapshots = new Map<string, ModelAlias>();
  private lastFlushError: { at: number; message: string } | undefined;

  constructor(
    private filePath: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async init() {
    await ensureFile(this.filePath, DEFAULT_FILE);
    await this.reloadFromDisk();
  }

  private async reloadFromDisk() {
    const raw = await fs.readFile(this.filePath, "utf8");
    const data = JSON.parse(raw) as StoreFile & { modelAliases?: unknown[] };
    let migrated = false;
    this.inMemoryAccounts = Array.isArray(data.accounts)
      ? data.accounts.map((account) => {
          if (account.localRuntime && account.enabled) {
            migrated = true;
            account = { ...account, enabled: false };
          }
          if (account.location) return account;
          migrated = true;
          return { ...account, location: inferAccountLocation(account) };
        })
      : [];
    this.inMemoryModelAliases = Array.isArray(data.modelAliases)
      ? data.modelAliases.map((alias) => {
          const next = migrateModelAlias(alias);
          if ((alias as any)?.schemaVersion !== 2) migrated = true;
          return next;
        })
      : [];
    this.inMemoryProxyApiKeys = Array.isArray(data.proxyApiKeys)
      ? data.proxyApiKeys
      : [];
    this.inMemoryApplicationPolicies = Array.isArray(data.applicationPolicies)
      ? data.applicationPolicies.map((policy) => ({
          application: policy.application,
          fairnessWeight: Math.max(0.1, Number(policy.fairnessWeight) || 1),
          webhooks: Array.isArray(policy.webhooks)
            ? policy.webhooks.map((webhook) => ({ ...webhook }))
            : [],
        }))
      : [];
    this.inMemoryUsers = Array.isArray(data.users)
      ? data.users
          .filter((user) => user && typeof user.id === "string")
          .map((user) => ({
            ...user,
            email: normalizeEmail(user.email),
            role: user.role === "admin" ? "admin" : "member",
            status: user.status === "suspended" ? "suspended" : "active",
            quota: user.quota ?? { period: "month" },
            usage: user.usage ?? { requests: 0, tokens: 0, costUsd: 0 },
            walletUsd:
              typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd)
                ? roundUsd(user.walletUsd)
                : undefined,
            ...(Array.isArray(user.creditLedger)
              ? {
                  creditLedger: user.creditLedger
                    .filter((entry) => entry && typeof entry.id === "string")
                    .slice(0, MAX_CREDIT_LEDGER),
                }
              : {}),
            ...(user.paymentAwards && typeof user.paymentAwards === "object"
              ? {
                  paymentAwards: Object.fromEntries(
                    Object.entries(user.paymentAwards)
                      .filter(
                        ([key, award]) =>
                          key &&
                          award &&
                          typeof award === "object" &&
                          Number.isFinite(Number((award as AppliedPayment).creditUsd)),
                      )
                      .map(([key, award]) => [
                        key,
                        {
                          creditUsd: roundUsd(Math.max(0, Number(award.creditUsd))),
                          refundedUsd: roundUsd(Math.max(0, Number(award.refundedUsd) || 0)),
                        },
                      ])
                      .slice(-MAX_PAYMENT_AWARDS),
                  ),
                }
              : {}),
          }))
      : [];
    this.inMemorySettings =
      data.settings && typeof data.settings === "object"
        ? { ...data.settings }
        : {};
    const enabledAt = Date.parse(this.inMemorySettings.anonymousUsageSharingEnabledAt ?? "");
    if (typeof this.inMemorySettings.anonymousUsageSharingEnabled !== "boolean") {
      this.inMemorySettings.anonymousUsageSharingEnabled = true;
      this.inMemorySettings.anonymousUsageSharingEnabledAt = this.clock().toISOString();
      migrated = true;
    } else if (
      this.inMemorySettings.anonymousUsageSharingEnabled &&
      (!Number.isFinite(enabledAt) || enabledAt > this.clock().getTime())
    ) {
      this.inMemorySettings.anonymousUsageSharingEnabledAt = this.clock().toISOString();
      migrated = true;
    }
    this.accountCatalogSnapshots = new Map(
      this.inMemoryAccounts.map((account) => [
        account.id,
        accountCatalogSnapshot(account),
      ]),
    );
    this.modelAliasCatalogSnapshots = new Map(
      this.inMemoryModelAliases.map((alias) => [
        alias.id,
        structuredClone(alias),
      ]),
    );
    this.rebuildUserIndexes();
    this.accountedTraces.clear();
    this.usersSnapshot = null;
    // The document read here is not merged yet, so the first flush must look
    // at the file once rather than trust a stale stamp.
    this.mergedFileStamp = undefined;
    this.dirty = migrated;
    if (migrated) {
      this.revision += 1;
      await this.flushIfDirty();
    }
  }

  private scheduleFlush() {
    if (this.dirty && !this.flushTimer && !this.handoverFrozen) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        // One write per tick. Traffic keeps the document dirty (every trace
        // records usage), so looping here rewrote the file back-to-back.
        this.flushOnce().catch((error) => {
          console.error("account store flush failed", error);
        });
      }, ACCOUNT_FLUSH_INTERVAL_MS);
      this.flushTimer.unref?.();
    }
  }

  private async fileStamp(): Promise<string | undefined> {
    try {
      const stat = await fs.stat(this.filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Re-read the file and adopt `proxyApiKeys` / `applicationPolicies` entries
   * this process has never seen.
   *
   * Node owns accounts, aliases and settings; the Rust edge owns the enrollment
   * and token writes. Both rewrite the whole document from their own memory, so
   * without this merge whichever writes second silently erases the other's
   * additions. Collections are keyed rather than positional: an entry present
   * on disk with the same identity is kept as-is, so a concurrent edit is not
   * reverted by a stale in-memory copy.
   *
   * Deletions stay authoritative on the Node side. An entry this process
   * deliberately removed is remembered in `removedProxyApiKeys` /
   * `removedApplicationPolicies`, so a merge cannot resurrect it from a stale
   * file.
   */
  private async mergeUnmanagedCollections(): Promise<{
    proxyApiKeys: StoredProxyApiKey[];
    applicationPolicies: ApplicationPolicy[];
  }> {
    const stamp = await this.fileStamp();
    // The other writer has not touched the document since this process last
    // read it, so the merge would adopt exactly what memory already holds.
    // Skip re-reading and re-parsing a multi-MiB file on every flush.
    if (stamp !== undefined && stamp === this.mergedFileStamp) {
      return {
        proxyApiKeys: this.inMemoryProxyApiKeys,
        applicationPolicies: this.inMemoryApplicationPolicies,
      };
    }
    let onDisk: StoreFile;
    try {
      onDisk = JSON.parse(await fs.readFile(this.filePath, "utf8")) as StoreFile;
    } catch {
      return {
        proxyApiKeys: this.inMemoryProxyApiKeys,
        applicationPolicies: this.inMemoryApplicationPolicies,
      };
    }
    // The stamp is taken before the read: if the file changed while it was
    // being parsed, this process recorded an older state and must re-read next
    // time instead of skipping an adoption it never saw.
    this.mergedFileStamp = stamp;

    const diskKeys = Array.isArray(onDisk.proxyApiKeys) ? onDisk.proxyApiKeys : [];
    const byKeyId = new Map(
      this.inMemoryProxyApiKeys.map((entry) => [entry.id, entry] as const),
    );
    const byApplication = new Set(
      this.inMemoryProxyApiKeys.map((entry) => entry.application),
    );
    const mergedKeys = [...this.inMemoryProxyApiKeys];
    for (const entry of diskKeys) {
      if (this.removedProxyApiKeys.has(entry.id)) continue;
      if (byKeyId.has(entry.id) || byApplication.has(entry.application)) continue;
      mergedKeys.push(entry);
      byKeyId.set(entry.id, entry);
      byApplication.add(entry.application);
    }

    const diskPolicies = Array.isArray(onDisk.applicationPolicies)
      ? onDisk.applicationPolicies
      : [];
    const byPolicyApp = new Map(
      this.inMemoryApplicationPolicies.map(
        (policy) => [policy.application, policy] as const,
      ),
    );
    const mergedPolicies = [...this.inMemoryApplicationPolicies];
    for (const policy of diskPolicies) {
      if (this.removedApplicationPolicies.has(policy.application)) continue;
      if (byPolicyApp.has(policy.application)) continue;
      mergedPolicies.push(policy);
      byPolicyApp.set(policy.application, policy);
    }

    // Adopt what was merged so later flushes and readers see the same view.
    this.inMemoryProxyApiKeys = mergedKeys;
    this.inMemoryApplicationPolicies = mergedPolicies;
    return { proxyApiKeys: mergedKeys, applicationPolicies: mergedPolicies };
  }

  async flushIfDirty() {
    // A write may already be in flight with a snapshot older than this caller's
    // mutation. Wait for it, then perform one write that includes everything
    // dirty at that instant: the caller's change is durable when this resolves.
    const pending = this.flushPromise;
    if (pending) await pending;
    if (!this.dirty) return;
    await this.flushOnce();
  }

  /**
   * Stop writing the account document so another instance can own it.
   *
   * A blue-green deploy starts the new colour, then switches the public socket
   * to it while the old colour keeps answering the requests it already
   * accepted. Two processes rewriting the whole document would each erase the
   * other's work, so the outgoing colour flushes what it has and then freezes:
   * it still serves its drain, but never touches the file again.
   *
   * `unsavedMutations` says whether something arrived that could not be
   * written before the freeze — the deploy keeps the drained document, so an
   * operator can reconcile it, but nothing is silently overwritten.
   */
  async freezeForHandover(): Promise<{
    frozen: boolean;
    unsavedMutations: boolean;
  }> {
    if (this.handoverFrozen) {
      return { frozen: true, unsavedMutations: this.dirty };
    }
    try {
      await this.flushIfDirty();
    } catch (error: any) {
      this.lastFlushError = {
        at: Date.now(),
        message: error?.message ?? String(error),
      };
    }
    this.handoverFrozen = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    return { frozen: true, unsavedMutations: this.dirty };
  }

  /**
   * Write the document at most once. Mutations that land while the write runs
   * stay dirty and are picked up by the next flush interval instead of
   * triggering a continuous loop over a multi-MiB file.
   */
  private flushOnce(): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    if (!this.dirty) return Promise.resolve();
    if (this.handoverFrozen) return Promise.resolve();

    const running: Promise<void> = this.writeDocument()
      .catch((error: any) => {
        this.lastFlushError = {
          at: Date.now(),
          message: error?.message ?? String(error),
        };
        throw error;
      })
      .finally(() => {
        this.flushPromise = null;
        if (this.flushTimer) {
          clearTimeout(this.flushTimer);
          this.flushTimer = null;
        }
        if (this.dirty) this.scheduleFlush();
      });
    this.flushPromise = running;
    return running;
  }

  /** Copy the accounted trace mirrors and serialize one document snapshot. */
  private documentSnapshot(merged: {
    proxyApiKeys: StoredProxyApiKey[];
    applicationPolicies: ApplicationPolicy[];
  }): StoreFile {
    for (const user of this.inMemoryUsers) this.materializeAccountedTraces(user);
    return {
      accounts: this.inMemoryAccounts,
      modelAliases: this.inMemoryModelAliases,
      proxyApiKeys: merged.proxyApiKeys,
      applicationPolicies: merged.applicationPolicies,
      users: this.inMemoryUsers,
      settings: this.inMemorySettings,
    };
  }

  private async writeDocument(): Promise<void> {
    await withStoreLock(this.filePath, async () => {
      // The account store file has a second writer: the Rust edge rewrites
      // it wholesale for enrollment and token persistence. Reading before
      // every write keeps entries that this process did not author, so a
      // flush cannot silently delete an enrolled application's API key.
      const merged = await this.mergeUnmanagedCollections();
      const document = this.documentSnapshot(merged);
      // Serialization happens synchronously inside the write call below, so a
      // revision captured here is exactly what the file will contain.
      const revision = this.revision;
      await writeJsonAtomic(this.filePath, document);
      if (this.revision === revision) this.dirty = false;
      // Inside the lock nothing else rewrote the document, so the merged view
      // and the file now agree and the next flush can skip re-reading it.
      this.mergedFileStamp = await this.fileStamp();
    });
    this.lastFlushError = undefined;
  }

  getPersistenceStatus() {
    return {
      dirty: this.dirty,
      flushPending: Boolean(this.flushPromise || this.flushTimer),
      lastError: this.lastFlushError,
      handoverFrozen: this.handoverFrozen,
    };
  }

  getRevision(): number {
    return this.revision;
  }

  getCatalogRevision(): number {
    return this.catalogRevision;
  }

  getCachedAccounts(): Account[] {
    return [...this.inMemoryAccounts];
  }

  getCachedModelAliases(): ModelAlias[] {
    return this.inMemoryModelAliases.map((alias) => structuredClone(alias));
  }

  getCachedSettings(): StoreSettings {
    return { ...this.inMemorySettings };
  }

  /** Whether the administrator enabled the subscription credit rollover. */
  private carryOverEnabled(): boolean {
    return this.inMemorySettings.payments?.carryOverUnusedCredits === true;
  }

  async getSettings(): Promise<StoreSettings> {
    return this.getCachedSettings();
  }

  async patchSettings(patch: Partial<StoreSettings>): Promise<StoreSettings> {
    const wasSharingEnabled = this.inMemorySettings.anonymousUsageSharingEnabled !== false;
    this.inMemorySettings = {
      ...this.inMemorySettings,
      ...patch,
    };
    if ("anonymousUsageSharingEnabled" in patch) {
      if (patch.anonymousUsageSharingEnabled === true) {
        this.inMemorySettings.anonymousUsageSharingEnabled = true;
        if (!wasSharingEnabled) {
          this.inMemorySettings.anonymousUsageSharingEnabledAt = this.clock().toISOString();
        }
      } else if (patch.anonymousUsageSharingEnabled === false) {
        this.inMemorySettings.anonymousUsageSharingEnabled = false;
      }
    }
    if ("communityBenchmarksSharingEnabled" in patch) {
      if (patch.communityBenchmarksSharingEnabled === true) {
        this.inMemorySettings.communityBenchmarksSharingEnabled = true;
        if (!this.inMemorySettings.communityBenchmarksSharingEnabledAt) {
          this.inMemorySettings.communityBenchmarksSharingEnabledAt = this.clock().toISOString();
        }
      } else {
        delete this.inMemorySettings.communityBenchmarksSharingEnabled;
        delete this.inMemorySettings.communityBenchmarksSharingEnabledAt;
      }
    }
    if (!this.inMemorySettings.defaultPassthroughAccountId) {
      delete this.inMemorySettings.defaultPassthroughAccountId;
    }
    if (!this.inMemorySettings.imageRequestModelOverride) {
      delete this.inMemorySettings.imageRequestModelOverride;
    }
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    await this.flushIfDirty();
    return this.getCachedSettings();
  }

  markAccountModified(accountId: string, account: Account) {
    // Keep legacy metadata for recovery, but never reactivate the retired engine.
    if (account.localRuntime) account.enabled = false;
    const normalized = account.location
      ? account
      : { ...account, location: inferAccountLocation(account) };
    const idx = this.inMemoryAccounts.findIndex((a) => a.id === accountId);
    const previousCatalogSnapshot = this.accountCatalogSnapshots.get(accountId);
    const nextCatalogSnapshot = accountCatalogSnapshot(normalized);
    const catalogChanged =
      idx === -1 ||
      accountId !== normalized.id ||
      !previousCatalogSnapshot ||
      !isDeepStrictEqual(previousCatalogSnapshot, nextCatalogSnapshot);
    if (idx === -1) {
      this.inMemoryAccounts.push(normalized);
    } else {
      this.inMemoryAccounts[idx] = normalized;
    }
    if (accountId !== normalized.id) {
      this.accountCatalogSnapshots.delete(accountId);
    }
    this.accountCatalogSnapshots.set(normalized.id, nextCatalogSnapshot);
    this.dirty = true;
    this.revision += 1;
    if (catalogChanged) this.catalogRevision += 1;
    this.scheduleFlush();
  }

  /** Install a validated Team manifest and its cursor as one persistence generation.
   * No await occurs between the CAS check and replacement. A failed flush leaves
   * the complete generation dirty for retry, never acknowledges a partial manifest.
   */
  async commitTeamManifest(accounts: readonly Account[], removedProviderIds: readonly string[],
    expectedCursor: number, team: NonNullable<StoreSettings["multivibeTeam"]>): Promise<void> {
    if ((this.inMemorySettings.multivibeTeam?.syncCursor ?? 0) !== expectedCursor)
      throw new Error("Team Sync cursor changed");
    if (!Number.isSafeInteger(team.syncCursor) || team.syncCursor < expectedCursor)
      throw new Error("Team Sync manifest is stale");
    const ids = new Set<string>(), providers = new Set<string>();
    const removed = new Set(removedProviderIds);
    const prepared = accounts.map(account => {
      const providerId = account.multivibeTeam?.providerId;
      if (!providerId || ids.has(account.id) || providers.has(providerId) || removed.has(providerId))
        throw new Error("Team account batch is invalid");
      const collision = this.inMemoryAccounts.find(existing => existing.id === account.id);
      if (collision && collision.multivibeTeam?.providerId !== providerId)
        throw new Error("Team account id collision");
      ids.add(account.id); providers.add(providerId);
      return structuredClone(account);
    });
    const next = this.inMemoryAccounts.filter(account => !account.multivibeTeam ||
      (!removed.has(account.multivibeTeam.providerId) && !providers.has(account.multivibeTeam.providerId)));
    next.push(...prepared);
    const snapshots = new Map(next.map(account => [account.id, accountCatalogSnapshot(account)]));
    const settings = {...this.inMemorySettings, multivibeTeam: structuredClone(team)};
    this.inMemoryAccounts = next;
    this.inMemorySettings = settings;
    this.accountCatalogSnapshots = snapshots;
    this.catalogRevision += 1;
    this.revision += 1;
    this.dirty = true;
    await this.flushIfDirty();
  }

  /** Detach in one durable generation. Distributed credentials intentionally
   * become local accounts; proxy-only accounts cannot work without Team access.
   * Like manifest commits, a failed write leaves the whole generation dirty.
   */
  async commitTeamDetach(): Promise<void> {
    const next: Account[] = [];
    for (const account of this.inMemoryAccounts) {
      if (!account.multivibeTeam) { next.push(account); continue; }
      if (account.multivibeTeam.deliveryMode === "cloud_proxy") continue;
      const {multivibeTeam: _, ...local} = account;
      next.push(local);
    }
    const snapshots = new Map(next.map(account => [account.id, accountCatalogSnapshot(account)]));
    this.inMemoryAccounts = next;
    this.inMemorySettings = {...this.inMemorySettings, multivibeTeam: undefined};
    this.accountCatalogSnapshots = snapshots;
    this.catalogRevision += 1;
    this.revision += 1;
    this.dirty = true;
    await this.flushIfDirty();
  }

  async addOrUpdate(account: Account) {
    this.markAccountModified(account.id, account);
    await this.flushIfDirty();
    return account;
  }

  async upsertAccount(account: Account): Promise<Account> {
    this.markAccountModified(account.id, account);
    return account;
  }

  async patchAccount(id: string, patch: Partial<Account>): Promise<Account | null> {
    const idx = this.inMemoryAccounts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const existing = this.inMemoryAccounts[idx];
    const updated = {
      ...existing,
      ...patch,
      state: { ...existing.state, ...patch.state },
      usage: patch.usage ?? existing.usage,
    };
    this.markAccountModified(id, updated);
    return updated;
  }

  patchAccountTokenIfCurrent(
    id: string,
    expectedAccessToken: string,
    patch: Pick<Account, "accessToken"> &
      Partial<
        Pick<
          Account,
          | "refreshToken"
          | "expiresAt"
          | "chatgptAccountId"
          | "email"
          | "state"
        >
      >,
  ):
    | { status: "not_found" | "conflict" }
    | { status: "updated"; account: Account } {
    const existing = this.inMemoryAccounts.find((account) => account.id === id);
    if (!existing) return { status: "not_found" };
    if (existing.accessToken !== expectedAccessToken) {
      return { status: "conflict" };
    }
    const updated: Account = {
      ...existing,
      ...patch,
      state: { ...existing.state, ...patch.state },
    };
    this.markAccountModified(id, updated);
    return { status: "updated", account: updated };
  }

  async deleteAccount(id: string): Promise<boolean> {
    const before = this.inMemoryAccounts.length;
    this.inMemoryAccounts = this.inMemoryAccounts.filter((a) => a.id !== id);
    if (this.inMemoryAccounts.length === before) return false;
    this.accountCatalogSnapshots.delete(id);
    this.dirty = true;
    this.revision += 1;
    this.catalogRevision += 1;
    await this.flushIfDirty();
    return true;
  }

  async listAccounts(): Promise<Account[]> {
    return this.getCachedAccounts();
  }

  private markModelAliasModified(aliasId: string, alias: ModelAlias) {
    const idx = this.inMemoryModelAliases.findIndex((a) => a.id === aliasId);
    const previousCatalogSnapshot =
      this.modelAliasCatalogSnapshots.get(aliasId);
    const nextCatalogSnapshot = structuredClone(alias);
    const catalogChanged =
      idx === -1 ||
      aliasId !== alias.id ||
      !previousCatalogSnapshot ||
      !isDeepStrictEqual(previousCatalogSnapshot, nextCatalogSnapshot);
    if (idx === -1) {
      this.inMemoryModelAliases.push(alias);
    } else {
      this.inMemoryModelAliases[idx] = alias;
    }
    if (aliasId !== alias.id) {
      this.modelAliasCatalogSnapshots.delete(aliasId);
    }
    this.modelAliasCatalogSnapshots.set(alias.id, nextCatalogSnapshot);
    this.dirty = true;
    this.revision += 1;
    if (catalogChanged) this.catalogRevision += 1;
    this.scheduleFlush();
  }

  async listModelAliases(): Promise<ModelAlias[]> {
    return this.getCachedModelAliases();
  }

  async upsertModelAlias(alias: ModelAlias): Promise<ModelAlias> {
    this.markModelAliasModified(alias.id, alias);
    return alias;
  }

  async patchModelAlias(
    id: string,
    patch: Partial<ModelAlias>,
  ): Promise<ModelAlias | null> {
    const idx = this.inMemoryModelAliases.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const existing = this.inMemoryModelAliases[idx];
    const updated: ModelAlias = {
      ...existing,
      ...patch,
      id: existing.id,
      schemaVersion: 2,
      rules: Array.isArray(patch.rules)
        ? structuredClone(patch.rules)
        : structuredClone(existing.rules),
    };
    this.markModelAliasModified(id, updated);
    return updated;
  }

  async deleteModelAlias(id: string): Promise<boolean> {
    const before = this.inMemoryModelAliases.length;
    this.inMemoryModelAliases = this.inMemoryModelAliases.filter(
      (a) => a.id !== id,
    );
    if (this.inMemoryModelAliases.length === before) return false;
    this.modelAliasCatalogSnapshots.delete(id);
    this.dirty = true;
    this.revision += 1;
    this.catalogRevision += 1;
    await this.flushIfDirty();
    return true;
  }

  private rollUserPeriods(): void {
    const now = this.clock();
    let changed = false;
    const grants: MonthlyCreditGrant[] = [];
    const monthlyTouched = new Set<string>();
    for (const user of this.inMemoryUsers) {
      if (rollUsagePeriod(user, now, { carryOver: this.carryOverEnabled() })) changed = true;
      if (rollUserWindows(user, now)) changed = true;
      const monthly = this.rollUserMonthlyCredit(user, now);
      if (monthly.changed) {
        changed = true;
        monthlyTouched.add(user.id);
      }
      if (monthly.grant) grants.push(monthly.grant);
    }
    if (!changed) return;
    for (const userId of monthlyTouched) {
      const user = this.userById.get(userId);
      if (user) this.applyBalanceDecisions(user);
    }
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    for (const grant of grants) this.emitMonthlyCredit(grant);
  }

  private rebuildUserIndexes(): void {
    this.userById = new Map();
    this.userByEmail = new Map();
    for (const user of this.inMemoryUsers) {
      this.userById.set(user.id, user);
      this.userByEmail.set(user.email, user);
    }
  }

  private accountedIndexFor(user: User): AccountedTraceIndex {
    let index = this.accountedTraces.get(user.id);
    if (!index) {
      const persisted = Array.isArray(user.accountedTraceIds)
        ? user.accountedTraceIds.slice(-MAX_ACCOUNTED_TRACES)
        : [];
      index = { ids: new Set(persisted), queue: persisted, head: 0, dirty: false };
      this.accountedTraces.set(user.id, index);
    }
    return index;
  }

  /**
   * Remember an accounted trace id. Returns false when it was already
   * accounted, which keeps a replay from debiting twice.
   */
  private recordAccountedTrace(user: User, traceId: string): boolean {
    const index = this.accountedIndexFor(user);
    if (index.ids.has(traceId)) return false;
    index.queue.push(traceId);
    index.ids.add(traceId);
    index.dirty = true;
    // Drop the oldest ids beyond the cap. `head` advances instead of shifting
    // the array, and the dead prefix is compacted in batches.
    while (index.queue.length - index.head > MAX_ACCOUNTED_TRACES) {
      const evicted = index.queue[index.head];
      if (evicted !== undefined) index.ids.delete(evicted);
      index.head += 1;
    }
    if (index.head >= 512) {
      index.queue.splice(0, index.head);
      index.head = 0;
    }
    return true;
  }

  /** Mirror the bounded replay ring into the persisted `accountedTraceIds`. */
  private materializeAccountedTraces(user: User): void {
    const index = this.accountedTraces.get(user.id);
    if (!index || !index.dirty) return;
    user.accountedTraceIds = index.queue.slice(index.head);
    index.dirty = false;
  }

  private cloneUser(user: User): User {
    this.materializeAccountedTraces(user);
    return structuredClone(user);
  }

  /**
   * Deep-cloned member snapshots for the current revision. Callers get shared
   * clones: reading is safe, and every mutation of a member bumps `revision`,
   * which discards the snapshot, so a stale graph is never handed out.
   */
  private safeUsers(): User[] {
    this.rollUserPeriods();
    const cached = this.usersSnapshot;
    if (cached && cached.revision === this.revision) return cached.users;
    const users = this.inMemoryUsers.map((user) => this.cloneUser(user));
    this.usersSnapshot = { revision: this.revision, users };
    return users;
  }

  getCachedUsers(): User[] {
    // The array is per-call so a caller may sort or filter it in place; the
    // member objects are the revision's snapshot.
    return [...this.safeUsers()];
  }

  async listUsers(): Promise<User[]> {
    return this.getCachedUsers();
  }

  async findUser(id: string): Promise<User | undefined> {
    this.rollUserPeriods();
    const user = this.userById.get(id);
    return user ? this.cloneUser(user) : undefined;
  }

  async findUserByEmail(email: string): Promise<User | undefined> {
    this.rollUserPeriods();
    const user = this.userByEmail.get(normalizeEmail(email));
    return user ? this.cloneUser(user) : undefined;
  }

  async addUser(user: User): Promise<User> {
    if (this.userById.has(user.id)) {
      throw new Error("user id already exists");
    }
    if (this.userByEmail.has(normalizeEmail(user.email))) {
      throw new Error("user email already exists");
    }
    const stored = structuredClone({ ...user, email: normalizeEmail(user.email) });
    this.inMemoryUsers.push(stored);
    this.userById.set(stored.id, stored);
    this.userByEmail.set(stored.email, stored);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return structuredClone(stored);
  }

  async patchUser(id: string, patch: Partial<User>): Promise<User | null> {
    const index = this.inMemoryUsers.findIndex((candidate) => candidate.id === id);
    if (index === -1) return null;
    const existing = this.inMemoryUsers[index];
    const email = patch.email === undefined ? existing.email : normalizeEmail(patch.email);
    if (this.userByEmail.has(email) && this.userByEmail.get(email)?.id !== id) {
      throw new Error("user email already exists");
    }
    this.inMemoryUsers[index] = {
      ...existing,
      ...patch,
      id: existing.id,
      email,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    };
    const updated = this.inMemoryUsers[index];
    this.userById.set(id, updated);
    if (email !== existing.email) {
      this.userByEmail.delete(existing.email);
    }
    // Always re-point the index: an update that keeps the same address must not
    // leave the map on the previous object, or a later lookup by email would
    // read stale credentials, quota or token state.
    this.userByEmail.set(email, updated);
    // An explicit replay-ring replacement wins over the in-memory index.
    if (patch.accountedTraceIds !== undefined) {
      this.accountedTraces.delete(id);
    }
    // A direct quota edit from the dashboard is still a balance movement: keep
    // it in the same audit trail as the dedicated grant route.
    const nextAllowance = patch.quota?.creditUsd;
    if (typeof nextAllowance === "number") {
      const delta = roundUsd(nextAllowance - (existing.quota.creditUsd ?? 0));
      if (delta !== 0) {
        appendCreditEntry(this.inMemoryUsers[index], {
          kind: "allowance",
          amountUsd: delta,
          note: "quota edit",
        });
      }
    }
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return structuredClone(this.inMemoryUsers[index]);
  }

  async deleteUser(id: string): Promise<boolean> {
    const before = this.inMemoryUsers.length;
    const removed = this.userById.get(id);
    this.inMemoryUsers = this.inMemoryUsers.filter((user) => user.id !== id);
    if (this.inMemoryUsers.length === before) return false;
    if (removed) this.userByEmail.delete(removed.email);
    this.userById.delete(id);
    this.accountedTraces.delete(id);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return true;
  }

  /**
   * Accumulate usage for quota enforcement. Called for every completed client
   * request, so it only mutates memory; the regular flush timer persists it.
   * Returns false when the trace was already accounted.
   */
  recordUserUsage(
    userId: string,
    delta: {
      requests?: number;
      tokens?: number;
      tokensInput?: number;
      tokensInputCached?: number;
      tokensOutput?: number;
      costUsd?: number;
    },
    traceId?: string,
  ): boolean {
    const user = this.userById.get(userId);
    if (!user) return false;
    if (traceId && !this.recordAccountedTrace(user, traceId)) return false;
    const now = this.clock();
    const rolled = rollUsagePeriod(user, now, { carryOver: this.carryOverEnabled() }) || rollUserWindows(user, now);
    const monthly = this.rollUserMonthlyCredit(user, now);
    const periodChanged = rolled || monthly.changed;
    if (periodChanged) {
      // A new period re-arms both balance reactions: the allowance reset
      // changes what "low" means, so a drop in the new period must alert (and
      // may auto top up) even if the previous period ended low.
      if (user.lowBalanceEmails?.lastNotifiedAt !== undefined) {
        const next = { ...user.lowBalanceEmails };
        delete next.lastNotifiedAt;
        user.lowBalanceEmails = next;
      }
      if (user.autoRecharge?.lastAttemptAt !== undefined) {
        const next = { ...user.autoRecharge };
        delete next.lastAttemptAt;
        delete next.lastAttemptStatus;
        delete next.lastAttemptPaymentId;
        user.autoRecharge = next;
      }
    }
    const cost = roundUsd(Math.max(0, delta.costUsd ?? 0));
    // A carried balance is spent first, and while it lasts the plan windows do
    // not apply: the member is deliberately consuming the previous period's
    // remainder without the weekly or 5-hour ceilings.
    const carryBefore =
      typeof user.carryUsd === "number" && user.carryUsd > 0 ? user.carryUsd : 0;
    let carryCovered = 0;
    if (cost > 0) {
      const allowance =
        typeof user.quota.creditUsd === "number" ? user.quota.creditUsd : undefined;
      const hasWallet = typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd);
      // Freeze the covered counter on first spend so a later allowance change
      // never retroactively bills machine history. It is written even when the
      // carry pays for the whole request, or a later read would mistake carry
      // spend for allowance spend through the legacy fallback.
      const granted = grantedCostOf(user.usage, allowance);
      user.usage.grantedCostUsd = granted;
      if (carryBefore > 0) {
        carryCovered = roundUsd(Math.min(cost, carryBefore));
        const left = roundUsd(carryBefore - carryCovered);
        if (left > 0) user.carryUsd = left;
        else delete user.carryUsd;
      }
      const billable = roundUsd(cost - carryCovered);
      if (billable > 0) {
        if (allowance !== undefined) {
          // The period allowance is consumed first, the prepaid wallet covers
          // the rest. An exhausted allowance keeps its cap so a rollover is the
          // only thing that reopens it.
          const covered = Math.min(billable, Math.max(0, allowance - granted));
          user.usage.grantedCostUsd = roundUsd(granted + covered);
          const uncovered = roundUsd(billable - covered);
          if (uncovered > 0 && hasWallet) {
            this.debitUserWallet(user, uncovered);
          }
        } else if (hasWallet) {
          // Wallet-only billing: the balance is the sole credit source.
          this.debitUserWallet(user, billable);
        } else {
          // Unlimited credit: keep the counter in sync with the total spend.
          user.usage.grantedCostUsd = roundUsd(granted + billable);
        }
      }
    }
    user.usage.requests += Math.max(0, delta.requests ?? 0);
    user.usage.tokens += Math.max(0, delta.tokens ?? 0);
    // The breakdown is only meaningful once a trace reported it; older
    // callers pass no fields and must not materialize zeros.
    if (delta.tokensInput !== undefined) {
      user.usage.tokensInput = (user.usage.tokensInput ?? 0) + Math.max(0, delta.tokensInput);
    }
    if (delta.tokensInputCached !== undefined) {
      user.usage.tokensInputCached =
        (user.usage.tokensInputCached ?? 0) + Math.max(0, delta.tokensInputCached);
    }
    if (delta.tokensOutput !== undefined) {
      user.usage.tokensOutput = (user.usage.tokensOutput ?? 0) + Math.max(0, delta.tokensOutput);
    }
    user.usage.costUsd = roundUsd(user.usage.costUsd + cost);
    user.usage.updatedAt = Date.now();
    if (user.plan?.mode === "subscription" && carryBefore === 0) {
      user.windowUsage ??= {};
      for (const window of user.plan.windows ?? []) {
        const record = (user.windowUsage[window.id] ??= {
          startedAt: Date.now(),
          requests: 0,
          tokens: 0,
          costUsd: 0,
        });
        record.requests += Math.max(0, delta.requests ?? 0);
        record.tokens += Math.max(0, delta.tokens ?? 0);
        record.costUsd += Math.max(0, delta.costUsd ?? 0);
        record.updatedAt = Date.now();
      }
    }
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    if (monthly.grant) this.emitMonthlyCredit(monthly.grant);
    return true;
  }

  /**
   * Register the delivery sink for the low-balance email. The server wires it
   * to the notification service; tests pass a spy and no background run ever
   * throws into quota accounting.
   */
  setLowBalanceNotifier(
    notifier: ((notice: LowBalanceAlertNotice) => void) | undefined,
  ): void {
    this.lowBalanceNotifier = notifier;
  }

  /**
   * Re-evaluate the alert after the preference itself changed, so raising the
   * threshold above the current balance confirms the setting right away.
   */
  evaluateLowBalance(userId: string): void {
    const user = this.userById.get(userId);
    if (!user) return;
    const remaining = quotaState(user, this.clock()).remaining.creditUsd;
    this.applyLowBalanceDecision(user, remaining);
  }

  /**
   * Register the auto top-up sink. The server wires it to the payments service;
   * the store never talks to Stripe and a test can resolve the attempt itself.
   */
  setAutoRechargeNotifier(
    notifier:
      | ((notice: AutoRechargeNotice) => Promise<AutoRechargeOutcome> | AutoRechargeOutcome)
      | undefined,
  ): void {
    this.autoRechargeNotifier = notifier;
  }

  /**
   * Re-evaluate the auto top-up after the policy changed. Enabling it while the
   * balance is already low charges once, which is what the member asked for.
   */
  evaluateAutoRecharge(userId: string): void {
    const user = this.userById.get(userId);
    if (!user) return;
    const remaining = quotaState(user, this.clock()).remaining.creditUsd;
    this.applyAutoRechargeDecision(user, remaining);
  }

  /**
   * Record the delivery outcome for one attempt. Matching the attempt marker
   * keeps a late failure from overwriting a newer charge.
   */
  recordAutoRechargeOutcome(
    userId: string,
    attemptedAt: number,
    outcome: AutoRechargeOutcome,
  ): void {
    const user = this.userById.get(userId);
    if (user?.autoRecharge?.lastAttemptAt !== attemptedAt) return;
    user.autoRecharge = {
      ...user.autoRecharge,
      lastAttemptStatus: outcome.status,
      ...(outcome.paymentId ? { lastAttemptPaymentId: outcome.paymentId } : {}),
    };
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
  }

  /**
   * Settle the last auto top-up from the broker event stream. The payment id
   * match keeps an unrelated purchase from rewriting the attempt state.
   */
  markAutoRechargePayment(
    userId: string,
    paymentId: string,
    status: "succeeded" | "failed",
  ): void {
    const user = this.userById.get(userId);
    if (user?.autoRecharge?.lastAttemptPaymentId !== paymentId) return;
    if (user.autoRecharge.lastAttemptStatus === status) return;
    user.autoRecharge = { ...user.autoRecharge, lastAttemptStatus: status };
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
  }

  /**
   * Register the sink for a scheduled free monthly credit. The server wires it
   * to the account-email/in-app notification service; tests pass a spy.
   */
  setMonthlyCreditNotifier(
    notifier: ((grant: MonthlyCreditGrant) => void) | undefined,
  ): void {
    this.monthlyCreditNotifier = notifier;
  }

  private emitMonthlyCredit(grant: MonthlyCreditGrant): void {
    try {
      this.monthlyCreditNotifier?.(grant);
    } catch {
      // A notification failure must never block a credit movement.
    }
  }

  private clearMonthlyCreditRemaining(user: User): void {
    const state = user.monthlyCredit;
    if (!state) return;
    delete state.remainingUsd;
    delete state.remainingPeriod;
    if (
      state.enabled !== true &&
      state.amountUsd === undefined &&
      state.lastGrantedPeriod === undefined &&
      state.lastGrantedAt === undefined
    ) {
      delete user.monthlyCredit;
    }
  }

  /**
   * Remove the unspent part of a previous month's free credit from the wallet
   * before a new grant. Purchased credit is untouched.
   */
  private expireStaleMonthlyCredit(user: User, now: Date): boolean {
    const state = user.monthlyCredit;
    if (!state) return false;
    const hasRemaining =
      state.remainingUsd !== undefined || state.remainingPeriod !== undefined;
    if (!hasRemaining) return false;
    const remaining =
      typeof state.remainingUsd === "number" &&
      Number.isFinite(state.remainingUsd) &&
      state.remainingUsd > 0
        ? roundUsd(state.remainingUsd)
        : 0;
    if (remaining > 0 && state.remainingPeriod === monthlyCreditPeriod(now)) {
      return false;
    }
    if (remaining > 0) {
      const wallet =
        typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd)
          ? user.walletUsd
          : 0;
      const removed = roundUsd(Math.min(remaining, Math.max(0, wallet)));
      user.walletUsd = roundUsd(wallet - removed);
    }
    this.clearMonthlyCreditRemaining(user);
    return true;
  }

  /**
   * Reduce the tracked free monthly credit portion after a wallet debit, or
   * clamp it to the wallet when `debitUsd` is zero. The wallet itself is
   * updated by the caller.
   */
  private reduceMonthlyCreditRemaining(user: User, debitUsd = 0): void {
    const state = user.monthlyCredit;
    if (
      !state ||
      typeof state.remainingUsd !== "number" ||
      !Number.isFinite(state.remainingUsd) ||
      state.remainingUsd <= 0
    ) {
      return;
    }
    const wallet =
      typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd)
        ? user.walletUsd
        : 0;
    const next = roundUsd(
      Math.min(
        Math.max(0, state.remainingUsd - Math.max(0, debitUsd)),
        Math.max(0, wallet),
      ),
    );
    if (next > 0) state.remainingUsd = next;
    else this.clearMonthlyCreditRemaining(user);
  }

  /** Debit a member's prepaid balance and consume the free monthly part first. */
  private debitUserWallet(user: User, amountUsd: number): void {
    const debit = roundUsd(Math.max(0, amountUsd));
    if (debit <= 0) return;
    user.walletUsd = roundUsd((user.walletUsd ?? 0) - debit);
    this.reduceMonthlyCreditRemaining(user, debit);
  }

  /**
   * Add one member's scheduled monthly credit to their prepaid balance and
   * stamp the idempotency marker. The caller persists the mutation.
   */
  private grantMonthlyCreditIfDue(
    user: User,
    now: Date,
  ): MonthlyCreditGrant | undefined {
    const due = monthlyCreditDue(user, now);
    if (!due) return undefined;
    const walletBefore =
      typeof user.walletUsd === "number" && Number.isFinite(user.walletUsd)
        ? user.walletUsd
        : 0;
    const walletAfter = roundUsd(walletBefore + due.amountUsd);
    // Any negative balance is settled first: only the genuinely spendable part
    // of the grant is tracked as expiring monthly free credit.
    const remaining = roundUsd(Math.max(0, Math.min(due.amountUsd, walletAfter)));
    user.walletUsd = walletAfter;
    user.monthlyCredit = {
      ...(user.monthlyCredit ?? {}),
      lastGrantedPeriod: due.period,
      lastGrantedAt: now.getTime(),
      ...(remaining > 0
        ? { remainingUsd: remaining, remainingPeriod: due.period }
        : {}),
    };
    if (remaining <= 0) {
      delete user.monthlyCredit.remainingUsd;
      delete user.monthlyCredit.remainingPeriod;
    }
    user.updatedAt = now.getTime();
    appendCreditEntry(user, {
      kind: "auto_recharge",
      amountUsd: due.amountUsd,
      actor: "system",
    });
    return {
      userId: user.id,
      amountUsd: due.amountUsd,
      balanceUsd: roundUsd(user.walletUsd ?? 0),
      period: due.period,
      grantedAt: now.getTime(),
    };
  }

  private rollUserMonthlyCredit(
    user: User,
    now: Date,
  ): { changed: boolean; grant?: MonthlyCreditGrant } {
    let changed = this.expireStaleMonthlyCredit(user, now);
    const grant = this.grantMonthlyCreditIfDue(user, now);
    if (grant) changed = true;
    return { changed, ...(grant ? { grant } : {}) };
  }

  /**
   * Expire stale monthly free credit and grant every due auto-recharge in one
   * pass. Safe to call from a timer or a request: the persisted month markers
   * make it idempotent.
   */
  applyDueMonthlyCredits(now = this.clock()): MonthlyCreditGrant[] {
    const grants: MonthlyCreditGrant[] = [];
    const touched = new Set<string>();
    for (const user of this.inMemoryUsers) {
      const monthly = this.rollUserMonthlyCredit(user, now);
      if (monthly.changed) touched.add(user.id);
      if (monthly.grant) grants.push(monthly.grant);
    }
    if (!touched.size) return grants;
    for (const userId of touched) {
      const user = this.userById.get(userId);
      if (user) this.applyBalanceDecisions(user);
    }
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    for (const grant of grants) this.emitMonthlyCredit(grant);
    return grants;
  }

  /**
   * Apply a newly enabled/changed monthly auto-recharge immediately. Returns
   * without mutating when the current month was already credited.
   */
  async applyMonthlyCredit(
    userId: string,
    now = this.clock(),
  ): Promise<{ user: User; granted?: MonthlyCreditGrant } | null> {
    const user = this.userById.get(userId);
    if (!user) return null;
    const monthly = this.rollUserMonthlyCredit(user, now);
    if (!monthly.changed) return { user: this.cloneUser(user) };
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    if (monthly.grant) this.emitMonthlyCredit(monthly.grant);
    return {
      user: this.cloneUser(user),
      ...(monthly.grant ? { granted: monthly.grant } : {}),
    };
  }

  /**
   * Release the marker of one failed delivery attempt. Matching the timestamp
   * keeps a later successful alert from being forgotten by an older failure.
   */
  clearLowBalanceNotified(userId: string, notifiedAt: number): void {
    const user = this.userById.get(userId);
    if (user?.lowBalanceEmails?.lastNotifiedAt !== notifiedAt) return;
    const next = { ...user.lowBalanceEmails };
    delete next.lastNotifiedAt;
    user.lowBalanceEmails = next;
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
  }

  /**
   * Both member-facing balance reactions share one remaining-credit read.
   * Remaining credit is what the member sees: period allowance plus wallet.
   */
  private applyBalanceDecisions(user: User): void {
    const remainingUsd = quotaState(user, this.clock()).remaining.creditUsd;
    this.applyLowBalanceDecision(user, remainingUsd);
    this.applyAutoRechargeDecision(user, remainingUsd);
  }

  /**
   * Persist the one notification per low period and notify on the downward
   * crossing.
   */
  private applyLowBalanceDecision(user: User, remainingUsd: number | undefined): void {
    const decision = lowBalanceDecision(user, remainingUsd);
    if (decision.action === "none") return;
    // An embedder without a notifier cannot deliver anything, so the crossing
    // stays unconsumed. The server always installs one because the in-app
    // channel does not depend on email, and applies the instance-wide email
    // kill switch inside it: the crossing is then consumed once, so a later
    // enable does not email a member whose balance never moved again.
    if (decision.action === "notify" && !this.lowBalanceNotifier) return;
    const current = user.lowBalanceEmails ?? {};
    let notice: LowBalanceAlertNotice | undefined;
    if (decision.action === "rearm") {
      if (current.lastNotifiedAt === undefined) return;
      const next = { ...current };
      delete next.lastNotifiedAt;
      user.lowBalanceEmails = next;
    } else {
      const notifiedAt = this.clock().getTime();
      user.lowBalanceEmails = { ...current, lastNotifiedAt: notifiedAt };
      notice = {
        userId: user.id,
        remainingUsd: decision.remainingUsd,
        thresholdUsd: decision.thresholdUsd,
        notifiedAt,
      };
    }
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    if (notice) this.lowBalanceNotifier?.(notice);
  }

  /**
   * Charge the saved card at most once per low period. The attempt marker is
   * written before the asynchronous charge, so concurrent traces cannot start
   * two payments for the same drop.
   */
  private applyAutoRechargeDecision(
    user: User,
    remainingUsd: number | undefined,
  ): void {
    const decision = autoRechargeDecision(user, remainingUsd);
    if (decision.action === "none") return;
    const current = user.autoRecharge ?? {};
    let notice: AutoRechargeNotice | undefined;
    if (decision.action === "rearm") {
      if (current.lastAttemptAt === undefined) return;
      const next = { ...current };
      delete next.lastAttemptAt;
      delete next.lastAttemptStatus;
      delete next.lastAttemptPaymentId;
      user.autoRecharge = next;
    } else {
      const attemptedAt = this.clock().getTime();
      user.autoRecharge = {
        ...current,
        lastAttemptAt: attemptedAt,
        lastAttemptStatus: "pending",
      };
      delete user.autoRecharge.lastAttemptPaymentId;
      notice = {
        userId: user.id,
        remainingUsd: decision.remainingUsd,
        thresholdUsd: decision.thresholdUsd,
        packId: decision.packId,
        attemptedAt,
      };
    }
    this.dirty = true;
    this.revision += 1;
    this.scheduleFlush();
    if (!notice) return;
    const attempt = notice;
    const pending = this.autoRechargeNotifier?.(attempt);
    if (!pending) {
      this.recordAutoRechargeOutcome(user.id, attempt.attemptedAt, {
        status: "failed",
        reason: "notifier_unavailable",
      });
      return;
    }
    void Promise.resolve(pending).then(
      (outcome) => this.recordAutoRechargeOutcome(user.id, attempt.attemptedAt, outcome),
      () =>
        this.recordAutoRechargeOutcome(user.id, attempt.attemptedAt, {
          status: "failed",
          reason: "notifier_error",
        }),
    );
  }

  /**
   * Add credit to the period allowance. The prepaid wallet is untouched; the
   * ledger records the change for audit.
   */
  async grantUserAllowance(
    id: string,
    amountUsd: number,
    options: { actor?: string; note?: string } = {},
  ): Promise<User | null> {
    const user = this.userById.get(id);
    if (!user) return null;
    const amount = roundUsd(amountUsd);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    rollUsagePeriod(user, undefined, { carryOver: this.carryOverEnabled() });
    user.quota = {
      ...user.quota,
      creditUsd: roundUsd((user.quota.creditUsd ?? 0) + amount),
    };
    appendCreditEntry(user, {
      kind: "allowance",
      amountUsd: amount,
      ...(options.actor ? { actor: options.actor } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return this.cloneUser(user);
  }

  /**
   * Move the prepaid balance in either direction. Positive amounts are
   * top-ups, negative amounts are manual debits (refund, correction). The
   * first movement freezes prior unlimited usage as already covered so a
   * later purchase never bills history.
   */
  async adjustUserWallet(
    id: string,
    amountUsd: number,
    options: {
      kind?: CreditEntry["kind"];
      actor?: string;
      note?: string;
      paymentId?: string;
    } = {},
  ): Promise<User | null> {
    const user = this.userById.get(id);
    if (!user) return null;
    const amount = roundUsd(amountUsd);
    if (!Number.isFinite(amount) || amount === 0) return null;
    rollUsagePeriod(user, undefined, { carryOver: this.carryOverEnabled() });
    if (user.usage.grantedCostUsd === undefined) {
      user.usage.grantedCostUsd = roundUsd(
        grantedCostOf(user.usage, user.quota.creditUsd),
      );
    }
    user.walletUsd = roundUsd((user.walletUsd ?? 0) + amount);
    if (amount < 0) this.reduceMonthlyCreditRemaining(user, -amount);
    appendCreditEntry(user, {
      kind: options.kind ?? (amount > 0 ? "topup" : "debit"),
      amountUsd: amount,
      ...(options.actor ? { actor: options.actor } : {}),
      ...(options.note ? { note: options.note } : {}),
      ...(options.paymentId ? { paymentId: options.paymentId } : {}),
    });
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return this.cloneUser(user);
  }

  /**
   * Credit a wallet from a broker payment. The payment id makes the write
   * idempotent: an event replayed after a lost cursor never doubles the
   * balance, even once the bounded ledger has rotated.
   */
  async creditWalletFromPayment(
    id: string,
    input: {
      paymentId: string;
      creditUsd: number;
      actor?: string;
      note?: string;
    },
  ): Promise<{ user: User; applied: boolean } | null> {
    const user = this.userById.get(id);
    if (!user) return null;
    const amount = roundUsd(input.creditUsd);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    if ((user.paymentAwards?.[input.paymentId]?.creditUsd ?? 0) > 0) {
      return { user: this.cloneUser(user), applied: false };
    }
    rollUsagePeriod(user, undefined, { carryOver: this.carryOverEnabled() });
    if (user.usage.grantedCostUsd === undefined) {
      user.usage.grantedCostUsd = roundUsd(grantedCostOf(user.usage, user.quota.creditUsd));
    }
    user.walletUsd = roundUsd((user.walletUsd ?? 0) + amount);
    user.paymentAwards = {
      ...(user.paymentAwards ?? {}),
      [input.paymentId]: { creditUsd: amount, refundedUsd: 0 },
    };
    prunePaymentAwards(user);
    appendCreditEntry(user, {
      kind: "topup",
      amountUsd: amount,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.note ? { note: input.note } : {}),
      paymentId: input.paymentId,
    });
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return { user: this.cloneUser(user), applied: true };
  }

  /**
   * Return the credited part of a payment after a refund or dispute. The
   * refund is proportional to the credited amount, so a bonus or a partial
   * refund never invents money. Debiting can push the wallet negative.
   */
  async refundWalletFromPayment(
    id: string,
    input: {
      paymentId: string;
      amountCents: number;
      refundedCents: number;
      disputed?: boolean;
      actor?: string;
      note?: string;
    },
  ): Promise<{ user: User; applied: boolean; amountUsd: number } | null> {
    const user = this.userById.get(id);
    if (!user) return null;
    const award = user.paymentAwards?.[input.paymentId];
    if (!award) return { user: this.cloneUser(user), applied: false, amountUsd: 0 };
    const total = Math.max(0, Math.floor(input.amountCents));
    const refunded = input.disputed
      ? total
      : Math.min(total, Math.max(0, Math.floor(input.refundedCents)));
    if (total <= 0 || refunded <= 0) {
      return { user: this.cloneUser(user), applied: false, amountUsd: 0 };
    }
    const target = roundUsd((award.creditUsd * refunded) / total);
    const delta = roundUsd(target - award.refundedUsd);
    if (delta <= 0) {
      return { user: this.cloneUser(user), applied: false, amountUsd: 0 };
    }
    rollUsagePeriod(user, undefined, { carryOver: this.carryOverEnabled() });
    if (user.usage.grantedCostUsd === undefined) {
      user.usage.grantedCostUsd = roundUsd(grantedCostOf(user.usage, user.quota.creditUsd));
    }
    user.walletUsd = roundUsd((user.walletUsd ?? 0) - delta);
    this.reduceMonthlyCreditRemaining(user);
    user.paymentAwards = {
      ...(user.paymentAwards ?? {}),
      [input.paymentId]: { ...award, refundedUsd: target },
    };
    prunePaymentAwards(user);
    appendCreditEntry(user, {
      kind: "refund",
      amountUsd: -delta,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.note ? { note: input.note } : {}),
      paymentId: input.paymentId,
    });
    this.applyBalanceDecisions(user);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return { user: this.cloneUser(user), applied: true, amountUsd: delta };
  }

  async resetUserUsage(id: string): Promise<User | null> {
    const updated = await this.patchUser(id, {
      usage: {
        periodStart: undefined,
        requests: 0,
        tokens: 0,
        costUsd: 0,
        tokensInput: 0,
        tokensInputCached: 0,
        tokensOutput: 0,
        grantedCostUsd: 0,
        updatedAt: Date.now(),
      },
      windowUsage: {},
    });
    // A reset raises the remaining allowance, which re-arms a past alert.
    if (updated) this.evaluateLowBalance(id);
    return updated;
  }

  getCachedProxyApiKeys(): StoredProxyApiKey[] {
    return this.inMemoryProxyApiKeys.map((entry) => ({ ...entry }));
  }

  async listProxyApiKeys(): Promise<StoredProxyApiKey[]> {
    return this.getCachedProxyApiKeys();
  }

  /**
   * Reads a key after adopting anything the Rust edge wrote to disk, so a
   * revocation never deletes the local entry without first seeing the
   * Cloudflare metadata attached to it.
   */
  async findProxyApiKey(id: string): Promise<StoredProxyApiKey | undefined> {
    await withStoreLock(this.filePath, async () => {
      await this.mergeUnmanagedCollections();
    });
    const entry = this.inMemoryProxyApiKeys.find((candidate) => candidate.id === id);
    return entry ? { ...entry } : undefined;
  }

  async addProxyApiKey(entry: StoredProxyApiKey): Promise<StoredProxyApiKey> {
    // A re-created application owns its identity again; clear any tombstone so
    // the merge path does not filter it back out.
    this.removedProxyApiKeys.delete(entry.id);
    this.removedApplicationPolicies.delete(entry.application);
    this.inMemoryProxyApiKeys.push({ ...entry });
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return { ...entry };
  }

  async deleteProxyApiKey(id: string): Promise<boolean> {
    // A key enrolled through the Rust edge lives in the file this process has
    // not necessarily read since it started. Deleting from memory alone would
    // report 404 for a credential that is still valid, which makes offboarding
    // impossible: the operator is told the key does not exist while it keeps
    // authenticating. Adopt whatever is on disk first, then delete.
    await withStoreLock(this.filePath, async () => {
      await this.mergeUnmanagedCollections();
    });
    const before = this.inMemoryProxyApiKeys.length;
    this.inMemoryProxyApiKeys = this.inMemoryProxyApiKeys.filter(
      (entry) => entry.id !== id,
    );
    if (this.inMemoryProxyApiKeys.length === before) return false;
    this.removedProxyApiKeys.add(id);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return true;
  }

  getCachedApplicationPolicies(): ApplicationPolicy[] {
    return this.inMemoryApplicationPolicies.map((policy) => structuredClone(policy));
  }

  getApplicationPolicy(application: string): ApplicationPolicy {
    const policy = this.inMemoryApplicationPolicies.find(
      (entry) => entry.application === application,
    );
    return policy
      ? structuredClone(policy)
      : { application, fairnessWeight: 1, webhooks: [] };
  }

  /**
   * Remove an application's admission policy.
   *
   * Revoking a key leaves its policy behind, and until now nothing could delete
   * one: an offboarded client kept a share reservation in every admission
   * decision. Deleting the key alone is therefore not offboarding.
   *
   * The on-disk entries are adopted first, for the same reason as key deletion:
   * enrollment writes policies from the other process.
   */
  async deleteApplicationPolicy(application: string): Promise<boolean> {
    await withStoreLock(this.filePath, async () => {
      await this.mergeUnmanagedCollections();
    });
    const before = this.inMemoryApplicationPolicies.length;
    this.inMemoryApplicationPolicies = this.inMemoryApplicationPolicies.filter(
      (policy) => policy.application !== application,
    );
    if (this.inMemoryApplicationPolicies.length === before) return false;
    // Without a tombstone the merge would re-adopt it from a document the other
    // process still holds.
    this.removedApplicationPolicies.add(application);
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return true;
  }

  async upsertApplicationPolicy(policy: ApplicationPolicy): Promise<ApplicationPolicy> {
    const normalized: ApplicationPolicy = {
      application: policy.application,
      fairnessWeight: Math.max(0.1, Math.min(100, Number(policy.fairnessWeight) || 1)),
      ...(policy.maxConcurrentShare === undefined
        ? {}
        : {
            maxConcurrentShare: Math.max(
              0,
              Math.min(1, Number(policy.maxConcurrentShare) || 0),
            ),
          }),
      ...(policy.burst === undefined
        ? {}
        : { burst: Math.max(0, Math.min(8, Math.trunc(Number(policy.burst) || 0))) }),
      ...(policy.shareWindows === undefined
        ? {}
        : {
            shareWindows: policy.shareWindows
              .filter(
                (window) =>
                  Number.isInteger(window.startHour) &&
                  Number.isInteger(window.endHour) &&
                  window.startHour >= 0 &&
                  window.startHour < 24 &&
                  window.endHour > 0 &&
                  window.endHour <= 24 &&
                  window.startHour !== window.endHour &&
                  Number.isFinite(window.multiplier),
              )
              .map((window) => ({
                startHour: window.startHour,
                endHour: window.endHour,
                ...(window.days?.length ? { days: [...window.days] } : {}),
                multiplier: Math.max(1, Math.min(8, window.multiplier)),
              })),
          }),
      webhooks: policy.webhooks.map((webhook) => ({ ...webhook })),
    };
    const index = this.inMemoryApplicationPolicies.findIndex(
      (entry) => entry.application === normalized.application,
    );
    if (index === -1) this.inMemoryApplicationPolicies.push(normalized);
    else this.inMemoryApplicationPolicies[index] = normalized;
    this.dirty = true;
    this.revision += 1;
    await this.flushIfDirty();
    return structuredClone(normalized);
  }
}

export class OAuthStateStore {
  constructor(private filePath: string) {}

  async init() {
    await ensureFile(this.filePath, DEFAULT_OAUTH_FILE);
  }

  private async read(): Promise<OAuthStateFile> {
    const raw = await fs.readFile(this.filePath, "utf8");
    return JSON.parse(raw) as OAuthStateFile;
  }

  private async write(data: OAuthStateFile): Promise<void> {
    await writeJsonAtomic(this.filePath, data);
  }

  async create(state: OAuthFlowState) {
    const data = await this.read();
    data.states = [state, ...data.states.filter((s) => s.id !== state.id)].slice(0, 200);
    await this.write(data);
  }

  async get(id: string): Promise<OAuthFlowState | undefined> {
    const data = await this.read();
    return data.states.find((s) => s.id === id);
  }

  async update(id: string, patch: Partial<OAuthFlowState>): Promise<OAuthFlowState | undefined> {
    const data = await this.read();
    const idx = data.states.findIndex((s) => s.id === id);
    if (idx === -1) return undefined;
    data.states[idx] = { ...data.states[idx], ...patch };
    await this.write(data);
    return data.states[idx];
  }
}

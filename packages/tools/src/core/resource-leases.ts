import { scopesOverlap, type ToolEffects, type ToolResourceAccess } from './authorization.js';
import type { ToolResourceLease } from './context.js';

interface ActiveLease {
  readonly id: number;
  readonly owner: string;
  readonly effects: ToolEffects;
  resourceId?: string;
  controlScope?: string;
  failure?: Error;
}
interface Waiter {
  readonly effects: ToolEffects;
  readonly owner: string;
  readonly resolve: (lease: ToolResourceLease) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  abort?: () => void;
}
const coordinators = new WeakSet<ResourceLeaseCoordinator>();

export class ResourceLeaseCoordinator {
  private readonly active = new Map<number, ActiveLease>();
  private readonly waiters: Waiter[] = [];
  private nextId = 1;

  constructor() {
    coordinators.add(this);
  }

  acquire(effects: ToolEffects, owner: string, signal?: AbortSignal): Promise<ToolResourceLease> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { effects, owner, resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.abort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(abortError(signal));
          this.drain();
        };
        signal.addEventListener('abort', waiter.abort, { once: true });
      }
      this.waiters.push(waiter);
      this.drain();
    });
  }

  /** FIFO for conflicting waiters, with compatible batching when no earlier waiter conflicts. */
  wouldWait(effects: ToolEffects): boolean {
    return this.waitKind(effects) !== 'free';
  }

  waitKind(effects: ToolEffects, earlierOwners?: ReadonlySet<string>): 'free' | 'same_batch' | 'other' {
    if (this.queuedConflict(effects, this.waiters)) return 'other';
    let blocked = false;
    for (const lease of this.active.values()) {
      if (!leasesConflict(lease, effects)) continue;
      if (!lease.resourceId || !earlierOwners?.has(lease.owner)) return 'other';
      blocked = true;
    }
    return blocked ? 'same_batch' : 'free';
  }

  private queuedConflict(effects: ToolEffects, earlier: readonly Waiter[]): boolean {
    if (!earlier.some(waiter => effectsConflict(waiter.effects, effects))) return false;
    // A queued operation waiting on this resource must not prevent its exact control.
    for (const lease of this.active.values()) {
      if (lease.controlScope && resourceControlOnly(effects, lease.controlScope) &&
          earlier.every(waiter => !effectsConflict(waiter.effects, effects) || leasesConflict(lease, waiter.effects)))
        return false;
    }
    return true;
  }

  /** At most eight exact resource handles currently blocking these effects; unnamed leases are omitted. */
  blockingResourceIds(effects: ToolEffects): readonly string[] {
    const resources = new Set<string>();
    for (const lease of this.active.values()) {
      if (lease.resourceId !== undefined && lease.resourceId.length <= 256 && leasesConflict(lease, effects))
        resources.add(lease.resourceId);
      if (resources.size === 8) break;
    }
    return Object.freeze([...resources]);
  }

  releaseResource(resourceId: string): void {
    for (const active of this.active.values())
      if (active.resourceId === resourceId) this.releaseLease(active.id);
  }
  failResource(resourceId: string, failure: Error): void {
    for (const active of this.active.values())
      if (active.resourceId === resourceId) active.failure = failure;
    this.drain();
  }
  clearResourceFailure(resourceId: string): void {
    for (const lease of this.active.values())
      if (lease.resourceId === resourceId) delete lease.failure;
  }
  activeCount(): number {
    return this.active.size;
  }

  /** Bounded observation of existing leases, never an execution permission. */
  inspect(limit = 32) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
      throw new RangeError('Resource inspection limit must be between 1 and 128.');
    const items = [];
    for (const lease of this.active.values()) {
      if (items.length === limit) break;
      items.push(Object.freeze({ ...(new TextEncoder().encode(lease.owner).byteLength <= 256 ? { owner: lease.owner } : { ownerOmitted: 'identifier_byte_limit' as const }),
        ...(lease.resourceId ? new TextEncoder().encode(lease.resourceId).byteLength <= 256 ? { resourceId: lease.resourceId } : { resourceIdOmitted: 'identifier_byte_limit' as const } : {}),
        status: lease.failure ? 'unresolved' as const : 'active' as const }));
    }
    return Object.freeze({ activeCount: this.active.size, waitingCount: this.waiters.length,
      items: Object.freeze(items), coverage: items.length === this.active.size ? 'complete' as const : 'partial' as const });
  }

  /** Reattach an already admitted external effect; this does not authorize a new effect. */
  restoreResource(resourceId: string, effects: ToolEffects, controlScope: string): void {
    if ([...this.active.values()].some((lease) => lease.resourceId === resourceId)) return;
    const lease: ActiveLease = {
      id: this.nextId++,
      owner: resourceId,
      resourceId,
      controlScope,
      effects
    };
    this.active.set(lease.id, lease);
  }

  private drain(): void {
    const retained: Waiter[] = [];
    for (const waiter of this.waiters.splice(0)) {
      const failed = [...this.active.values()].find(
        (lease) => lease.failure && leasesConflict(lease, waiter.effects)
      );
      if (failed?.failure) {
        if (waiter.abort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.abort);
        waiter.reject(failed.failure);
        continue;
      }
      const conflictsWithActive = [...this.active.values()].some((lease) =>
        leasesConflict(lease, waiter.effects)
      );
      const bypassesEarlierConflict = this.queuedConflict(waiter.effects, retained);
      if (conflictsWithActive || bypassesEarlierConflict) {
        retained.push(waiter);
        continue;
      }
      if (waiter.abort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.abort);
      const active: ActiveLease = {
        id: this.nextId++,
        owner: waiter.owner,
        effects: waiter.effects
      };
      this.active.set(active.id, active);
      waiter.resolve(new Lease(this, active));
    }
    this.waiters.push(...retained);
  }
  releaseLease(id: number): void {
    if (this.active.delete(id)) this.drain();
  }
  transferLease(id: number, resourceId: string, controlScope: string): void {
    const active = this.active.get(id);
    if (!active) throw new Error('Cannot transfer a released resource lease.');
    if (active.resourceId !== undefined) {
      if (active.resourceId === resourceId && active.controlScope === controlScope) return;
      throw new Error('Resource lease has already been transferred.');
    }
    active.resourceId = resourceId;
    active.controlScope = controlScope;
    this.drain();
  }
}

export function isResourceLeaseCoordinator(value: unknown): value is ResourceLeaseCoordinator {
  return (
    typeof value === 'object' &&
    value !== null &&
    coordinators.has(value as ResourceLeaseCoordinator)
  );
}

class Lease implements ToolResourceLease {
  private released = false;
  private resourceId: string | undefined;
  constructor(
    private readonly coordinator: ResourceLeaseCoordinator,
    private readonly active: ActiveLease
  ) {}
  get transferred(): boolean {
    return this.resourceId !== undefined;
  }
  transferToResource(resourceId: string, controlScope: string): void {
    if (this.released || resourceId.trim().length === 0 || controlScope.trim().length === 0)
      throw new Error('Cannot transfer this resource lease.');
    this.coordinator.transferLease(this.active.id, resourceId, controlScope);
    this.resourceId = resourceId;
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    this.coordinator.releaseLease(this.active.id);
  }
}
function leasesConflict(active: ActiveLease, waiting: ToolEffects): boolean {
  if (
    active.resourceId !== undefined &&
    active.controlScope !== undefined &&
    resourceControlOnly(waiting, active.controlScope)
  )
    return false;
  return effectsConflict(active.effects, waiting);
}
function resourceControlOnly(effects: ToolEffects, controlScope: string): boolean {
  return (
    effects.accesses.length > 0 &&
    effects.accesses.every(
      (access) => access.mode === 'execute' && access.scope === controlScope
    ) &&
    effects.lockScopes.every((lock) => lock === controlScope)
  );
}
export function effectsConflict(left: ToolEffects, right: ToolEffects): boolean {
  if (left.lockScopes.some((a) => right.lockScopes.some((b) => scopesOverlap(a, b)))) return true;
  if (
    left.lockScopes.some((lock) =>
      right.accesses.some((access) => scopesOverlap(lock, access.scope))
    )
  )
    return true;
  if (
    right.lockScopes.some((lock) =>
      left.accesses.some((access) => scopesOverlap(lock, access.scope))
    )
  )
    return true;
  return left.accesses.some((a) => right.accesses.some((b) => accessConflict(a, b)));
}
function accessConflict(left: ToolResourceAccess, right: ToolResourceAccess): boolean {
  return scopesOverlap(left.scope, right.scope) && (left.mode !== 'read' || right.mode !== 'read');
}
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(
        typeof signal.reason === 'string' ? signal.reason : 'Resource lease acquisition aborted.'
      );
}

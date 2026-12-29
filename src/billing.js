/**
 * Counting semaphore shared across all concurrent HTTP/MCP requests to prevent
 * 256 MB RAM spikes. Slot ownership is transferred directly on release() to
 * eliminate TOCTOU races between waking waiters and new callers.
 */
export class ConcurrencySemaphore {
  /**
   * @param {number} limit
   */
  constructor(limit) {
    this.limit = Math.max(1, Math.floor(Number(limit) || 1));
    this.active = 0;
    this.waiters = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

/**
 * Serialized zero-leak PPE billing queue.
 *
 * Guarantees:
 *  - Concurrent workers never race past `eventChargeLimitReached === true`.
 *  - Each `charge()` invocation executes strictly serially with a unique `idempotencyKey`.
 *  - When `eventChargeLimitReached === true` OR `chargedCount === 0`, the latch flips
 *    permanently to `true` and zero subsequent uncharged records are allowed through.
 *  - Unexpected `charge()` errors fail closed (propagate to caller without leaking data).
 */
export class BillingQueue {
  /**
   * @param {object} [options]
   * @param {(ctx: { eventName: string, count: number, requestId?: string, idempotencyKey: string }) => Promise<{ eventChargeLimitReached?: boolean, chargedCount?: number } | void>} [options.onCharge]
   * @param {string} [options.requestId]
   * @param {string} [options.keyPrefix]
   */
  constructor(options = {}) {
    this.onCharge = typeof options.onCharge === 'function' ? options.onCharge : null;
    this.requestId = options.requestId;
    this.keyPrefix = options.keyPrefix || options.requestId || 'run';
    this.chargeLimitReached = false;
    this.chargedEvents = 0;
    this.droppedUncharged = 0;
    this._tail = Promise.resolve();
  }

  /**
   * Attempt to charge a single event serially.
   *
   * @param {object} params
   * @param {string} params.eventName
   * @param {number} [params.count=1]
   * @param {string} params.idempotencyKey
   * @returns {Promise<{ allowed: boolean, stop: boolean, dropped: boolean, chargedCount: number }>}
   */
  charge({ eventName, count = 1, idempotencyKey }) {
    const run = async () => {
      if (!this.onCharge) {
        return {
          allowed: !this.chargeLimitReached,
          stop: this.chargeLimitReached,
          dropped: false,
          chargedCount: 0,
        };
      }

      if (this.chargeLimitReached) {
        this.droppedUncharged += 1;
        return { allowed: false, stop: true, dropped: true, chargedCount: 0 };
      }

      const payload = {
        eventName,
        count,
        idempotencyKey,
      };
      if (this.requestId) {
        payload.requestId = this.requestId;
      }

      const res = await this.onCharge(payload);
      const chargedCount = res?.chargedCount;

      if (res?.eventChargeLimitReached === true) {
        this.chargeLimitReached = true;
      }

      // Strict integer validation: reject undefined, {}, NaN, Infinity, -1, "0", floats
      if (!Number.isInteger(chargedCount) || chargedCount < 0) {
        this.chargeLimitReached = true;
        this.droppedUncharged += count;
        return {
          allowed: false,
          stop: true,
          dropped: true,
          chargedCount: 0,
          reason: 'invalid_charge_result',
        };
      }

      if (chargedCount === 0) {
        this.chargeLimitReached = true;
        this.droppedUncharged += count;
        return {
          allowed: false,
          stop: true,
          dropped: true,
          chargedCount: 0,
          reason: 'limit_reached',
        };
      }

      // Partial undercharge (0 < chargedCount < count): record what was charged, latch, and deny release
      if (chargedCount < count) {
        this.chargeLimitReached = true;
        this.chargedEvents += chargedCount;
        this.droppedUncharged += count - chargedCount;
        return {
          allowed: false,
          stop: true,
          dropped: true,
          chargedCount,
          reason: 'limit_reached',
        };
      }

      this.chargedEvents += chargedCount;
      return {
        allowed: true,
        stop: this.chargeLimitReached,
        dropped: false,
        chargedCount,
      };
    };

    const next = this._tail.then(run, run);
    this._tail = next.catch(() => {});
    return next;
  }
}

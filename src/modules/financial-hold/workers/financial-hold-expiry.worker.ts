import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { FinancialHoldService } from '../services/financial-hold.service.js';
import { buildExpireHoldRequest } from '../utils/expiry-request.js';

export const FINANCIAL_HOLD_EXPIRY_OPTIONS = Symbol(
  'FINANCIAL_HOLD_EXPIRY_OPTIONS',
);

export interface FinancialHoldExpiryWorkerOptions {
  enabled: boolean;
  intervalMs: number;
  batchSize: number;
  maxBatchesPerRun: number;
}

export interface FinancialHoldExpiryRunSummary {
  batches: number;
  examined: number;
  expired: number;
  replayed: number;
  failed: number;
  /**
   * Holds still due after the run, and the age of the oldest due hold, both
   * measured with database time. `null` age means no due hold remains.
   */
  backlog: number;
  oldestAgeMs: number | null;
}

export const DEFAULT_FINANCIAL_HOLD_EXPIRY_OPTIONS: FinancialHoldExpiryWorkerOptions =
  {
    enabled: true,
    intervalMs: 60_000,
    batchSize: 100,
    maxBatchesPerRun: 10,
  };

/**
 * Automated expiry processor.
 *
 * Multiple application instances may run this worker concurrently. Discovery
 * is intentionally lock-free: each candidate is handed to the regular
 * `FinancialHoldService.expireHold` path, which serializes through the
 * per-idempotency advisory lock plus the ledger-account and hold row locks
 * and revalidates eligibility. The deterministic EXPIRE idempotency tuple
 * means a hold can be released at most once even when workers overlap or a
 * worker retries after a crash.
 */
@Injectable()
export class FinancialHoldExpiryWorker
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(FinancialHoldExpiryWorker.name);
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<FinancialHoldExpiryRunSummary> | undefined;
  private stopping = false;

  constructor(
    private readonly financialHoldService: FinancialHoldService,
    @Inject(FINANCIAL_HOLD_EXPIRY_OPTIONS)
    private readonly options: FinancialHoldExpiryWorkerOptions,
  ) {}

  onModuleInit(): void {
    if (!this.options.enabled) {
      return;
    }

    void this.run();
    this.timer = setInterval(() => void this.run(), this.options.intervalMs);
    this.timer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    await this.inFlight?.catch(() => undefined);
  }

  private async run(): Promise<void> {
    if (this.stopping) {
      return;
    }

    try {
      await this.runOnce();
    } catch (error) {
      this.logger.error(
        'Financial hold expiry run failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Processes at most `batchSize * maxBatchesPerRun` candidates. Each hold is
   * expired in its own transaction so a large backlog never holds one long
   * database transaction open.
   *
   * Concurrent callers — including the scheduler and a manual/administrative
   * invocation — join the in-flight run instead of starting a second one.
   */
  async runOnce(): Promise<FinancialHoldExpiryRunSummary> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const task = this.executeRun();

    this.inFlight = task;

    try {
      return await task;
    } finally {
      if (this.inFlight === task) {
        this.inFlight = undefined;
      }
    }
  }

  private async executeRun(): Promise<FinancialHoldExpiryRunSummary> {
    const summary: FinancialHoldExpiryRunSummary = {
      batches: 0,
      examined: 0,
      expired: 0,
      replayed: 0,
      failed: 0,
      backlog: 0,
      oldestAgeMs: null,
    };

    while (!this.stopping && summary.batches < this.options.maxBatchesPerRun) {
      let candidates: Array<{ id: string; ledgerAccountId: string }>;

      try {
        candidates = await this.financialHoldService.findExpiredHolds(
          this.options.batchSize,
        );
      } catch (error) {
        this.logger.error(
          'Failed to discover expired financial holds',
          error instanceof Error ? error.stack : String(error),
        );
        summary.failed++;
        break;
      }

      if (candidates.length === 0) {
        break;
      }

      summary.batches++;
      summary.examined += candidates.length;

      let batchSuccesses = 0;

      for (const candidate of candidates) {
        if (this.stopping) {
          break;
        }

        try {
          const result = await this.financialHoldService.expireHold(
            buildExpireHoldRequest(candidate.id),
          );

          if (result.replayed) {
            summary.replayed++;
          } else {
            summary.expired++;
          }

          batchSuccesses++;
        } catch (error) {
          summary.failed++;

          this.logger.warn(
            `Financial hold expiry failed hold=${candidate.id} account=${candidate.ledgerAccountId} ` +
              `category=${error instanceof Error ? error.name : 'UnknownError'} ` +
              `message=${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (batchSuccesses === 0) {
        // Every candidate in this batch failed. Stop this run so a persistent
        // failure cannot spin the worker; the next scheduled run retries.
        break;
      }

      if (candidates.length < this.options.batchSize) {
        break;
      }
    }

    try {
      const backlog = await this.financialHoldService.findExpiredHoldBacklog();
      summary.backlog = backlog.backlog;
      summary.oldestAgeMs = backlog.oldestAgeMs;
    } catch (error) {
      // Metrics must never fail an otherwise successful expiry run.
      this.logger.warn(
        'Failed to read financial hold expiry backlog',
        error instanceof Error ? error.stack : String(error),
      );
    }

    if (
      summary.expired > 0 ||
      summary.failed > 0 ||
      summary.replayed > 0 ||
      summary.backlog > 0
    ) {
      this.logger.log(
        `Financial hold expiry run: batches=${summary.batches} ` +
          `examined=${summary.examined} expired=${summary.expired} ` +
          `replayed=${summary.replayed} failed=${summary.failed} ` +
          `backlog=${summary.backlog} ` +
          `oldestAgeMs=${summary.oldestAgeMs ?? 'none'}`,
      );
    }

    return summary;
  }
}

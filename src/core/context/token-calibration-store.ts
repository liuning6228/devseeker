/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * provider/model token 估算校准持久化。
 *
 * 只存 ratio/samples；真正的 EWMA 在 TokenUsageCalibrator 中执行。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';

export interface TokenCalibrationRecord {
  readonly providerId: string;
  readonly model: string;
  readonly ratio: number;
  readonly samples: number;
  readonly updatedAt: number;
}

interface RawRow {
  provider_id: string;
  model: string;
  ratio: number;
  samples: number;
  updated_at: number;
}

function rowToRecord(row: RawRow): TokenCalibrationRecord {
  return {
    providerId: row.provider_id,
    model: row.model,
    ratio: row.ratio,
    samples: row.samples,
    updatedAt: row.updated_at,
  };
}

export class TokenCalibrationStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  load(providerId: string, model: string): TokenCalibrationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT provider_id, model, ratio, samples, updated_at
           FROM token_calibration
          WHERE provider_id = ? AND model = ?`,
      )
      .get(providerId, model) as RawRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  save(record: TokenCalibrationRecord): void {
    this.db
      .prepare(
        `INSERT INTO token_calibration
           (provider_id, model, ratio, samples, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider_id, model) DO UPDATE SET
           ratio = excluded.ratio,
           samples = excluded.samples,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.providerId,
        record.model,
        record.ratio,
        record.samples,
        record.updatedAt,
      );
  }

  reset(providerId: string, model: string): void {
    this.db
      .prepare('DELETE FROM token_calibration WHERE provider_id = ? AND model = ?')
      .run(providerId, model);
  }
}

/**
 * The model credential area's rows (`0032_model_credentials.sql`): each
 * credential's last rotation, and each app's last read of it. Names, instants,
 * the rotating person and the store's version only; no column can hold a
 * value (`SEC-05`). Both writes replace one row in place and delete nothing.
 */

import type { SqlClient } from "../../db-client.js";
import { toDate, toOptionalString } from "../columns.js";

export interface ModelCredentialRotationRow {
  name: string;
  rotatedAt: Date;
  rotatedBy: string;
  version: string | undefined;
}

export interface ModelCredentialReadRow {
  name: string;
  appName: string;
  readAt: Date;
  version: string | undefined;
}

export interface ModelCredentialStore {
  listRotations(): Promise<ModelCredentialRotationRow[]>;
  listReads(): Promise<ModelCredentialReadRow[]>;
  recordRotation(row: ModelCredentialRotationRow): Promise<void>;
  recordRead(row: ModelCredentialReadRow): Promise<void>;
}

export function createModelCredentialStore(client: SqlClient): ModelCredentialStore {
  return {
    async listRotations() {
      const result = await client.query(`SELECT name, rotated_at, rotated_by, version FROM kernel.model_credential ORDER BY name`);
      return result.rows.map((raw) => ({
        name: String(raw["name"]),
        rotatedAt: toDate(raw["rotated_at"]),
        rotatedBy: String(raw["rotated_by"]),
        version: toOptionalString(raw["version"]),
      }));
    },
    async listReads() {
      const result = await client.query(
        `SELECT name, app_name, read_at, version FROM kernel.model_credential_read ORDER BY name, app_name`,
      );
      return result.rows.map((raw) => ({
        name: String(raw["name"]),
        appName: String(raw["app_name"]),
        readAt: toDate(raw["read_at"]),
        version: toOptionalString(raw["version"]),
      }));
    },
    async recordRotation(row) {
      await client.query(
        `INSERT INTO kernel.model_credential (name, rotated_at, rotated_by, version) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET rotated_at = EXCLUDED.rotated_at, rotated_by = EXCLUDED.rotated_by, version = EXCLUDED.version`,
        [row.name, row.rotatedAt, row.rotatedBy, row.version ?? null],
      );
    },
    async recordRead(row) {
      await client.query(
        `INSERT INTO kernel.model_credential_read (name, app_name, read_at, version) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name, app_name) DO UPDATE SET read_at = EXCLUDED.read_at, version = EXCLUDED.version`,
        [row.name, row.appName, row.readAt, row.version ?? null],
      );
    },
  };
}

import { requireOptionalNativeModule } from 'expo-modules-core';
import type { SQLiteDatabase } from 'expo-sqlite';
import { Platform } from 'react-native';
import { appConfig } from '../appConfig';
import { createStoreListeners } from '../createStoreListeners';
import { formatSafeError } from '../errors';
import { DbMigrationError, runMigrations } from './migrations';
import { DB_CONFIG } from './schemaConfig';

export type DbStatus =
  | { state: 'uninitialized' }
  | { state: 'ready'; schemaVersion: number; ftsAvailable: boolean }
  | { state: 'unavailable'; reason: 'web_platform' | 'native_module_missing' }
  | {
      state: 'migration_failed';
      fromVersion: number;
      failedVersion: number;
      error: string;
    };

let dbInstance: SQLiteDatabase | null = null;
let dbInitAttempted = false;
let ftsAvailable = false;
let dbStatus: DbStatus = { state: 'uninitialized' };

const statusListeners = createStoreListeners<[DbStatus]>();

function setDbStatus(next: DbStatus): void {
  dbStatus = next;
  statusListeners.notify(next);
}

function resolveDbName(): string {
  return appConfig.dbName || DB_CONFIG.defaultName;
}

function loadSqliteModule(): typeof import('expo-sqlite') | null {
  if (Platform.OS === 'web') {
    setDbStatus({ state: 'unavailable', reason: 'web_platform' });
    return null;
  }
  if (!requireOptionalNativeModule('ExpoSQLite')) {
    setDbStatus({ state: 'unavailable', reason: 'native_module_missing' });
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-sqlite') as typeof import('expo-sqlite');
    if (typeof mod.openDatabaseSync !== 'function') {
      setDbStatus({ state: 'unavailable', reason: 'native_module_missing' });
      return null;
    }
    return mod;
  } catch {
    setDbStatus({ state: 'unavailable', reason: 'native_module_missing' });
    return null;
  }
}

function safeCloseHandle(handle: SQLiteDatabase | null): void {
  if (!handle) return;
  try {
    handle.closeSync();
  } catch {
    // Ignore close errors during recovery
  }
}

function openAndMigrateSqlite(): SQLiteDatabase | null {
  const SQLite = loadSqliteModule();
  if (!SQLite) {
    return null;
  }

  let opened: SQLiteDatabase | null = null;
  try {
    opened = SQLite.openDatabaseSync(resolveDbName());
    opened.execSync(`${DB_CONFIG.pragmas.join('; ')};`);

    const result = runMigrations(opened);
    ftsAvailable = result.ftsAvailable;
    setDbStatus({
      state: 'ready',
      schemaVersion: result.schemaVersion,
      ftsAvailable: result.ftsAvailable,
    });
    return opened;
  } catch (err) {
    safeCloseHandle(opened);
    ftsAvailable = false;

    const fromVersion = err instanceof DbMigrationError ? err.fromVersion : 0;
    const failedVersion = err instanceof DbMigrationError ? err.failedVersion : 0;
    const safeMessage = formatSafeError(err, 'Local SQLite initialization failed.');

    console.error('[KallieDB] Database initialization/migration failed:', safeMessage);
    setDbStatus({
      state: 'migration_failed',
      fromVersion,
      failedVersion,
      error: safeMessage,
    });
    return null;
  }
}

export function getDb(): SQLiteDatabase | null {
  if (!dbInitAttempted) {
    dbInitAttempted = true;
    dbInstance = openAndMigrateSqlite();
  }
  return dbInstance;
}

export function getDbStatus(): DbStatus {
  if (!dbInitAttempted) {
    getDb();
  }
  return dbStatus;
}

export function subscribeDbStatus(listener: (status: DbStatus) => void): () => void {
  return statusListeners.subscribe(listener);
}

export function isSqliteAvailable(): boolean {
  return getDb() !== null;
}

export function isFts5Available(): boolean {
  getDb();
  return ftsAvailable;
}

/**
 * Retries opening and migrating the local SQLite database after a recoverable failure.
 */
export function retryDbInit(): DbStatus {
  safeCloseHandle(dbInstance);
  dbInstance = null;
  ftsAvailable = false;
  dbInitAttempted = true;
  dbInstance = openAndMigrateSqlite();
  return dbStatus;
}

/**
 * Deletes the corrupted local SQLite database file and recreates a clean schema.
 * Must only be invoked after explicit user confirmation in DbRecoveryView.
 */
export function resetCorruptedDb(): DbStatus {
  safeCloseHandle(dbInstance);
  dbInstance = null;
  ftsAvailable = false;

  const SQLite = loadSqliteModule();
  if (!SQLite) {
    return dbStatus;
  }

  try {
    if (typeof SQLite.deleteDatabaseSync === 'function') {
      SQLite.deleteDatabaseSync(resolveDbName());
    }
  } catch (err) {
    console.error('[KallieDB] Failed to delete database during reset:', formatSafeError(err, 'Reset error'));
  }

  dbInitAttempted = true;
  dbInstance = openAndMigrateSqlite();
  return dbStatus;
}

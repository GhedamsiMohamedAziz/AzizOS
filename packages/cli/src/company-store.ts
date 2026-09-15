/**
 * The company store moved to `@aziz/fleet` (`company-store.ts`, ADR-0019 §2,
 * plan M2 d). Re-exported here so every CLI call site and its tests keep
 * this import path.
 */

export {
  COMPANY_HMAC_KEY_FILE,
  COMPANY_JOURNAL_FILE,
  COMPANY_SQLITE_FILE,
  ensureCompanyHmacKey,
  humanActor,
  openCompany,
} from '@aziz/fleet';

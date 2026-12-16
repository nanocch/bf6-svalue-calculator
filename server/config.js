export const TRACKER_ORIGIN = "https://api.battlefield6tracker.com";
export const RECORD_PREFIX = "records/";
export const EA_RECORD_PREFIX = `${RECORD_PREFIX}ea/`;
export const EA_LEGACY_HASHED_PREFIX = `${EA_RECORD_PREFIX}h/`;
export const LEGACY_RECORD_PREFIX = `${RECORD_PREFIX}legacy/`;
export const LEGACY_HISTORY_KEY = "history.json";
// records/ 下的独立记录是数据源，backup.json 是可重建的历史快照。
export const BACKUP_KEY = "backup.json";
export const BACKUP_VERSION = 2;
export const BACKUP_WRITE_ATTEMPTS = 3;
export const BACKUP_RETRY_DELAY_MS = 1100;
export const KV_BULK_READ_LIMIT = 100;
export const MAX_SAVE_BODY_BYTES = 64 * 1024;
export const MAX_DELETE_BODY_BYTES = 32 * 1024;
export const MAX_DELETE_IDS = 500;
export const MAX_FORMULA_BODY_BYTES = 8 * 1024;

export const TRACKER_PROFILE_PATH = "/v2/profile";
export const REFRESH_DEFAULT_MAX_PER_RUN = 25;
export const REFRESH_HARD_MAX_PER_RUN = 100;
export const REFRESH_DEFAULT_MIN_INTERVAL_MINUTES = 300;
export const REFRESH_FETCH_TIMEOUT_MS = 10000;

export const FORMULA_KEY = "config/s-formula";
export const FORMULA_KEYS = ["kpm", "kd", "kills", "level"];
// 必须与 public/js/formula.js 中的 DEFAULT_FORMULA 保持一致。
export const DEFAULT_S_FORMULA = Object.freeze({
  weights: Object.freeze({ kpm: 50, kd: 40, kills: 5, level: 5 }),
  baselines: Object.freeze({ kpm: 1.1, kd: 1.7, kills: 15000, level: 400 })
});

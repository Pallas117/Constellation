import { GRANTABLE_SCOPES, type KeyOptions } from "./key-scopes.js";

/** For tests that are not about scopes or expiry: a year-long key with every scope a key can be given. */
export const ALL_SCOPES: KeyOptions = { scopes: [...GRANTABLE_SCOPES], expiresInDays: 365 };

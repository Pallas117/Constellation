import { KEY_SCOPES, type KeyOptions } from "./key-scopes.js";

/** For tests that are not about scopes or expiry: a year-long key with every scope. */
export const ALL_SCOPES: KeyOptions = { scopes: [...KEY_SCOPES], expiresInDays: 365 };

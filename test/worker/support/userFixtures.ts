import type { DatabaseSync } from "node:sqlite";
import { migratedDatabase } from "./migratedDatabase";
import { insertRow, openSession } from "./rows";

/** An owner's session, and the account `user_target` with two open sessions and two unused reset tokens. */
export function seededUserLifecycleDb(): DatabaseSync {
  const db = migratedDatabase();
  openSession(db, "OWNER");
  insertRow(db, "users", {
    id: "user_target",
    email: "target@example.org",
    name: "Target",
    role: "OPERATOR",
    password_hash: "target-hash",
    password_salt: "target-salt",
    updated_at: "2026-07-03T12:00:00.000Z"
  });
  for (let index = 0; index < 2; index += 1) {
    insertRow(db, "sessions", {
      id: `session_lifecycle_${index}`,
      user_id: "user_target",
      token_hash: `lifecycle_token_${index}`,
      expires_at: "2026-07-05T12:00:00.000Z",
      created_at: `2026-07-04T11:0${index}:00.000Z`
    });
    insertRow(db, "password_reset_tokens", {
      id: `reset_lifecycle_${index}`,
      user_id: "user_target",
      token_hash: `reset_hash_${index}`,
      expires_at: "2026-07-05T12:00:00.000Z"
    });
  }
  return db;
}

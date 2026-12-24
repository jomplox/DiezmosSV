import type { DatabaseSync } from "node:sqlite";
import worker from "../../../src/worker/index";
import type { Env } from "../../../src/worker/types";
import { makeDocument as testDocument } from "../fixtures";
import { migratedDatabase } from "./migratedDatabase";
import { insertDocument, openSession } from "./rows";

/** The accepted CDE `doc_1` and an operator signed in to resend its receipt. */
export function emailResendDb(): DatabaseSync {
  const db = migratedDatabase();
  openSession(db, "OPERATOR");
  insertDocument(db, testDocument());
  return db;
}

export const TEST_RESEND_REQUEST_ID = "11111111-1111-4111-8111-111111111111";

export function resendDocument(
  runtime: Env,
  resendRequestId = TEST_RESEND_REQUEST_ID
): Promise<Response> {
  return worker.fetch(
    new Request("https://example.org/api/documents/doc_1/resend", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ resendRequestId })
    }),
    runtime
  );
}

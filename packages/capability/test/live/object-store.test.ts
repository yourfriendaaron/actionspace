/**
 * The S3-compatible adapter against a real store (`DATA-23`, `SEC-29`): the
 * store itself refuses an upload of another length or type (scenario 2), a
 * second upload to a written key, and a download past its lifetime
 * (scenario 1, expiry), honours the signed
 * response overrides, and refuses the app's credential on a bucket not its
 * own. compose.yaml starts the store; its header names `LIVE_S3_*`.
 */
import { describe, expect, it } from "vitest";
import { ObjectStoreError, createS3ObjectStore, newObjectKey } from "../../src/index.js";
import { objectStoreContract } from "../object-store-contract.js";
import { captureLogger } from "../../src/testing.js";
import { liveS3Config } from "./env.js";

const live = liveS3Config();
const credential = {
  endpoint: live.endpoint,
  region: live.region,
  access_key_id: live.access_key_id,
  secret_access_key: live.secret_access_key,
  logger: captureLogger(),
};

objectStoreContract("the S3-compatible adapter", (clock) => ({
  store: createS3ObjectStore({ ...credential, bucket: live.bucket, now: clock }),
  send: (url, init) => fetch(url, init),
}));

describe("the app's credential, narrowed to its bucket", () => {
  const elsewhere = createS3ObjectStore({ ...credential, bucket: live.other_bucket });

  it("is refused on another bucket, for an upload link and for the server's own requests", async () => {
    const key = newObjectKey("invoices");
    const link = await elsewhere.presignPut({ key, content_length: 1, content_type: "text/plain" });
    const put = await fetch(link.url, { method: "PUT", body: "x", headers: link.headers });
    await put.body?.cancel();
    expect(put.status).toBe(403);

    for (const attempt of [() => elsewhere.list("invoices/"), () => elsewhere.head(key), () => elsewhere.delete(key)]) {
      const error = await attempt().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ObjectStoreError);
      expect((error as ObjectStoreError).status).toBe(403);
    }
  });

  it("is refused under a wrong secret on its own bucket", async () => {
    const forged = createS3ObjectStore({ ...credential, secret_access_key: "not-the-secret", bucket: live.bucket });
    const key = newObjectKey("invoices");
    const link = await forged.presignPut({ key, content_length: 1, content_type: "text/plain" });
    const put = await fetch(link.url, { method: "PUT", body: "x", headers: link.headers });
    await put.body?.cancel();
    expect(put.status).toBe(403);
  });
});

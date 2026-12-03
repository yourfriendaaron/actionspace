/**
 * The object store port's behaviour, run over the fake in the unit tier and
 * over the S3-compatible adapter against a real store in the live tier, so the
 * fake makes the store's refusals (`DATA-23`, `SEC-29`).
 */
// real time: the live store checks a link's expiry against the wall clock, so the contract signs on it and bounds each link by it.
import { describe, expect, it } from "vitest";
import { DOWNLOAD_LINK_MAX_SECONDS, UPLOAD_LINK_MAX_SECONDS, newObjectKey } from "../src/index.js";
import type { ObjectStore } from "../src/index.js";

export interface ContractSetup {
  /** The store, signing at `clock()`. */
  store: ObjectStore;
  /** What carries a link's request to the store: `fetch` for a real store. */
  send(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * `setup(clock)` is called once; the contract moves `clock` to sign a link in
 * the past. `domain` is this run's key prefix, so runs sharing a bucket
 * never list each other's objects.
 */
export function objectStoreContract(name: string, setup: (clock: () => Date) => ContractSetup): void {
  describe(`${name}: the object store port`, () => {
    let offsetMs = 0;
    const { store, send } = setup(() => new Date(Date.now() + offsetMs));
    const domain = `t${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join("")}`;
    const pdf = new TextEncoder().encode("%PDF-1.7\n% a synthetic file\n");

    /** The store's refusal and its cause: a 403 with this error code. */
    async function refusedWith(response: Response, code: string): Promise<void> {
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(`<Code>${code}</Code>`);
    }

    async function upload(key: string, bytes: Uint8Array, type = "application/pdf"): Promise<void> {
      const link = await store.presignPut({ key, content_length: bytes.length, content_type: type });
      const response = await send(link.url, { method: "PUT", body: bytes, headers: link.headers });
      await response.body?.cancel();
      expect(response.status).toBe(200);
    }

    it("accepts a PUT of the signed length and type, and reads it back", async () => {
      const key = newObjectKey(domain);
      const link = await store.presignPut({ key, content_length: pdf.length, content_type: "application/pdf" });
      expect(link.method).toBe("PUT");
      expect(link.headers).toEqual({
        "Content-Length": String(pdf.length),
        "Content-Type": "application/pdf",
        "If-None-Match": "*",
      });
      expect(link.expires_at.getTime() - Date.now()).toBeLessThanOrEqual(UPLOAD_LINK_MAX_SECONDS * 1000);
      const response = await send(link.url, { method: "PUT", body: pdf, headers: link.headers });
      await response.body?.cancel();
      expect(response.status).toBe(200);

      expect(await store.head(key)).toMatchObject({ key, size: pdf.length });
      expect(new TextDecoder().decode((await store.readRange(key, { offset: 0, length: 8 })) ?? undefined)).toBe("%PDF-1.7");
      expect(new TextDecoder().decode((await store.readRange(key, { offset: 2, length: 3 })) ?? undefined)).toBe("DF-");
    });

    it("refuses a PUT of another length or another type (scenario 2)", async () => {
      const key = newObjectKey(domain);
      const link = await store.presignPut({ key, content_length: pdf.length, content_type: "application/pdf" });
      const longer = new Uint8Array([...pdf, 0x0a]);
      const tooLong = await send(link.url, { method: "PUT", body: longer, headers: { "Content-Type": "application/pdf", "If-None-Match": "*" } });
      await refusedWith(tooLong, "SignatureDoesNotMatch");
      const html = await send(link.url, { method: "PUT", body: pdf, headers: { "Content-Type": "text/html", "If-None-Match": "*" } });
      await refusedWith(html, "SignatureDoesNotMatch");
      expect(await store.head(key)).toBeNull();
    });

    it("refuses a second PUT to a written key, so an upload link cannot overwrite a confirmed file", async () => {
      const key = newObjectKey(domain);
      const link = await store.presignPut({ key, content_length: pdf.length, content_type: "application/pdf" });
      const first = await send(link.url, { method: "PUT", body: pdf, headers: link.headers });
      await first.body?.cancel();
      expect(first.status).toBe(200);

      // Same length and type, other bytes: what the sniff and the scan never saw.
      const swapped = new Uint8Array(pdf.length).fill(0x3c);
      const again = await send(link.url, { method: "PUT", body: swapped, headers: link.headers });
      expect(again.status).toBe(412);
      expect(await again.text()).toContain("<Code>PreconditionFailed</Code>");
      // Without the signed condition the signature no longer matches.
      const { "If-None-Match": _condition, ...unconditioned } = link.headers;
      const bare = await send(link.url, { method: "PUT", body: swapped, headers: unconditioned });
      await refusedWith(bare, "SignatureDoesNotMatch");

      expect(new TextDecoder().decode((await store.readRange(key, { offset: 0, length: 8 })) ?? undefined)).toBe("%PDF-1.7");
    });

    it("refuses a link used for another method", async () => {
      const key = newObjectKey(domain);
      const link = await store.presignPut({ key, content_length: pdf.length, content_type: "application/pdf" });
      const asGet = await send(link.url, { method: "GET" });
      await refusedWith(asGet, "SignatureDoesNotMatch");
    });

    it("refuses a download link whose signed response type was changed", async () => {
      const key = newObjectKey(domain);
      await upload(key, pdf);
      const link = await store.presignGet({ key, filename: "a.pdf", content_type: "application/pdf" });
      const altered = new URL(link.url);
      altered.searchParams.set("response-content-type", "text/html");
      await refusedWith(await send(altered.href), "SignatureDoesNotMatch");
    });

    it("serves a download as an attachment under the sender's filename and the sniffed type", async () => {
      const key = newObjectKey(domain);
      await upload(key, pdf, "application/octet-stream");
      const link = await store.presignGet({ key, filename: 'Rëport "Q3".pdf', content_type: "application/pdf" });
      expect(link.method).toBe("GET");
      expect(link.headers).toEqual({});
      expect(link.expires_at.getTime() - Date.now()).toBeLessThanOrEqual(DOWNLOAD_LINK_MAX_SECONDS * 1000);
      const response = await send(link.url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="R_port _Q3_.pdf"; filename*=UTF-8''R%C3%ABport%20%22Q3%22.pdf`,
      );
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
    });

    it("refuses a download past the link's lifetime (scenario 1, expiry)", async () => {
      const key = newObjectKey(domain);
      await upload(key, pdf);
      // Signed in the past and still inside its lifetime: served, so the refusal below is the expiry's.
      offsetMs = -(DOWNLOAD_LINK_MAX_SECONDS - 60) * 1000;
      const live = await store.presignGet({ key, filename: "a.pdf", content_type: "application/pdf" });
      offsetMs = -(DOWNLOAD_LINK_MAX_SECONDS + 60) * 1000;
      const link = await store.presignGet({ key, filename: "a.pdf", content_type: "application/pdf" });
      offsetMs = 0;
      const served = await send(live.url);
      await served.body?.cancel();
      expect(served.status).toBe(200);
      expect(link.expires_at.getTime()).toBeLessThan(Date.now());
      await refusedWith(await send(link.url), "AccessDenied");
    });

    it("lists by prefix in pages, and deletes idempotently", async () => {
      const prefix = `${domain}l`;
      const keys = [newObjectKey(prefix), newObjectKey(prefix)].sort();
      for (const key of keys) await upload(key, pdf);
      const first = await store.list(`${prefix}/`, { limit: 1 });
      expect(first.objects.map((o) => o.key)).toEqual([keys[0]]);
      expect(first.objects[0]?.size).toBe(pdf.length);
      expect(first.after).toBeDefined();
      const second = await store.list(`${prefix}/`, { limit: 1, ...(first.after === undefined ? {} : { after: first.after }) });
      expect(second.objects.map((o) => o.key)).toEqual([keys[1]]);
      expect(second.after).toBeUndefined();

      for (const key of keys) await store.delete(key);
      await store.delete(keys[0] as string);
      expect(await store.head(keys[0] as string)).toBeNull();
      expect(await store.readRange(keys[1] as string, { offset: 0, length: 1 })).toBeNull();
      expect((await store.list(`${prefix}/`)).objects).toEqual([]);
    });

    it("refuses a key the generator did not draw, and a lifetime past the ceiling, before any request", async () => {
      const derived = [`${domain}/invoice-42.pdf`, `${domain}/`, "invoices/ABCDEFGHIJKLMNOPQRSTUVWXYZ", "../etc/passwd"];
      for (const key of derived) {
        await expect(store.presignPut({ key, content_length: 1, content_type: "text/plain" })).rejects.toThrow(/newObjectKey/);
        await expect(store.presignGet({ key, filename: "a", content_type: "text/plain" })).rejects.toThrow(/newObjectKey/);
        await expect(store.head(key)).rejects.toThrow(/newObjectKey/);
        await expect(store.delete(key)).rejects.toThrow(/newObjectKey/);
      }
      const key = newObjectKey(domain);
      await expect(
        store.presignPut({ key, content_length: 1, content_type: "text/plain", expires_in_seconds: UPLOAD_LINK_MAX_SECONDS + 1 }),
      ).rejects.toThrow(/SEC-29/);
      await expect(
        store.presignGet({ key, filename: "a", content_type: "text/plain", expires_in_seconds: DOWNLOAD_LINK_MAX_SECONDS + 1 }),
      ).rejects.toThrow(/SEC-29/);
      await expect(store.list("../")).rejects.toThrow(/DATA-23/);
    });

    it("lets an app shorten a link's lifetime", async () => {
      const key = newObjectKey(domain);
      const link = await store.presignGet({ key, filename: "a", content_type: "text/plain", expires_in_seconds: 30 });
      expect(link.expires_at.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
    });
  });
}

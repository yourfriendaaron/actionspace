/** `API-09`, `ERR-02`: copied into responses, audit rows and logs, so prefixed, short and URL-safe. */
const INBOUND_CORRELATION_ID = /^cor_[A-Za-z0-9_-]{1,60}$/;

export function acceptCorrelationId(inbound: string | undefined): string | undefined {
  return inbound !== undefined && INBOUND_CORRELATION_ID.test(inbound) ? inbound : undefined;
}

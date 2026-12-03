export function fetchStatement(account: string): Promise<string[]> {
  return Promise.resolve([`${account}:1`]);
}

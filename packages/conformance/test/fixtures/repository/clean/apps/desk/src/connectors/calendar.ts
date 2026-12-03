export function fetchBusy(day: string): Promise<string[]> {
  return Promise.resolve([`${day}T09:00`]);
}

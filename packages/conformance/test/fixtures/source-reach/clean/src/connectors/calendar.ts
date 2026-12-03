export interface Busy {
  from: string;
  to: string;
}

export function fetchBusy(day: string): Promise<Busy[]> {
  return Promise.resolve([{ from: `${day}T09:00`, to: `${day}T10:00` }]);
}

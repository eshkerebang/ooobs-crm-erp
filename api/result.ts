import process from 'node:process';

type Source = 'crm' | 'erp';
type Contact = `p:${string}` | `e:${string}`;
type Decimal = { units: bigint; scale: number };
type Money = number | string;
type Crm = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  amount: Money;
  updated_at: string;
  status: string;
};
type Erp = {
  code: string;
  full_name: string;
  contacts?: { phones?: (string | null)[]; emails?: (string | null)[] } | null;
  balance: Money;
  changed: string;
};
type Page<T> = { page: number; total_pages: number; total: number; items: T[] };
type Entry = { source: Source; name: string; updated: number; money: Money; contacts: Contact[] };

function phone(value: string | null): string | undefined {
  const formatted = value?.trim() ?? '';
  if (!/^\+?[\d\s().-]+$/.test(formatted)) return;
  const digits = formatted.replace(/\D/g, '');
  if (formatted.startsWith('+') && !/^7\d{10}$/.test(digits)) return;
  const national = /^[78]\d{10}$/.test(digits) ? digits.slice(1) : digits;
  if (/^[3489]\d{9}$/.test(national)) return `+7${national}`;
}

function contacts(phones: (string | null)[], emails: (string | null)[]): Contact[] {
  const keys = new Set<Contact>();
  for (const raw of phones) {
    const value = phone(raw);
    if (value) keys.add(`p:${value}`);
  }
  for (const raw of emails) {
    const value = raw?.trim().toLowerCase();
    if (value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) keys.add(`e:${value}`);
  }
  return [...keys];
}

function decimal(value: Money): Decimal {
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!parts) throw new Error('Invalid source amount');
  const [, sign, whole, fraction = '', exponent = '0'] = parts;
  const scale = fraction.length - Number(exponent);
  if (!Number.isSafeInteger(scale) || Math.abs(scale) > 400) throw new Error('Invalid amount scale');
  const units = BigInt(`${sign}${whole}${fraction}`);
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
}

function add(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale);
  return {
    units: left.units * 10n ** BigInt(scale - left.scale) +
      right.units * 10n ** BigInt(scale - right.scale),
    scale,
  };
}

function jsonAmount({ units, scale }: Decimal) {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const fraction = scale ? digits.slice(-scale).replace(/0+$/, '') : '';
  const whole = scale ? digits.slice(0, -scale) : digits;
  return JSON.rawJSON(`${units < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`);
}

class DisjointSet {
  private parent: number[];
  private size: number[];

  constructor(length: number) {
    this.parent = Array.from({ length }, (_, index) => index);
    this.size = Array<number>(length).fill(1);
  }

  find(index: number): number {
    while (this.parent[index] !== index) {
      this.parent[index] = this.parent[this.parent[index]];
      index = this.parent[index];
    }
    return index;
  }

  union(left: number, right: number) {
    let a = this.find(left);
    let b = this.find(right);
    if (a === b) return;
    if (this.size[a] < this.size[b]) [a, b] = [b, a];
    this.parent[b] = a;
    this.size[a] += this.size[b];
  }
}

function contactIndex(entries: Entry[]): Map<Contact, number[]> {
  const index = new Map<Contact, number[]>();
  entries.forEach((entry, row) => {
    for (const key of entry.contacts) {
      const rows = index.get(key);
      if (rows) rows.push(row);
      else index.set(key, [row]);
    }
  });
  return index;
}

function contactGraph(size: number, index: Map<Contact, number[]>, excluded: Set<Contact>) {
  const graph = new DisjointSet(size);
  for (const [key, rows] of index) {
    if (excluded.has(key)) continue;
    for (const row of rows.slice(1)) graph.union(rows[0], row);
  }
  return graph;
}

function nameTokens(name: string): string[] {
  return (name.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/\([^)]*\)/g, '').match(/[\p{L}\p{N}]+/gu) ?? []).sort();
}

function sameName(left: string[], right: string[]): boolean {
  if (left.join(' ') === right.join(' ')) return true;
  if (left.length !== right.length) return false;
  // Общая часть имени и инициалы помогают распознать записи с сокращённым ФИО.
  const common = left.filter((token) => token.length > 1 && right.includes(token));
  if (common.length === 0) return false;
  const restLeft = left.filter((token) => !common.includes(token));
  const restRight = right.filter((token) => !common.includes(token));
  return restLeft.map((token) => token[0]).sort().join('') ===
    restRight.map((token) => token[0]).sort().join('') &&
    (restLeft.every((token) => token.length === 1) || restRight.every((token) => token.length === 1));
}

function serviceContacts(entries: Entry[], index: Map<Contact, number[]>): Set<Contact> {
  const excluded = new Set<Contact>();
  const names = entries.map((entry) => nameTokens(entry.name));
  for (const [candidate, rows] of index) {
    if (rows.length < 3) continue;

    // Убираем проверяемый контакт и ищем отдельно подтверждённые личности.
    const graph = contactGraph(entries.length, index, new Set([candidate]));
    const roots = new Set(rows.filter((row) => entries[row].contacts.length > 1)
      .map((row) => graph.find(row)));
    if (roots.size < 3) continue;

    const namesByRoot = new Map<number, string[][]>([...roots].map((root) => [root, []]));
    names.forEach((tokens, row) => {
      if (tokens.length) namesByRoot.get(graph.find(row))?.push(tokens);
    });
    const groups = [...namesByRoot.values()].filter((group) => group.length);
    const identities = new DisjointSet(groups.length);
    for (let a = 0; a < groups.length; a++) {
      for (let b = 0; b < a; b++) {
        if (groups[a].some((left) => groups[b].some((right) => sameName(left, right)))) {
          identities.union(a, b);
        }
      }
    }
    if (new Set(groups.map((_, row) => identities.find(row))).size >= 3) excluded.add(candidate);
  }
  return excluded;
}

export function merge(crm: Crm[], erp: Erp[]) {
  const entries: Entry[] = [
    ...crm.filter((row) => row.status !== 'spam').map((row): Entry => ({
      source: 'crm', name: row.name, updated: Date.parse(row.updated_at),
      money: row.amount, contacts: contacts([row.phone], [row.email]),
    })),
    ...erp.map((row): Entry => ({
      source: 'erp', name: row.full_name, updated: Date.parse(row.changed),
      money: row.balance, contacts: contacts(row.contacts?.phones ?? [], row.contacts?.emails ?? []),
    })),
  ].filter((entry) => entry.contacts.length);

  const index = contactIndex(entries);
  const excluded = serviceContacts(entries, index);
  const graph = contactGraph(entries.length, index, excluded);
  const groups = new Map<number, { latest: Entry; amount: Decimal; contacts: Set<Contact>; sources: Set<Source> }>();
  let retained = 0;
  entries.forEach((entry, row) => {
    const usable = entry.contacts.filter((key) => !excluded.has(key));
    if (usable.length === 0) return;
    retained++;

    if (!Number.isFinite(entry.updated)) throw new Error('Invalid source timestamp');
    const root = graph.find(row);
    const amount = decimal(entry.money);
    const group = groups.get(root);
    if (!group) {
      groups.set(root, { latest: entry, amount, contacts: new Set(usable), sources: new Set([entry.source]) });
      return;
    }
    if (entry.updated > group.latest.updated) group.latest = entry;
    group.amount = add(group.amount, amount);
    for (const key of usable) group.contacts.add(key);
    group.sources.add(entry.source);
  });

  const clients = [...groups.values()]
    .filter(({ amount }) => amount.units >= 200n * 10n ** BigInt(amount.scale))
    .map((group) => ({
      name: group.latest.name,
      phones: [...group.contacts].filter((key) => key.startsWith('p:')).map((key) => key.slice(2)).sort(),
      emails: [...group.contacts].filter((key) => key.startsWith('e:')).map((key) => key.slice(2)).sort(),
      amount: jsonAmount(group.amount),
      sources: [...group.sources].sort(),
    }));
  return {
    clients,
    stats: {
      crm_fetched: crm.length,
      erp_fetched: erp.length,
      records_dropped: crm.length + erp.length - retained,
      duplicates_merged: retained - groups.size,
      unique_clients: clients.length,
    },
  };
}

const upstream = 'https://test.ooobs.ru/api/v3';

async function load<T>(source: Source, token: string, id: (item: T) => string): Promise<T[]> {
  async function get(page: number): Promise<Page<T>> {
    const response = await fetch(`${upstream}/${source}?page=${page}`, {
      headers: { 'X-Auth-Token': token },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`${source} page ${page}: HTTP ${response.status}`);
    const result: Page<T> = JSON.parse(await response.text(), (key, value, context) =>
      (key === 'amount' || key === 'balance') && typeof value === 'number' ? context.source : value);
    if (result.page !== page || !Array.isArray(result.items)) {
      throw new Error(`${source}: invalid page ${page}`);
    }
    return result;
  }

  const first = await get(1);
  if (!Number.isSafeInteger(first.total_pages) || first.total_pages < 0 ||
      !Number.isSafeInteger(first.total) || first.total < 0) {
    throw new Error(`${source}: invalid pagination`);
  }
  const rest = await Promise.all(Array.from({ length: Math.max(0, first.total_pages - 1) },
    (_, offset) => get(offset + 2)));
  if (rest.some((page) => page.total !== first.total || page.total_pages !== first.total_pages)) {
    throw new Error(`${source}: pagination changed while fetching`);
  }
  const items = [first, ...rest].flatMap((page) => page.items);
  if (items.length !== first.total || new Set(items.map(id)).size !== items.length) {
    throw new Error(`${source}: record count or unique IDs differ from pagination`);
  }
  return items;
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    const token = process.env.OOOBS_AUTH_TOKEN;
    if (!token) return Response.json({ error: 'Server configuration error' }, { status: 500 });

    try {
      const [crm, erp] = await Promise.all([
        load<Crm>('crm', token, (row) => row.id),
        load<Erp>('erp', token, (row) => row.code),
      ]);
      return Response.json(merge(crm, erp));
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Unknown result error');
      return Response.json({ error: 'Cannot build result from upstream data' }, { status: 502 });
    }
  },
};

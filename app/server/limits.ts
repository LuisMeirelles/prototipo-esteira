// hits: instantes das ações; windowMs: a janela deste contador (a limpeza precisa respeitá-la, senão um limite
// de 15 min seria zerado depois de 2 min parado e deixaria tentar de novo sem esperar)
const buckets = new Map<string, { hits: number[]; windowMs: number }>();

/** Janela deslizante em memória. Retorna true se a ação é permitida. */
export function allow(key: string, max: number, windowMs: number): boolean {
  const t = Date.now();
  const hits = (buckets.get(key)?.hits ?? []).filter((x) => x > t - windowMs);
  if (hits.length >= max) {
    buckets.set(key, { hits, windowMs });
    return false;
  }
  hits.push(t);
  buckets.set(key, { hits, windowMs });
  return true;
}

/** Apaga contadores cujas ações já saíram da própria janela. Exportada para teste. */
export function sweep(t = Date.now()) {
  for (const [k, b] of buckets) if (!b.hits.some((x) => x > t - b.windowMs)) buckets.delete(k);
}

setInterval(sweep, 60_000).unref();

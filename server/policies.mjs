import { readdir, readFile } from 'node:fs/promises';
import { hash } from './data.mjs';

export const citationText = (items) => [...new Set(items.map((p) => p.title + ' (' + p.id + ', ' + p.version + ', ' + p.section + ')'))].join('; ');

export const concepts = {
  damage: /\b(damag\w*|broken|defect\w*|crack\w*|shatter\w*|busted|dented|smashed|faulty|dead on arrival|doesn.t work)\b/i,
  deadline: /\b(window|deadline|days?|late|claim|report|long|time limit|eligible|eligibility)\b/i,
  money: /\b(refund\w*|reimburse\w*|money back|credit|repay|paid|returnless|replacement)\b/i,
  status: /\b(reference|receipt|refund status|track|already|confirmation number|where is my refund)\b/i,
  marketplace: /\b(marketplace|third.party|seller|merchant|vendor)\b/i,
  lookup: /\b(order number|order lookup|ownership|find my order|locate|belongs|verify|which order)\b/i,
  review: /\b(human|manual|review|ticket|escalat\w*|agent)\b/i,
  exceptions: /\b(limit|exception\w*|currency|foreign|high.value|expensive|changed my mind)\b/i,
};
const stopWords = new Set('a an and are as at be by can do for from get have how i in is it me my of on or that the this to was when which who will with you your'.split(' '));
function localVector(text) {
  const vector = Array(256).fill(0);
  Object.values(concepts).forEach((pattern, index) => {
    if (pattern.test(text)) vector[index] = 4;
  });
  for (const word of new Set(text.toLowerCase().match(/[a-z]+/g))) {
    if (stopWords.has(word)) continue;
    vector[16 + parseInt(hash(word).slice(0, 4), 16) % 240] += 0.55;
  }
  if (vector.every((value) => value === 0)) vector[255] = 1;
  return vector;
}

export function embeddingProvider(env = process.env, request = fetch) {
  if ((env.LOOPP_EMBEDDINGS || 'local') === 'local') {
    return { id: 'local-concepts-v1', threshold: 0.41, embed: async (texts) => texts.map(localVector) };
  }
  if (env.LOOPP_EMBEDDINGS !== 'openai' || !env.OPENAI_API_KEY) throw new Error('Embedding provider configuration is incomplete');
  const model = env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
  const threshold = Number(env.LOOPP_EMBEDDING_THRESHOLD || 0.60);
  if (!(threshold > 0 && threshold <= 1)) throw new Error('Invalid embedding threshold');
  return {
    id: 'openai:' + model, threshold,
    async embed(texts, signal) {
      const response = await request('https://api.openai.com/v1/embeddings', {
        method: 'POST', signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
        headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: texts, encoding_format: 'float' }),
      });
      if (!response.ok) throw new Error('Embedding provider HTTP ' + response.status);
      const result = (await response.json()).data?.sort((a, b) => a.index - b.index);
      if (result?.length !== texts.length || result.some(({ embedding }, index) =>
        result[index].index !== index || !embedding?.length || embedding.length !== result[0].embedding.length ||
        embedding.some((value) => !Number.isFinite(value)))) throw new Error('Invalid embedding response');
      return result.map(({ embedding }) => embedding);
    },
  };
}

export function chunkMarkdown(markdown) {
  const chunks = [];
  const sections = new Map();
  let heading = 'Overview';
  let paragraphs = [];
  function flush() {
    if (!paragraphs.length) return;
    const slug = heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
    const occurrence = (sections.get(slug) || 0) + 1;
    sections.set(slug, occurrence);
    let batch = [];
    let words = 0;
    function add() {
      const suffix = chunks.filter((chunk) => chunk.slug === slug && chunk.occurrence === occurrence).length + 1;
      const sectionId = [slug, occurrence, suffix].join('-');
      const text = heading + '\n\n' + batch.join('\n\n');
      chunks.push({ slug, occurrence, sectionId, text, contentHash: hash(text) });
      batch = [];
      words = 0;
    }
    for (const paragraph of paragraphs.join('\n').trim().split(/\n\s*\n/).filter(Boolean)) {
      const size = paragraph.split(/\s+/).length;
      if (batch.length && words + size > 280) add();
      batch.push(paragraph);
      words += size;
    }
    if (batch.length) add();
    paragraphs = [];
  }
  let fence;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence ? undefined : marker;
      paragraphs.push(line);
      continue;
    }
    const next = !fence && line.match(/^#{1,6}\s+(.+?)\s*#*$/)?.[1];
    if (!next) {
      paragraphs.push(line);
      continue;
    }
    flush();
    heading = next;
  }
  flush();
  return chunks.map(({ sectionId, text, contentHash }) => ({ sectionId, text, contentHash }));
}

export async function readPolicies(dir = new URL('../fixtures/policies/', import.meta.url)) {
  return Promise.all((await readdir(dir)).filter((name) => name.endsWith('.md')).sort().map(async (file) => {
    const source = (await readFile(new URL(file, dir), 'utf8')).replace(/\r\n/g, '\n').trim();
    const metadata = source.match(/^<!-- (.+) -->\n/);
    if (!metadata) throw new Error('Missing policy metadata in ' + file);
    const policy = JSON.parse(metadata[1]);
    const body = source.slice(metadata[0].length);
    const chunks = chunkMarkdown(body);
    if (!policy.id || !policy.version || !policy.title || !policy.topic ||
        !policy.tiers?.length || !policy.sellers?.length || typeof policy.active !== 'boolean' || !chunks.length) {
      throw new Error('Incomplete policy ' + file);
    }
    return { ...policy, contentHash: hash(source), chunks };
  }));
}

export async function ingest(db, embedding, policies) {
  policies ??= await readPolicies();
  if (!policies.length) throw new Error('Policy corpus is empty');
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(914011)');
    const indexed = (await tx.query('SELECT * FROM policy_chunks')).rows;
    const existing = new Map(indexed.map((row) => [[row.policy_id, row.version, row.section_id].join('/'), row]));
    const keep = new Set();
    const changed = [];
    const current = new Set();
    for (const policy of policies) {
      const { id, version, title, topic, tiers, sellers, sellerId, active, rules, contentHash, chunks } = policy;
      const key = [id, version].join('/');
      if (current.has(key)) throw new Error('Duplicate policy version ' + key);
      current.add(key);
      await tx.query('INSERT INTO policies VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ' +
        'ON CONFLICT (id,version) DO UPDATE SET active=excluded.active, title=excluded.title, topic=excluded.topic,' +
        'tiers=excluded.tiers, sellers=excluded.sellers, seller_id=excluded.seller_id, rules=excluded.rules,content_hash=excluded.content_hash',
      [id, version, title, topic, tiers, sellers, sellerId ?? null, active, JSON.stringify(rules), contentHash]);
      if (!active) continue;
      for (const chunk of chunks) {
        const chunkKey = [id, version, chunk.sectionId].join('/');
        const row = existing.get(chunkKey);
        keep.add(chunkKey);
        const embeddingText = title + '\n' + chunk.text;
        const contentHash = hash(embeddingText);
        if (row?.content_hash !== contentHash || row.embedding_model !== embedding.id) {
          changed.push({ ...chunk, id, version, embeddingText, contentHash });
        }
      }
    }
    if (changed.length) {
      const vectors = await embedding.embed(changed.map((chunk) => chunk.embeddingText));
      for (const [index, chunk] of changed.entries()) {
        await tx.query('INSERT INTO policy_chunks VALUES ($1,$2,$3,$4,$5,$6,$7::vector) ' +
          'ON CONFLICT (policy_id,version,section_id) DO UPDATE SET text=excluded.text,content_hash=excluded.content_hash,' +
          'embedding_model=excluded.embedding_model,embedding=excluded.embedding',
        [chunk.id, chunk.version, chunk.sectionId, chunk.text, chunk.contentHash, embedding.id, JSON.stringify(vectors[index])]);
      }
    }
    for (const [key, row] of existing) {
      if (!keep.has(key)) await tx.query('DELETE FROM policy_chunks WHERE policy_id=$1 AND version=$2 AND section_id=$3',
        [row.policy_id, row.version, row.section_id]);
    }
    const documents = (await tx.query('SELECT id, version FROM policies WHERE active')).rows;
    for (const { id, version } of documents) {
      if (!current.has([id, version].join('/'))) await tx.query('UPDATE policies SET active=false WHERE id=$1 AND version=$2', [id, version]);
    }
    return { policies: policies.length, chunks: keep.size, updatedChunks: changed.length };
  });
}

function cite(row) {
  return {
    id: row.id, version: row.version, section: row.section_id, title: row.title, topic: row.topic,
    tiers: row.tiers, sellers: row.sellers, sellerId: row.seller_id, rules: row.rules,
    policyHash: row.content_hash, text: row.text, score: Number(row.score.toFixed(4)),
  };
}

const scope = 'p.active AND $3=ANY(p.tiers) AND $4=ANY(p.sellers) AND (p.seller_id IS NULL OR p.seller_id=$5)';
export async function searchPolicies(db, embedding, { query, tier, sellerType, sellerId, purpose }, signal) {
  const [vector] = await embedding.embed([query], signal);
  const { rows } = await db.query(
    'SELECT p.*, c.section_id, c.text, 1-(c.embedding <=> $1::vector) AS score ' +
    'FROM policy_chunks c JOIN policies p ON (p.id,p.version)=(c.policy_id,c.version) ' +
    'WHERE c.embedding_model=$2 AND ' + scope + ' ORDER BY score DESC,p.id,p.version,c.section_id',
    [JSON.stringify(vector), embedding.id, tier, sellerType, sellerId]);
  const candidates = rows.slice(0, 5).map(cite);
  if (purpose !== 'damage') {
    return { decision: candidates.some((item) => item.score >= embedding.threshold) ? 'matched' : 'irrelevant', candidates, evidence: [] };
  }
  const topics = sellerType === 'direct' ? ['damage-window', 'damage-refund'] : ['seller-damage'];
  const eligible = rows.filter((row) => topics.includes(row.topic) && (sellerType === 'direct' || row.seller_id === sellerId));
  const evidence = [];
  for (const topic of topics) {
    const clauses = eligible.filter((row) => row.topic === topic);
    const versions = new Set(clauses.map((row) => row.id + '/' + row.version));
    if (versions.size > 1) return { decision: 'conflict', candidates, evidence: clauses.map(cite) };
    if (clauses.length) evidence.push(cite(clauses[0]));
  }
  const match = [...candidates, ...evidence].some((item) => item.score >= embedding.threshold);
  if (!match) return { decision: 'irrelevant', candidates, evidence };
  if (evidence.length !== topics.length) return { decision: 'incomplete', candidates, evidence };
  if (sellerType !== 'direct') return { decision: 'seller-review', candidates, evidence };
  if (evidence.some((item) => item.score < embedding.threshold)) return { decision: 'low-confidence', candidates, evidence };
  return { decision: 'supported', candidates, evidence };
}

export function damageEligibility(result, order, date) {
  if (result.decision !== 'supported') return { decision: 'review', reason: result.decision };
  const [window, refund] = result.evidence;
  const days = window.rules.windowDays;
  const { maxCents, currency, reason } = refund.rules;
  const age = (Date.parse(date) - Date.parse(order.delivered_on)) / 86_400_000;
  if (window.topic !== 'damage-window' || refund.topic !== 'damage-refund' ||
      !Number.isSafeInteger(days) || days < 0 || !Number.isSafeInteger(maxCents) || maxCents <= 0 ||
      currency !== 'USD' || reason !== 'damage' || !Number.isInteger(age) || age < 0) {
    return { decision: 'review', reason: 'invalid-evidence' };
  }
  if (age > days) return { decision: 'decline', days };
  if (order.currency !== currency || order.paid_cents > maxCents) return { decision: 'review', reason: 'outside-auto-refund-limit' };
  return { decision: 'quote', days };
}

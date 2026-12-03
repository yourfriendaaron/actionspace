// SECURITY: the search read path's permission check, `contracts/security.md` "Security-sensitive paths".
/**
 * The read side of an app's search table: ranked search entries, each
 * returned only to a caller whose scopes and live relationships admit it
 * (`AUTHZ-02`, `AUTHZ-06`, `AUTHZ-10`, `DATA-01`).
 *
 * One statement on the unit's handle, as the search domain's runtime role,
 * over the two read views the migration creates for it.
 * The permission is part of every read of the search table inside it, never a
 * filter over candidates: an entry is read only when its resource type is one
 * the caller holds the read scope for and, where visibility is active for the
 * type, a relationship row links the effective principal to the entry's
 * governing resource, or the caller holds the bypass (`AUTHZ-13`). The
 * relationship rows are the domain's own, read in the same snapshot
 * (`AUTHZ-11`), so no permission is held on an entry and a removed row hides
 * its entries on the next call. A soft-deleted entry is read by nothing here,
 * by text or by shared key.
 *
 * Each ranking leg orders permitted entries and keeps its best
 * `SEARCH_CANDIDATE_CEILING` records, a record standing as its best chunk. A
 * leg that matches some entries and scores them (the keyword leg) has its
 * newest `SCORED_CANDIDATE_CUT` permitted matches read, and the newest as many
 * of each of its strong matches, the permission in the same SELECT as the
 * order and the limit; only those are scored, and the best records of them
 * kept by a bounded sort. A leg that orders every entry it can
 * (the vector leg) has the permitted entries read nearest first, the
 * permission in the same SELECT as the order and the limit, so the limit
 * counts permitted entries alone and an index can answer the order; where an
 * index walk comes back short, the same statement reads the permitted entries
 * exactly, the permission again in that SELECT. The legs
 * are fused by rank position, each at its weight, so a leg's scores never
 * meet another leg's. The order is: a record carrying one of the shared keys asked for;
 * then the record's tier, the highest a scoring leg gives it (`ScoredLegSql.tier`);
 * then the fused rank, decayed by the record's age; then the record's
 * resource type and row id. It is a function of the rows alone, so the same
 * call over the same rows returns the same order. The page is cut from the
 * first `SEARCH_CANDIDATE_CEILING` records of that order, and `more` says
 * whether another lies inside it. No total is counted (`API-10`).
 *
 * Every table and column name is checked as an identifier before it is
 * interpolated, and every value is bound (`SEC-06`).
 */

import { DEFAULT_PAGE_SIZE, SHARED_KEY_MATCH } from "@yourfriendaaron/capability";
import type {
  DataClass,
  EmbeddingDistance,
  KeywordScorer,
  OrderedLegSql,
  RankingLeg,
  RankingLegSql,
  SearchCaller,
  SearchInput,
  SearchItem,
  SearchPage,
  SearchPort,
  SearchReadableType,
  SearchRelationship,
  SearchSubjectType,
  SharedKey,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { keysOf, MAX_EMBEDDING_WIDTH, vectorIndexKind } from "./search.js";
import type { VectorIndexKind } from "./search.js";
import { SEARCH_TABLES } from "./types.js";
import type { Queryable, SearchTables } from "./types.js";
import { pgOneTransaction } from "./unit-of-work.js";

export { SHARED_KEY_MATCH } from "@yourfriendaaron/capability";
export type {
  EmbeddingDistance,
  OrderedLegSql,
  RankingLeg,
  RankingLegInput,
  RankingLegSql,
  SearchCaller,
  SearchEmbedding,
  SearchInput,
  SearchItem,
  SearchPage,
  SearchReadableType,
  SearchVisibility,
} from "@yourfriendaaron/capability";

/** The most records one call ranks: each leg keeps this many, and the fused order is cut at it. */
export const SEARCH_CANDIDATE_CEILING = 200;

/**
 * The most permitted matches a scoring leg's read hands up to be scored, per
 * permission branch and per cut, newest first. Where a leg matches no more
 * entries than this its order is exact. Where it matches more, as a word
 * common to most cards does, an older match is scored only when it is one of
 * the newest of one of the leg's strong matches (`ScoredLegSql.strong`); the
 * recency in the fused order already favours the newer of equal matches.
 */
export const SCORED_CANDIDATE_CUT = 2000;

/**
 * A scoring leg's SQL as this port reads it. `strong` names Boolean
 * expressions over the entry, each a kind of match the leg can score above
 * any match outside it whatever its age (the keyword leg's title matches): the
 * port reads the newest `SCORED_CANDIDATE_CUT` matches of each beside the
 * newest of all, so an older strong match is not lost to newer weak ones.
 */
export interface ScoredLegSql extends RankingLegSql {
  strong?: readonly string[];
  /**
   * An integer expression over the entry, higher first: a record's tier is
   * the highest any leg gives it, and the order reads it before the fused
   * rank, so among the candidates the cuts read no age lifts a record over
   * one of a higher tier. Without it, or where it is NULL, a leg's entries
   * stand at tier 0, as every ordered leg's do. The keyword leg puts the
   * typed text's title matches above matches in the card alone
   * (`KEYWORD_TIER`).
   */
  tier?: string;
}

/**
 * The age at which a record's fused rank is halved, unless the app sets
 * another. With one leg a record's place is its position times two to the
 * power of its age in half-lives, so a leg's best match stays first until the
 * next is a whole half-life newer, and a match further down gives way sooner
 * (the tenth to the eleventh at a seventh of a half-life). Five years holds a
 * firm's own record above people and sites recorded four years after it (the
 * golden set's ordering cases); among matches of equal score age alone
 * decides, whatever the half-life.
 */
export const DEFAULT_RECENCY_HALF_LIFE_DAYS = 1825;

/**
 * A leg's position `p` adds `weight / (rank constant + p)` to a record's
 * fused rank. Zero, so first place counts twice second: any larger constant
 * flattens the positions until a few days of age outweigh a better match.
 */
export const DEFAULT_RANK_CONSTANT = 0;

/**
 * What a position in the vector leg counts for beside the same position in
 * the keyword leg, unless the app sets another. A twentieth, so the vector
 * leg orders what the keyword leg is silent on and breaks its ties inside a
 * tier, and never lifts a record over a higher tier. Within a tier it does
 * not overturn the keyword leg's first place: the keyword leg's best match stays ahead of
 * a record that is second there and first in the vector leg until that
 * record's age makes up a factor of `1 / (1/2 + weight)`, 4.3 years at the
 * default half-life against the 5 years of the keyword leg alone, wherever
 * the vector leg places the best match. A card that names a firm lies nearer
 * the firm's name than the firm's own longer card, so at a larger weight the
 * people of a firm take first place from the firm for its name.
 */
export const DEFAULT_VECTOR_LEG_WEIGHT = 0.05;

export interface KeywordLegOptions {
  /** The configuration the keyword vector was built with. Default `"simple"`. */
  textSearchConfig?: string;
  /** The schema `pg_trgm` is installed in. Default `"public"`. */
  trigramSchema?: string;
}

/**
 * The keyword leg's tiers, highest first: the title is the text typed; the
 * title starts with it, or one of its words does; the title holds it or every
 * word of it; the card holds every word; the title only lies near the text as
 * typed, where an ordered leg's records, a key-only record and an untiered
 * leg's records also stand, so every word typed outranks a likeness and the
 * fused rank orders a likeness among the others.
 */
export const KEYWORD_TIER = Object.freeze({ exact: 4, start: 3, title: 2, card: 1, near: 0 });

/**
 * The shortest run of letters or digits a text needs before the keyword leg
 * matches it inside a title: the trigram index answers a pattern holding
 * one, and a pattern holding none reads every entry.
 */
export const TITLE_SUBSTRING_MIN_LENGTH = 3;

/**
 * A letter or an ASCII digit: a character `pg_trgm` takes into a trigram under every UTF-8 character type
 * of glibc, ICU and PostgreSQL's builtin provider. A number sign such as `²` or `①` is in none, and the
 * builtin provider's `C.UTF-8` counts no digit past `9`; text made of those alone holds no trigram, and
 * a trigram read of it reads every entry. Under a `C` or `POSIX` character type no letter past ASCII is
 * one either: the search table needs a UTF-8 character type.
 */
const TRIGRAM_CHARACTER = /[\p{L}0-9]/u;

/** A letter or a digit of any script: a typed word holding neither gives the text search parser no lexeme. */
const LEXEME_CHARACTER = /[\p{L}\p{N}]/u;

/** A run of `TITLE_SUBSTRING_MIN_LENGTH` letters or digits, the least a title pattern's index read needs. */
const TRIGRAM_RUN = new RegExp(`${TRIGRAM_CHARACTER.source}{${TITLE_SUBSTRING_MIN_LENGTH}}`, "u");

/** The most words of the text whose every one the title must hold, each of `TITLE_SUBSTRING_MIN_LENGTH` or more. */
const TITLE_WORDS_MAX = 5;

/** The text as a LIKE operand matching itself alone: backslash, `%` and `_` escaped. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * The text of a `to_tsquery` for a fragment still being typed: every word
 * but the last as a whole word, and the last as the start of one (`:*`).
 * Each word is a quoted operand, its quotes and backslashes doubled, so
 * nothing typed is read as an operator; the port binds the result like any
 * value. `undefined` for text holding no letter and no digit.
 */
export function prefixQueryText(text: string): string | undefined {
  const words = text.split(/\s+/u).filter((word) => LEXEME_CHARACTER.test(word));
  if (words.length === 0) return undefined;
  const operands = words.map((word) => `'${word.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`);
  return `${operands.join(" & ")}:*`;
}

/**
 * The keyword leg, the built-in binding of the keyword-scorer port. A record
 * matches by the full-text match of its keyword vector, or by its title: the
 * title holds the text, or every word of it, typed as a substring holding a
 * run of three letters or digits; or the title, or a run of its words, lies near the text
 * as typed (`pg_trgm`'s similarity and word similarity at their thresholds).
 * Every one of these the search table's own indexes answer. Text with nothing
 * in it ranks nothing.
 *
 * The score ranks matches by tier (`KEYWORD_TIER`) and inside a tier by the
 * title: the exact title 1000, a title starting with the text 100, a word of
 * it starting with the text 50, the text anywhere in it 10, every word of it
 * 10, nearness up to 50, the text's words in it 5; the full-text rank,
 * normalised under 1, orders what is left equal and the card-only matches.
 *
 * On a typing-ahead call the full-text match is `prefixQueryText`'s: the
 * last word typed matches every word it starts, which the keyword vector's
 * GIN index answers as a partial match, and the title matches stand as they
 * do for any search.
 */
export function keywordLeg(options: KeywordLegOptions = {}): KeywordScorer {
  const config = assertIdentifier(options.textSearchConfig ?? "simple", "text search configuration");
  const trigram = assertIdentifier(options.trigramSchema ?? "public", "trigram schema");
  return {
    name: "keyword",
    reasons: ["keyword", "trigram"],
    rank({ text, entry, bind, typing_ahead }) {
      const wanted = text.trim();
      // Text with no letter or digit holds no lexeme and no trigram: it ranks nothing, and no index read is spent on it.
      if (!LEXEME_CHARACTER.test(wanted)) return undefined;
      // Text with no letter or ASCII digit holds no trigram: it matches by its words alone, and no trigram read reads every entry.
      const trigrams = TRIGRAM_CHARACTER.test(wanted);
      const prefix = typing_ahead === true ? prefixQueryText(wanted) : undefined;
      if (typing_ahead === true && prefix === undefined) return undefined;
      const alias = assertIdentifier(entry, "entry alias");
      const title = `${alias}.title`;
      const value = `${bind(wanted)}::text`;
      const query =
        prefix === undefined
          ? `websearch_to_tsquery('${config}'::regconfig, ${value})`
          : `to_tsquery('${config}'::regconfig, ${bind(prefix)}::text)`;
      const full = `${alias}.keyword_vector @@ ${query}`;
      const titleWords = `ts_filter(${alias}.keyword_vector, '{a}') @@ ${query}`;
      // The server has the last word on what a trigram is: its character tables can be older than this
      // process's, or not UTF-8 at all. Each trigram arm is guarded by the server's own reading of the bound
      // text, which the planner folds against the bound value, so text it finds no trigram in drops the arm
      // before any index read. The patterns' guard is a run of three of the database's alphanumerics,
      // the characters pg_trgm takes.
      const hasTrigram = `cardinality(${trigram}.show_trgm(${value})) > 0`;
      const hasRun = (operand: string) => `${operand} ~ '[[:alnum:]]{${TITLE_SUBSTRING_MIN_LENGTH}}'`;
      const near = trigrams ? `(${hasTrigram} AND ${title} OPERATOR(${trigram}.%) ${value})` : "false";
      const nearWords = trigrams ? `(${hasTrigram} AND ${value} OPERATOR(${trigram}.<%) ${title})` : "false";
      const nearness = !trigrams ? "0" : `greatest(${trigram}.similarity(${title}, ${value}), ${trigram}.word_similarity(${value}, ${title}))`;

      const literal = likeLiteral(wanted);
      const long = TRIGRAM_RUN.test(wanted);
      const holds = long ? `(${hasRun(value)} AND ${title} ILIKE ${bind(`%${literal}%`)}::text)` : "false";
      const starts = long ? `(${hasRun(value)} AND ${title} ILIKE ${bind(`${literal}%`)}::text)` : "false";
      const wordStarts = long ? `(${hasRun(value)} AND ${title} ILIKE ${bind(`% ${literal}%`)}::text)` : "false";
      const words = [...new Set(wanted.split(/\s+/u).filter((word) => TRIGRAM_RUN.test(word)))].slice(0, TITLE_WORDS_MAX);
      const holdsEvery =
        words.length > 1 ? `(${words.map((word) => `(${hasRun(`${bind(word)}::text`)} AND ${title} ILIKE ${bind(`%${likeLiteral(word)}%`)}::text)`).join(" AND ")})` : "false";
      const exact = `lower(btrim(${title})) = lower(${value})`;
      const inTitle = `(${holds} OR ${holdsEvery} OR ${near} OR ${nearWords})`;

      const sql: ScoredLegSql = {
        match: `(${full} OR ${inTitle})`,
        score: `(CASE WHEN ${exact} THEN 1000 ELSE 0 END
          + CASE WHEN ${starts} THEN 100 ELSE 0 END
          + CASE WHEN ${wordStarts} THEN 50 ELSE 0 END
          + CASE WHEN ${holds} THEN 10 ELSE 0 END
          + CASE WHEN ${holdsEvery} THEN 10 ELSE 0 END
          + CASE WHEN ${near} OR ${nearWords} THEN floor(${nearness} * 50) ELSE 0 END
          + CASE WHEN ${titleWords} THEN 5 ELSE 0 END
          + ts_rank(${alias}.keyword_vector, ${query}, 32))`,
        reason: `CASE WHEN ${full} OR ${holds} OR ${holdsEvery} THEN 'keyword' ELSE 'trigram' END`,
        tier: `CASE WHEN ${exact} THEN ${KEYWORD_TIER.exact}
          WHEN ${starts} OR ${wordStarts} THEN ${KEYWORD_TIER.start}
          WHEN ${titleWords} OR ${holds} OR ${holdsEvery} THEN ${KEYWORD_TIER.title}
          WHEN ${full} THEN ${KEYWORD_TIER.card}
          ELSE ${KEYWORD_TIER.near} END`,
        // A match in the title, by its words, by the text inside it or typed inexactly, outscores a match in the card alone.
        strong: [titleWords, inTitle],
      };
      return sql;
    },
  };
}

/** pgvector's operator for each distance; each orders nearest first. */
const DISTANCE_OPERATOR: Readonly<Record<EmbeddingDistance, string>> = {
  cosine: "<=>",
  l2: "<->",
  inner_product: "<#>",
};

/**
 * What the vector leg writes for its transaction before it reads, so the
 * index scan goes on past entries the caller may not see until the page is
 * full: the scan resumes where it stopped, reads up to 100,000 entries, and
 * may hold eight times `work_mem`. `hnsw.ef_search` stays at its default. A
 * role that is no superuser may set all three. A full-precision and a
 * half-precision index are walked with these.
 */
export const VECTOR_SCAN_SETTINGS: Readonly<Record<string, string>> = Object.freeze({
  "hnsw.iterative_scan": "relaxed_order",
  "hnsw.max_scan_tuples": "100000",
  "hnsw.scan_mem_multiplier": "8",
});

/** How many candidates a walk of a binary index keeps per branch by default: ten times the leg's ceiling. */
export const DEFAULT_BINARY_CANDIDATES = 10 * SEARCH_CANDIDATE_CEILING;

/** The most candidates a walk of a binary index may keep per branch. */
export const MAX_BINARY_CANDIDATES = 10_000;

/** pgvector's ceiling for `hnsw.ef_search`. */
const MAX_EF_SEARCH = 1000;

/**
 * The scan settings for a kind of vector index. A binary index's walk keeps
 * `candidates` entries, so its search list starts that long, up to pgvector's
 * ceiling of 1,000, and the iterative scan goes on from there; the other
 * kinds keep `VECTOR_SCAN_SETTINGS`.
 */
export function vectorScanSettings(index: VectorIndexKind, candidates = DEFAULT_BINARY_CANDIDATES): Readonly<Record<string, string>> {
  if (index !== "binary") return VECTOR_SCAN_SETTINGS;
  return Object.freeze({ ...VECTOR_SCAN_SETTINGS, "hnsw.ef_search": String(Math.min(candidates, MAX_EF_SEARCH)) });
}

/**
 * An ordered leg whose index answers an order near its distance but not the
 * same: the walk orders by `order` alone and keeps `candidates` entries, and
 * the distance, which the ceiling and the fused rank read, orders those. The
 * exact read of a short walk orders by the distance, as for any ordered leg.
 */
export interface ReRankedLegSql extends OrderedLegSql {
  /** Numeric, lower first: the expression the leg's index orders by. */
  order: string;
  /** How many entries a branch's walk keeps, from `SEARCH_CANDIDATE_CEILING` to `MAX_BINARY_CANDIDATES`. */
  candidates: number;
}

export interface VectorLegOptions {
  /** The bound embedder's model: the leg reads entries embedded by it and no other. */
  model_id: string;
  /** The bound embedder's width, which the search migration was rendered with. */
  width: number;
  /** The bound embedder's distance, which the search migration was rendered with. Default `"cosine"`. */
  distance?: EmbeddingDistance;
  /** The schema `vector` is installed in. Default `"public"`. */
  vectorSchema?: string;
  /**
   * The kind of vector index the search migration was rendered with:
   * `"full"` (default), `"half"` or `"binary"`. The leg orders by the
   * index's own expression, so the planner can walk it.
   */
  vectorIndex?: VectorIndexKind;
  /**
   * With a binary index: how many entries each branch's walk keeps for the
   * full-precision re-rank. Default `DEFAULT_BINARY_CANDIDATES`. An app sets
   * it from its golden set and the recall it measures.
   */
  candidates?: number;
  /** What a position in this leg counts for beside the keyword leg's. Default `DEFAULT_VECTOR_LEG_WEIGHT`. */
  weight?: number;
  /**
   * The furthest an entry may lie from the text and still be a candidate, in
   * the embedder's distance. Without it every embedded entry the caller may
   * see is a candidate of every search, the unrelated ones last. The figure
   * belongs to the model: an app sets it from its golden set.
   */
  maxDistance?: number;
}

/**
 * The vector leg: the live entries the caller may see that carry an embedding
 * of the bound model, nearest the text's embedding first. `vectorLeg(embedder)`
 * binds it to an embedder. It ranks nothing on a call that carries no
 * embedding, so search then answers from its other legs.
 *
 * Where the planner walks the index and several hundred entries the caller
 * may not see hold one identical vector nearer the text than the caller's
 * own, the walk ends among them whatever the settings: pgvector's index links
 * such entries only to each other. A walk that comes back with fewer entries
 * than the limit and than the caller's permitted entries is followed, in the
 * same statement, by an exact read of the permitted entries, so the page is
 * full and in order on every plan; a walk that comes back full costs no
 * second read.
 *
 * Entries of another model are passed over by a filter on the scan, not by an
 * index of their own: one index holds every model's vectors, a model change
 * of the same width needs no migration, and during it the scan reads on past
 * the other model's entries inside `VECTOR_SCAN_SETTINGS`' bounds.
 *
 * With a half-precision index the walk orders by the embedding cast to half
 * precision, the index's own expression. With a binary index it orders by
 * Hamming distance between sign bits and keeps `candidates` entries. Either
 * way the permission is in the walk's SELECT, the entries it keeps are ordered
 * by full-precision distance, and that distance is the one reported and held
 * to `maxDistance`; the exact read of a short walk is full precision.
 */
export function vectorLeg(options: VectorLegOptions): RankingLeg {
  const model = name(options.model_id, "vector leg model id");
  const width = integer(options.width, "vector leg width", 1, MAX_EMBEDDING_WIDTH);
  const distance = options.distance ?? "cosine";
  if (!Object.hasOwn(DISTANCE_OPERATOR, distance)) {
    throw new Error(`runtime-pg: the distance "${String(distance)}" is not cosine, l2 or inner_product.`);
  }
  const schema = assertIdentifier(options.vectorSchema ?? "public", "vector schema");
  const index = vectorIndexKind(options.vectorIndex);
  if (options.candidates !== undefined && index !== "binary") {
    throw new Error("runtime-pg: the vector leg's candidates apply to a binary index alone.");
  }
  const candidates =
    index === "binary"
      ? integer(options.candidates ?? DEFAULT_BINARY_CANDIDATES, "vector leg candidates", SEARCH_CANDIDATE_CEILING, MAX_BINARY_CANDIDATES)
      : SEARCH_CANDIDATE_CEILING;
  const settings = vectorScanSettings(index, candidates);
  const weight = options.weight ?? DEFAULT_VECTOR_LEG_WEIGHT;
  const maxDistance = options.maxDistance;
  if (maxDistance !== undefined && (typeof maxDistance !== "number" || !Number.isFinite(maxDistance))) {
    throw new Error(`runtime-pg: the vector leg's furthest distance "${String(maxDistance)}" is not a number.`);
  }
  return {
    name: "vector",
    reasons: ["meaning"],
    embedding: { model_id: model, width },
    weight,
    rank({ entry, bind, embedding }) {
      if (embedding === undefined) return undefined;
      if (embedding.model_id !== model) {
        throw new Error(`runtime-pg: the vector leg reads "${model}" and was handed an embedding of "${String(embedding.model_id)}".`);
      }
      const vector = embedding.vector;
      if (!Array.isArray(vector) || vector.length !== width || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error(`runtime-pg: the vector leg takes ${width} finite numbers.`);
      }
      const alias = assertIdentifier(entry, "entry alias");
      // One placeholder, which the distance and the order of every kind of index read.
      const asked = `${bind(`[${vector.join(",")}]`)}::${schema}.vector`;
      const operator = `OPERATOR(${schema}.${DISTANCE_OPERATOR[distance]})`;
      const sql: OrderedLegSql = {
        among: `${alias}.embedding IS NOT NULL AND ${alias}.model_id = ${bind(model)}::text`,
        distance: `${alias}.embedding ${operator} ${asked}`,
        reason: "'meaning'",
        ...(maxDistance === undefined ? {} : { ceiling: `${bind(maxDistance)}::float8` }),
        settings,
      };
      // The index's own expression, written as the search migration writes it, so the planner matches the two.
      if (index === "half") {
        const half = `${schema}.halfvec(${width})`;
        return { ...sql, order: `(${alias}.embedding::${half}) ${operator} (${asked})::${half}`, candidates } satisfies ReRankedLegSql;
      }
      if (index === "binary") {
        const bits = (value: string): string => `${schema}.binary_quantize(${value})::bit(${width})`;
        return { ...sql, order: `${bits(`${alias}.embedding`)} OPERATOR(${schema}.<~>) ${bits(asked)}`, candidates } satisfies ReRankedLegSql;
      }
      return sql;
    },
  };
}

export interface PgSearchConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `SEARCH_TABLES`; `searchTables(schema)` for another schema. */
  tables?: SearchTables;
  /**
   * The ranking legs, fused in this order. Default the keyword leg alone.
   *
   * A leg's SQL fragments are app-authored SQL, interpolated verbatim into
   * the search statement. This port checks every name it interpolates itself
   * as an identifier and binds every value, but a fragment a leg's `rank`
   * returns is trusted as it stands: never build one from caller input. The
   * built-in legs bind the search text, a typed-ahead prefix and an
   * embedding's numbers; an app's own leg binds everything the caller handed
   * it the same way.
   */
  legs?: readonly RankingLeg[];
  /** Default `DEFAULT_RECENCY_HALF_LIFE_DAYS`. */
  recencyHalfLifeDays?: number;
  /** Default `DEFAULT_RANK_CONSTANT`. */
  rankConstant?: number;
}

/**
 * The search port over PostgreSQL. `search` runs on the caller's unit, which
 * the search domain's runtime role holds; `page_size` is from 1 to
 * `SEARCH_CANDIDATE_CEILING`.
 */
export type PgSearch = SearchPort;

/** One relation's names, each checked. `columns` is what the search role reads of the table. */
export interface CheckedRelationship {
  table: string;
  resource: string;
  subject: string;
  subjectType: SearchSubjectType;
  where: readonly (readonly [string, readonly string[]])[];
  revoked: string | undefined;
  columns: readonly string[];
}

/** Whether a `sub` can be a value of each subject type. PostgreSQL raises on one that cannot, so it is never sent. */
const SUBJECT_FITS: Readonly<Record<SearchSubjectType, (sub: string) => boolean>> = {
  text: () => true,
  uuid: (sub) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub),
  bigint: (sub) => /^-?[0-9]{1,18}$/.test(sub),
};

export function checkRelationship(source: SearchRelationship): CheckedRelationship {
  const table = assertTableName(source.table, "relationship table");
  const resource = assertIdentifier(source.resource_column, `${table} resource column`);
  const subject = assertIdentifier(source.subject_column, `${table} subject column`);
  const subjectType = source.subject_type ?? "text";
  if (!Object.hasOwn(SUBJECT_FITS, subjectType)) {
    throw new Error(`runtime-pg: the subject type "${String(subjectType)}" of ${table} is not text, uuid or bigint.`);
  }
  const where = Object.entries(source.where ?? {}).map(([column, values]): [string, readonly string[]] => {
    const name = assertIdentifier(column, `${table} filter column`);
    if (!Array.isArray(values) || values.length === 0 || !values.every((value) => typeof value === "string")) {
      throw new Error(`runtime-pg: the filter on ${table}.${name} must name at least one string value.`);
    }
    return [name, values];
  });
  const revoked =
    source.revoked_column === undefined ? undefined : assertIdentifier(source.revoked_column, `${table} revoked column`);
  const columns = [...new Set([resource, subject, ...where.map(([column]) => column), ...(revoked === undefined ? [] : [revoked])])];
  return { table, resource, subject, subjectType, where, revoked, columns };
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`runtime-pg: search ${what} "${String(value)}" is not an integer from ${min} to ${max}.`);
  }
  return value;
}

function name(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`runtime-pg: search ${what} must be a non-empty string.`);
  }
  return value;
}

/** A record's shared keys as the statement aggregates them. */
function sharedKeysOf(value: unknown): SharedKey[] {
  const held = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(held)) return [];
  return held.map((key: { key_kind?: unknown; normalised_value?: unknown }) => ({
    key_kind: String(key.key_kind),
    normalised_value: String(key.normalised_value),
  }));
}

function isOrdered(leg: RankingLegSql | OrderedLegSql): leg is OrderedLegSql {
  return "distance" in leg;
}

/** An ordered leg whose walk orders by its index's expression and keeps a checked number of candidates. */
function isReRanked(leg: OrderedLegSql): leg is ReRankedLegSql {
  if (!("order" in leg)) return false;
  const { order, candidates } = leg as ReRankedLegSql;
  if (typeof order !== "string" || order.length === 0) throw new Error("runtime-pg: an ordered leg's order must be an SQL expression.");
  integer(candidates, "ordered leg candidates", SEARCH_CANDIDATE_CEILING, MAX_BINARY_CANDIDATES);
  return true;
}

/** A setting's name and value as the port will bind them: configuration text, nothing else. */
const SETTING_NAME = /^[a-z_]+\.[a-z_]+$/;
const SETTING_VALUE = /^[a-z0-9_.]+$/;

/** The entry columns a leg's candidates carry up to the fusion. */
const CANDIDATE = "e.id, e.resource_type, e.row_id, e.source_updated_at";

export function createPgSearch(config: PgSearchConfig): PgSearch {
  const tables = config.tables ?? SEARCH_TABLES;
  // The read views: the same rows, with no policy test between an operator and its index.
  const entries = assertTableName(tables.search_entries_read, "tables.search_entries_read");
  const keys = assertTableName(tables.shared_keys_read, "tables.shared_keys_read");
  const legs = config.legs ?? [keywordLeg()];
  const halfLife = config.recencyHalfLifeDays ?? DEFAULT_RECENCY_HALF_LIFE_DAYS;
  if (typeof halfLife !== "number" || !Number.isFinite(halfLife) || halfLife <= 0) {
    throw new Error(`runtime-pg: the recency half-life "${String(halfLife)}" is not a positive number of days.`);
  }
  /** What one second of a record's age takes from the logarithm of its fused rank. */
  const decay = Math.LN2 / (halfLife * 86_400);
  const rankConstant = config.rankConstant ?? DEFAULT_RANK_CONSTANT;
  if (typeof rankConstant !== "number" || !Number.isFinite(rankConstant) || rankConstant < 0) {
    throw new Error(`runtime-pg: the rank constant "${String(rankConstant)}" is not a number from zero up.`);
  }
  const weights = legs.map((leg) => {
    const weight = leg.weight ?? 1;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
      throw new Error(`runtime-pg: the weight "${String(weight)}" of the ranking leg "${leg.name}" is not a positive number.`);
    }
    return weight;
  });

  return {
    legs,
    async search(tx: UnitHandle, input: SearchInput, caller: SearchCaller): Promise<SearchPage> {
      if (typeof input.text !== "string") throw new Error("runtime-pg: search text must be a string.");
      if (input.typing_ahead !== undefined && typeof input.typing_ahead !== "boolean") {
        throw new Error("runtime-pg: search typing_ahead must be a boolean.");
      }
      const typingAhead = input.typing_ahead === true;
      const page = integer(input.page ?? 1, "page", 1, Number.MAX_SAFE_INTEGER);
      const pageSize = integer(input.page_size ?? DEFAULT_PAGE_SIZE, "page_size", 1, SEARCH_CANDIDATE_CEILING);
      const subject = name(caller.effective_sub, "effective principal");
      if (typeof caller.bypass !== "boolean") throw new Error("runtime-pg: search bypass must be a boolean.");
      const wanted = keysOf(input.shared_keys ?? []);
      const asked = (input.resource_types ?? []).map((type) => name(type, "resource type"));
      const readable = new Map<string, SearchReadableType>();
      for (const type of caller.readable) {
        const resourceType = name(type.resource_type, "readable resource type");
        if (readable.has(resourceType)) {
          throw new Error(`runtime-pg: the readable resource type "${resourceType}" is named twice.`);
        }
        readable.set(resourceType, type);
      }
      const empty: SearchPage = { items: [], page, page_size: pageSize, more: false };

      const values: unknown[] = [];
      const bind = (value: unknown): string => {
        values.push(value);
        return `$${values.length}`;
      };

      // Each branch is a predicate over one entry `e`; an entry no branch admits is never read.
      const open: string[] = [];
      const branches: string[] = [];
      for (const type of readable.values()) {
        if (asked.length > 0 && !asked.includes(type.resource_type)) continue;
        if (caller.bypass || type.visibility === undefined) {
          open.push(type.resource_type);
          continue;
        }
        const governing = name(type.visibility.resource, `governing resource of "${type.resource_type}"`);
        const related = type.visibility.relationships.flatMap((source) => {
          const relation = checkRelationship(source);
          // A principal whose `sub` cannot be the column's type has no row there: nothing is asked, so nothing raises.
          if (!SUBJECT_FITS[relation.subjectType](subject)) return [];
          const conditions = [
            `r.${relation.subject} = ${bind(subject)}::${relation.subjectType}`,
            ...relation.where.map(([column, admitted]) => `r.${column} = ANY(${bind(admitted)}::text[])`),
            ...(relation.revoked === undefined ? [] : [`r.${relation.revoked} IS NULL`]),
          ];
          return [`SELECT r.${relation.resource}::text FROM ${relation.table} r WHERE ${conditions.join(" AND ")}`];
        });
        // A type under visibility that no relation admits is seen by a bypass holder alone.
        if (related.length === 0) continue;
        branches.push(
          `e.resource_type = ${bind(type.resource_type)}::text AND e.governing_resource_type = ${bind(governing)}::text` +
            ` AND e.governing_resource_id IN (${related.join(" UNION ALL ")})`,
        );
      }
      const opened = open.length > 0 ? `${bind(open)}::text[]` : undefined;
      // The scoring leg's cuts read each open type on its own, so each walks the recency index in order.
      const cutBranches = [...open.map((_, index) => `e.resource_type = (${opened})[${index + 1}]`), ...branches];
      if (opened !== undefined) branches.unshift(`e.resource_type = ANY(${opened})`);
      if (branches.length === 0) return empty;

      /** The live entries the caller may see that satisfy `match`. */
      const permitted = (columns: string, match: string): string =>
        branches
          .map((branch) => `SELECT ${columns} FROM ${entries} e WHERE e.deleted_at IS NULL AND (${match}) AND ${branch}`)
          .join(" UNION ALL ");

      /**
       * The permitted matches a scoring leg scores: per branch and per cut (every match, then each strong
       * match), the newest `SCORED_CANDIDATE_CUT`, the permission in the same SELECT as the order and the
       * limit. The score and the reason are written over the entries that read hands up, so no entry past
       * the cut is scored. An entry in two cuts is handed up twice and stands once as its record.
       */
      const scoredCuts = (leg: ScoredLegSql): string => {
        const strong = leg.strong ?? [];
        if (!Array.isArray(strong) || !strong.every((expression) => typeof expression === "string" && expression.length > 0)) {
          throw new Error("runtime-pg: a scoring leg's strong matches must be a list of SQL expressions.");
        }
        if (leg.tier !== undefined && (typeof leg.tier !== "string" || leg.tier.length === 0)) {
          throw new Error("runtime-pg: a scoring leg's tier must be an SQL expression.");
        }
        return cutBranches
          .flatMap((branch) =>
            ["", ...strong.map((expression) => ` AND (${expression})`)].map(
              (cut) => `SELECT ${CANDIDATE}, e.chunk, coalesce((${leg.score}), 0) AS score, ${leg.reason} AS reason, coalesce((${leg.tier ?? "0"})::integer, 0) AS tier
                  FROM (SELECT e.* FROM ${entries} e WHERE e.deleted_at IS NULL AND (${leg.match})${cut} AND ${branch} ORDER BY e.source_updated_at DESC, e.id DESC LIMIT ${SCORED_CANDIDATE_CUT}) e`,
            ),
          )
          .map((read) => `(${read})`)
          .join(" UNION ALL ");
      };

      /**
       * The live entries the caller may see that an ordered leg can order, its nearest first, read per branch
       * in two steps of one statement, the permission in the same SELECT as the order and the limit in each.
       *
       * The first, `walked`, orders by the distance alone, or by a re-ranked leg's `order`, and keeps the
       * limit, or the re-ranked leg's `candidates`; so the planner is free to read the caller's entries and
       * sort them or to walk the leg's index past the others; a second term in that order would keep the
       * index from it. It returns each entry's distance, by which the fusion orders what it kept. An index
       * walk can end early: entries the caller may not see that share one vector, or one quantized code, are
       * linked only to each other in an HNSW graph, so a walk that enters them ends among them.
       *
       * The second is the exact read: every permitted entry, sorted by the distance, by an order no index
       * serves. It runs only when `walked` holds fewer entries than it keeps and fewer than the branch admits
       * (counted up to that number), and reads nothing `walked` already holds. Both counts are subqueries the executor
       * evaluates once, the second only when the first is short, and a false gate skips the read below it: a
       * call whose walk came back full reads no entry twice.
       */
      const nearest = (leg: OrderedLegSql): string => {
        const reRanked = isReRanked(leg);
        // The walk orders by the output column, so a distance written as a bare integer is never read as a column position.
        const order = reRanked ? `(${leg.order})` : "distance";
        const kept = reRanked ? leg.candidates : SEARCH_CANDIDATE_CEILING;
        return branches
          .map((branch) => {
            const admitted = `e.deleted_at IS NULL AND (${leg.among}) AND ${branch}`;
            const read = `SELECT ${CANDIDATE}, e.chunk, ${leg.distance} AS distance, ${leg.reason} AS reason
                   FROM ${entries} e
                  WHERE ${admitted}`;
            return `(WITH walked AS MATERIALIZED (
                ${read}
                  ORDER BY ${order}
                  LIMIT ${kept}
              )
              SELECT * FROM walked
              UNION ALL
              (${read}
                    AND (SELECT count(*) FROM walked) < ${kept}
                    AND (SELECT count(*) FROM walked) < (SELECT count(*) FROM (SELECT FROM ${entries} e WHERE ${admitted} LIMIT ${kept}) a)
                    AND e.id NOT IN (SELECT w.id FROM walked w)${leg.ceiling === undefined ? "" : `\n                    AND (${leg.distance}) <= (${leg.ceiling})`}
                  ORDER BY (${leg.distance}) + 0, e.id
                  LIMIT ${SEARCH_CANDIDATE_CEILING}))`;
          })
          .join(" UNION ALL ");
      };

      const offset = (page - 1) * pageSize;
      if (offset >= SEARCH_CANDIDATE_CEILING) return empty;

      const ranked = legs.flatMap((leg, index) => {
        // Typing-ahead asks no leg that orders by an embedding, so none of its settings is written.
        if (typingAhead && leg.embedding !== undefined) return [];
        const sql = leg.rank({
          text: input.text,
          entry: "e",
          bind,
          ...(input.embedding === undefined || typingAhead ? {} : { embedding: input.embedding }),
          ...(typingAhead ? { typing_ahead: true } : {}),
        });
        return sql === undefined ? [] : [{ sql, weight: weights[index] ?? 1 }];
      });
      if (ranked.length === 0 && wanted.kinds.length === 0) return empty;

      const settings = new Map<string, string>();
      for (const { sql } of ranked) {
        for (const [setting, value] of Object.entries((isOrdered(sql) ? sql.settings : undefined) ?? {})) {
          if (!SETTING_NAME.test(setting) || typeof value !== "string" || !SETTING_VALUE.test(value)) {
            throw new Error(`runtime-pg: the ranking leg setting "${setting}" is not a plain configuration name and value.`);
          }
          settings.set(setting, value);
        }
      }

      const legCtes = ranked.map(({ sql: leg }, index) =>
        isOrdered(leg)
          ? `leg_${index} AS (
          SELECT s.id, s.resource_type, s.row_id, s.reason, 0 AS tier, rank() OVER (ORDER BY s.distance) AS position
            FROM (
              SELECT DISTINCT ON (n.resource_type, n.row_id) n.*
                FROM (
                  SELECT u.* FROM (${nearest(leg)}) u${leg.ceiling === undefined ? "" : `\n                   WHERE u.distance <= (${leg.ceiling})`}
                   ORDER BY u.distance, u.id
                   LIMIT ${SEARCH_CANDIDATE_CEILING}
                ) n
               ORDER BY n.resource_type, n.row_id, n.distance, n.chunk
            ) s
        )`
          : `leg_${index} AS (
          SELECT t.id, t.resource_type, t.row_id, t.reason, t.tier, rank() OVER (ORDER BY t.tier DESC, t.score DESC) AS position
            FROM (
              SELECT s.*
                FROM (
                  SELECT DISTINCT ON (p.resource_type, p.row_id) p.*
                    FROM (${scoredCuts(leg)}) p
                   ORDER BY p.resource_type, p.row_id, p.tier DESC, p.score DESC, p.chunk
                ) s
               ORDER BY s.tier DESC, s.score DESC, s.source_updated_at DESC, s.id
               LIMIT ${SEARCH_CANDIDATE_CEILING}
            ) t
        )`,
      );
      const positions =
        ranked.length === 0
          ? "SELECT NULL::integer AS leg, NULL::float8 AS weight, NULL::bigint AS id, NULL::text AS resource_type, NULL::text AS row_id, NULL::text AS reason, NULL::integer AS tier, NULL::bigint AS position WHERE false"
          : ranked
              .map(
                ({ weight }, index) =>
                  `SELECT ${index} AS leg, ${bind(weight)}::float8 AS weight, id, resource_type, row_id, reason, tier, position FROM leg_${index}`,
              )
              .join(" UNION ALL ");
      const keyMatched =
        wanted.kinds.length === 0
          ? "SELECT NULL::bigint AS id, NULL::text AS resource_type, NULL::text AS row_id WHERE false"
          : permitted(
              "e.id, e.resource_type, e.row_id",
              `e.id IN (
                SELECT k.search_entry_id
                  FROM ${keys} k
                  JOIN unnest(${bind(wanted.kinds)}::text[], ${bind(wanted.values)}::text[]) AS w (key_kind, normalised_value)
                    ON k.key_kind = w.key_kind AND k.normalised_value = w.normalised_value
              )`,
            );

      // Assembled from the fragments above: every name in them was checked as an identifier and every value is bound.
      // The legs' own fragments are app-authored SQL interpolated verbatim (`PgSearchConfig.legs`).
      const statement = `WITH ${[...legCtes, `positions AS (${positions})`, `key_matched AS (${keyMatched})`].join(",\n")},
        fused AS (
          SELECT resource_type, row_id,
                 sum(weight / (${bind(rankConstant)}::float8 + position) ORDER BY leg) AS fused,
                 (array_agg(id ORDER BY position, leg))[1] AS id,
                 (array_agg(reason ORDER BY position, leg))[1] AS reason,
                 max(tier) AS tier
            FROM positions
           GROUP BY resource_type, row_id
        ),
        candidates AS (
          SELECT coalesce(f.id, k.id) AS id, k.id IS NOT NULL AS key_matched, f.fused, f.reason, coalesce(f.tier, 0) AS tier
            FROM fused f
            FULL JOIN key_matched k USING (resource_type, row_id)
        ),
        placed AS (
          SELECT e.resource_type, e.row_id, e.title, e.card_text, e.render_data, e.deep_link, e.data_class, e.source_updated_at,
                 CASE WHEN c.key_matched THEN ${bind(SHARED_KEY_MATCH)}::text ELSE c.reason END AS match_reason,
                 row_number() OVER (
                   ORDER BY c.key_matched DESC,
                            c.tier DESC,
                            ln(c.fused) + ${bind(decay)}::float8 * extract(epoch FROM e.source_updated_at)::float8 DESC NULLS LAST,
                            e.resource_type COLLATE "C", e.row_id COLLATE "C"
                 ) AS place
            FROM candidates c
            JOIN ${entries} e ON e.id = c.id
        )
        SELECT resource_type, row_id, title, card_text, render_data, deep_link, data_class, match_reason, source_updated_at,
               (SELECT coalesce(jsonb_agg(jsonb_build_object('key_kind', k.key_kind, 'normalised_value', k.normalised_value)
                                          ORDER BY k.key_kind COLLATE "C", k.normalised_value COLLATE "C"), '[]'::jsonb)
                  FROM ${keys} k
                  JOIN ${entries} x ON x.id = k.search_entry_id
                 WHERE x.resource_type = placed.resource_type AND x.row_id = placed.row_id) AS shared_keys
          FROM placed
         WHERE place <= ${SEARCH_CANDIDATE_CEILING} AND place > ${bind(offset)}::bigint
         ORDER BY place
         LIMIT ${bind(pageSize + 1)}::integer`;
      // The settings and the statement that reads them share one transaction, even on a read
      // unit that releases its connection between statements (`DATA-14`). The handle must be
      // the issued handle or one wrapped with `forwardGroup`, or the settings run apart from
      // the statement.
      const found = await pgOneTransaction(config.handleOf(tx), async (handle) => {
        if (settings.size > 0) {
          // For this transaction alone, as the role the unit runs as: the third argument is `is_local`.
          const pairs = [...settings];
          // Placeholders alone are assembled: each name and each value is bound.
          const assignments = pairs.map((_, index) => `set_config($${2 * index + 1}::text, $${2 * index + 2}::text, true)`);
          const written = `SELECT ${assignments.join(", ")}`;
          await handle.query(written, pairs.flat());
        }
        return handle.query(statement, values);
      });

      const items = found.rows.slice(0, pageSize).map(
        (row): SearchItem => ({
          resource_type: String(row["resource_type"]),
          row_id: String(row["row_id"]),
          title: String(row["title"]),
          card_text: String(row["card_text"]),
          render_data: (row["render_data"] ?? {}) as Record<string, unknown>,
          deep_link: String(row["deep_link"]),
          data_class: row["data_class"] as DataClass,
          match_reason: String(row["match_reason"]),
          // Read from the placed record alone, so a key or a date leaves only with a card the caller may see.
          shared_keys: sharedKeysOf(row["shared_keys"]),
          source_updated_at: row["source_updated_at"] instanceof Date ? row["source_updated_at"] : new Date(String(row["source_updated_at"])),
        }),
      );
      return { items, page, page_size: pageSize, more: found.rows.length > pageSize };
    },
  };
}

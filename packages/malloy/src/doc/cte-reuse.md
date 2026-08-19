# Why the same CTE used to be written six times

`StageWriter` (`model/stage_writer.ts`) collects the SQL statements a query
compiles to, names them `__stage0`, `__stage1`, … and emits them as one `WITH`
list. Every call to `addStage` used to append a new statement and mint a new
name, whether or not the same statement had already been written.

Nothing in the compiler asks "have I written this before?", so a source that
gets compiled twice is written twice. The clearest case is a source defined as a
query and then joined more than once:

```malloy
source: sizes is duckdb.table('malloytest.airports') -> {
  group_by: state
  aggregate: cnt is count()
}
source: ap is duckdb.table('malloytest.airports') extend {
  join_one: s1 is sizes with state
  join_one: s2 is sizes on faa_region = s2.state
}
run: ap -> { group_by: c1 is s1.cnt, c2 is s2.cnt }
```

`QueryQuery.getStructSourceSQL` hits the `query_source` case once per join and
calls `compileQueryToStages` each time, so `sizes` is compiled from scratch for
`s1` and again for `s2`. Before this change that produced `__stage0` and
`__stage1` with byte-identical bodies, each read once.

It compounds. If the joined source is a three-stage pipeline and six things join
it, you get eighteen CTEs where three would do: stage *n* of the second copy
reads stage *n-1* of the second copy, so identical bodies cascade the whole way
down the pipeline. A measurement from a reporting workload: 42 CTEs for one
query, of which three distinct bodies accounted for 18 — six copies each.

No database can clean this up. Each CTE is referenced exactly once, so DuckDB
inlines it and re-runs the work; engines that reuse a repeated CTE only do so
when the *same name* appears more than once, and no engine unifies two
independently named subqueries by comparing their text.

## What makes two stages the same stage

Two stages are the same stage when their SQL text is byte-identical.

That sounds crude, and it is deliberately the crudest test available, because it
is the one that needs no assumptions. A stage's text is a complete SELECT: every
table it reads is named in it, and every earlier stage it reads is named in it
(`__stage3`, resolved in the same `WITH` scope as its twin). Two byte-identical
texts sitting in one `WITH` list therefore resolve every name the same way and
select the same rows. There is no structural key to compare instead — a stage
reaches `addStage` as a string, and by then the `QueryQuery` that produced it is
gone.

The exception is a body that does not select the same rows twice. Malloy can
emit `rand()` (a standard function), and DuckDB's `USING SAMPLE` when an index
segment carries `sample:`. Two identical copies of such a body used to draw
independently and now draw once. Malloy's own `__distinct_key` is *not* affected:
`generateSQLJoins` wraps the UUID around the reference in the consumer's `FROM`
clause, outside the stage body, so each join alias still gets its own keys. The
remaining exposure is a user writing `rand()` inside a source that is referenced
more than once and depending on the two references disagreeing. That is judged
not worth a volatility-tracking pass through the expression compiler; if it ever
matters, the honest fix is for the expression compiler to mark a stage volatile
rather than for `StageWriter` to grep its own output.

## Where the reuse belongs

In `StageWriter.addStage`, not in `getStructSourceSQL`.

`getStructSourceSQL` is where the duplication in the example above is *created*,
and caching there would fix that one case. It would not fix the cascade: the
later stages of a repeated pipeline are appended by `generatePipelinedStages`,
`generateSQLDepthN` and `genereateSQLCombineTurtles`, not by
`getStructSourceSQL`. `addStage` is the one gate every
producer goes through, so it is the one place where "I have written this before"
can be answered once.

## Keeping the positions

`withs[i]` and `stageNames[i]` are parallel arrays, and three methods read the
*last* element of `withs` as "the result of this writer":

- `generateSQLStages` emits `withs[length-1]` inline as the outer query, and the
  CTEs are everything before it.
- `generateCoorelatedSubQuery` asks for `getName(withs.length - 1)`.
- `addPDT` concatenates the CTEs and `withs[length-1]`.

So a repeat must not simply return an earlier name and append nothing — that
breaks the rule that the last thing you added is the writer's result, and the
compiler would inline whatever stage happened to be last instead.

Instead a repeat still appends to both arrays; it just does not mint a new name
(`stageNames[repeat] === stageNames[first]`) and is recorded in
`repeatedStages`, which `combineStages` skips when writing the `WITH` list. The
arrays stay the same length, positions still line up, and the last element still
means what it always meant. Stage numbers stay contiguous because `nextName` is
not called for a repeat; they were never contiguous across nested writers anyway,
and nothing parses them.

Reuse is per-`StageWriter`. A child writer (correlated subqueries, UDF bodies)
emits its own `WITH` list into a different SQL scope, so its stages are not
interchangeable with its parent's even when the text matches.

## `MATERIALIZED` is not part of this

The obvious follow-on is to write `__stage0 AS MATERIALIZED (…)` so the engine
computes the now-shared CTE once. It is left out, for three reasons.

It is not portable. `AS MATERIALIZED` is Postgres 12+ and DuckDB syntax.
BigQuery, Snowflake, MySQL, Databricks and Trino reject it, so it could only ever
be a `Dialect` capability, never something `StageWriter` writes on its own.

On current DuckDB it buys nothing. Measured with `EXPLAIN` on 1.5.3 and 1.5.5:
a CTE referenced once is inlined; a CTE referenced twice is already computed
once and read through two `CTE_SCAN`s, and adding `MATERIALIZED` produces a
byte-identical physical plan — including the pushdown of an outer filter into
the CTE body. Deduplication is what turns one-reference CTEs into
many-reference CTEs, and on this engine that is the whole of the win.

And the measurement that argued for it has since been withdrawn. On the
workload that prompted this, `MATERIALIZED` on top of deduplication looked
worth 12-17x on a query reading a narrow slice of the data, against an engine
version nobody recorded. Re-run with the version pinned, marking the
multiply-referenced stages changes nothing in the plan, so the speedup belonged
to the deduplication and not to the hint. What is left is a dialect-specific
keyword with no measured effect on the one engine that accepts it.

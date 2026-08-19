/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';
import {runtimeFor} from '../runtimes';

const runtime = runtimeFor('duckdb');

const envDatabases = (
  process.env['MALLOY_DATABASES'] ||
  process.env['MALLOY_DATABASE'] ||
  'duckdb'
).split(',');

let describe = globalThis.describe;
if (!envDatabases.includes('duckdb')) {
  describe = describe.skip;
  describe.skip = describe;
}

// `airport_elevation` is a source defined as a query, and the compiler runs
// that query's pipeline once for every place the source is joined. What keeps
// two joins of it from writing four CTEs is StageWriter handing a repeated
// stage the name of the one it repeats. See packages/malloy/src/doc/cte-reuse.md.
const model = `
  source: airport_elevation is duckdb.table('malloytest.airports') -> {
    group_by: code
    aggregate: max_elevation is elevation.max()
  } -> {
    select: code, max_elevation
    where: max_elevation > 0
  }
  source: airport_runways is duckdb.table('malloytest.airports') -> {
    group_by: code
    aggregate: runways is count()
  }
  source: flight is duckdb.table('malloytest.flights') extend {
    join_one: orig is airport_elevation on origin = orig.code
    join_one: dest is airport_elevation on destination = dest.code
    join_one: runways_at_orig is airport_runways on origin = runways_at_orig.code
  }
`;

const tm = wrapTestModel(runtime, model);

function cteCount(sql: string): number {
  return (sql.match(/__stage\d+ AS \(/g) ?? []).length;
}

async function sqlFor(query: string): Promise<string> {
  return runtime.loadQuery(`${model}\n${query}`).getSQL();
}

describe('identical stages are written once', () => {
  const climbFromSan = `
    run: flight -> {
      where: origin = 'SAN'
      group_by: destination, climb is dest.max_elevation - orig.max_elevation
      aggregate: flights is count()
      order_by: flights desc
      limit: 4
    }
  `;

  test('a two-stage query source joined twice writes two CTEs, not four', async () => {
    const sql = await sqlFor(climbFromSan);
    expect(cteCount(sql)).toBe(2);
    // Both joins read the stage the pipeline ends on.
    expect(sql.match(/JOIN __stage1 AS/g)).toHaveLength(2);
    // SAN sits at 14 feet and LAS at 2181, so LAS climbs 2167. Checked
    // against hand-written SQL over malloytest.airports and .flights.
    await expect(climbFromSan).toEqualResult(tm, [
      {destination: 'LAS', climb: 2167, flights: 508},
      {destination: 'OAK', climb: -8, flights: 482},
      {destination: 'PHX', climb: 1121, flights: 476},
      {destination: 'ORD', climb: 654, flights: 468},
    ]);
  });

  test('query sources that differ keep their own CTEs', async () => {
    const query = `
      run: flight -> {
        where: origin = 'SAN'
        group_by:
          elevation is orig.max_elevation
          runways is runways_at_orig.runways
      }
    `;
    const sql = await sqlFor(query);
    expect(cteCount(sql)).toBe(3);
    await expect(query).toEqualResult(tm, [{elevation: 14, runways: 1}]);
  });
});

afterAll(async () => {
  await runtime.connection.close();
});

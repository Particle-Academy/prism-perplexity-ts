import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PerplexityError, embeddings, search, type HttpClient, type JsonObject } from '../src/index.js';

interface Row {
  name: string;
  call: 'search' | 'embeddings';
  inputs?: string[];
  /** Null: the client gave no status. Text: it gave one that is no number. */
  status: number | string | null;
  /** The raw answer, so that this language decodes it itself. */
  body: string;
  expect: {
    results?: JsonObject[];
    embeddings?: number[][];
    error?: { code: string; message: string; providerType: string | null; status: number | string | null };
  };
}

// The Python package runs the same file.
const rows = JSON.parse(
  readFileSync(new URL('./fixtures/response-rows.json', import.meta.url), 'utf8'),
) as Row[];

function answering(row: Row): HttpClient {
  let json: unknown = null;

  try {
    json = JSON.parse(row.body);
  } catch {
    // Not JSON: a transport reports null.
  }

  return async () => ({ status: row.status as number, json: json as never });
}

async function outcome(row: Row): Promise<Row['expect']> {
  try {
    return row.call === 'search'
      ? { results: await search(answering(row), 'q') }
      : { embeddings: (await embeddings(answering(row), { model: 'm', inputs: row.inputs ?? [] })).embeddings };
  } catch (error) {
    if (!(error instanceof PerplexityError)) throw error;

    const { code, message, providerType, status } = error;

    return { error: { code, message, providerType, status } };
  }
}

describe('the shared response rows', () => {
  it.each(rows)('$name', async (row) => {
    expect(await outcome(row)).toEqual(row.expect);
  });
});

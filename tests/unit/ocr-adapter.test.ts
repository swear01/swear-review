import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOcrOutput, OcrSchemaError } from '../../src/review/ocr-adapter.js';

const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'ocr-v1.9.0.json');
const skippedFixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'ocr-v1.9.0-skipped.json');
const latestSkippedFixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'ocr-v1.14.11-skipped.json');

describe('parseOcrOutput', () => {
  it('recognizes exhausted 429 retries from a real 1.14.11 capture, excluding mixed failures and cancellations', () => {
    const raw = readFileSync(path.join(path.dirname(fixturePath), 'ocr-v1.14.11-quota.json'), 'utf8');
    expect(parseOcrOutput(raw).providerRateLimitExhausted).toBe(true);
    const mixed = JSON.parse(raw);
    mixed.retry_report.requests[0].attempts.at(-1).status_code = 500;
    expect(parseOcrOutput(JSON.stringify(mixed)).providerRateLimitExhausted).toBe(false);
    const cancelled = JSON.parse(raw);
    cancelled.retry_report.requests.push({ outcome: 'cancelled', attempts: [] });
    expect(parseOcrOutput(JSON.stringify(cancelled)).providerRateLimitExhausted).toBe(false);
    const unretried = JSON.parse(raw);
    for (const request of unretried.retry_report.requests) request.attempts = [request.attempts.at(-1)];
    expect(parseOcrOutput(JSON.stringify(unretried)).providerRateLimitExhausted).toBe(false);
    const textOnly = JSON.parse(raw);
    delete textOnly.retry_report;
    textOnly.comments = [{ path: 'src/main.ts', content: 'insufficient_quota HTTP 429 exhausted' }];
    expect(parseOcrOutput(JSON.stringify(textOnly)).providerRateLimitExhausted).toBe(false);
  });

  it('parses the real v1.9.0 fixture (contract test)', () => {
    const raw = readFileSync(fixturePath, 'utf8');
    const result = parseOcrOutput(raw);
    expect(result.status).toBe('complete');
    expect(result.ocrVersion).toBe('v1.9.0');
    expect(result.comments.length).toBe(3);
    const first = result.comments[0]!;
    expect(first.path).toBe('src/main.ts');
    expect(first.category).toBe('bug');
    expect(first.severity).toBe('high');
    expect(first.message).toContain('null dereference');
    expect(result.coverage?.selected).toBe(1);
    expect(result.coverage?.completed).toBe(1);
  });

  it.each([
    ['1.12.9', 'complete', 'complete', 2, 2, undefined, 2],
    ['1.12.9', 'failed', 'failed', 1, 0, 'provider', 0],
    ['1.12.9', 'partial', 'partial', 3, 2, 'budget', 0],
    ['1.12.9', 'cancelled', 'failed', 1, 0, 'cancelled', 0],
    ['1.13.2', 'complete', 'complete', 3, 3, undefined, 4],
    ['1.13.2', 'failed', 'failed', 3, 0, 'provider', 0],
    ['1.13.2', 'partial', 'partial', 3, 2, 'budget', 4],
    ['1.13.2', 'cancelled', 'failed', 3, 0, 'cancelled', 0],
    ['1.13.5', 'complete', 'complete', 3, 3, undefined, 3],
    ['1.13.5', 'failed', 'failed', 3, 0, 'provider', 0],
    ['1.13.5', 'partial', 'partial', 3, 2, 'budget', 2],
    ['1.13.5', 'cancelled', 'failed', 3, 0, 'cancelled', 0],
    ['1.13.13', 'complete', 'complete', 3, 3, undefined, 3],
    ['1.13.13', 'failed', 'failed', 3, 0, 'provider', 0],
    ['1.13.13', 'partial', 'partial', 3, 2, 'budget', 8],
    ['1.13.13', 'cancelled', 'failed', 3, 0, 'cancelled', 0],
    ['1.14.11', 'complete', 'complete', 3, 3, undefined, 2],
    ['1.14.11', 'failed', 'failed', 3, 0, 'provider', 0],
    ['1.14.11', 'partial', 'partial', 3, 1, 'budget', 3],
    ['1.14.11', 'cancelled', 'failed', 3, 0, 'cancelled', 0],
  ] as const)('parses the captured v%s %s run', (version, name, status, selected, completed, failure, comments) => {
    const raw = readFileSync(path.join(path.dirname(fixturePath), `ocr-v${version}-${name}.json`), 'utf8');
    const result = parseOcrOutput(raw);
    expect(result.status).toBe(status);
    expect(result.ocrVersion).toBe(`v${version}`);
    expect(result.coverage?.selected).toBe(selected);
    expect(result.coverage?.completed).toBe(completed);
    expect(result.coverage?.failed).toBe(selected - completed);
    expect(result.coverage?.failures[0]?.classification).toBe(failure);
    expect(result.comments).toHaveLength(comments);
  });

  it('maps zero start_line to undefined (unpositioned finding)', () => {
    const raw = JSON.stringify({
      status: 'complete',
      comments: [{ path: 'x.ts', content: 'note', start_line: 0, end_line: 0, category: 'style' }],
    });
    const result = parseOcrOutput(raw);
    expect(result.comments[0]!.startLine).toBeUndefined();
    expect(result.comments[0]!.endLine).toBeUndefined();
  });

  it('fails loudly on non-JSON output', () => {
    expect(() => parseOcrOutput('not json at all')).toThrow(OcrSchemaError);
  });

  it('fails loudly on unsupported schema (missing status)', () => {
    expect(() => parseOcrOutput('{"hello": "world"}')).toThrow(OcrSchemaError);
  });

  it('fails loudly on unknown status', () => {
    expect(() => parseOcrOutput('{"status": "quantum", "comments": []}')).toThrow(/Unknown OCR status/);
  });

  it('accepts failed status and exposes message', () => {
    const result = parseOcrOutput('{"status": "failed", "message": "provider down", "comments": null}');
    expect(result.status).toBe('failed');
    expect(result.message).toBe('provider down');
    expect(result.comments).toEqual([]);
  });

  it('preserves per-file provider, timeout, budget, and panic failures', () => {
    const failures = [
      { path: 'provider.ts', classification: 'provider', reason: 'provider unavailable' },
      { path: 'timeout.ts', classification: 'timeout', reason: 'task deadline exceeded' },
      { path: 'budget.ts', classification: 'budget', reason: 'token budget exhausted' },
      { path: 'panic.ts', classification: 'panic', reason: 'review worker panicked' },
    ];
    const result = parseOcrOutput(JSON.stringify({
      status: 'partial',
      comments: [],
      manifest: { coverage: { selected: failures, completed: [], failed: failures } },
    }));

    expect(result.coverage?.failures).toEqual(failures);
  });

  it('classifies legacy failures without a classification as unknown', () => {
    const result = parseOcrOutput(JSON.stringify({
      status: 'partial',
      comments: [],
      manifest: { coverage: { failed: [{ path: 'legacy.ts', reason: 'old OCR output' }] } },
    }));

    expect(result.coverage?.failures).toEqual([
      { path: 'legacy.ts', classification: 'unknown', reason: 'old OCR output' },
    ]);
  });

  it('accepts the real v1.9.0 skipped fixture (docs-only PR, no items selected)', () => {
    const raw = readFileSync(skippedFixturePath, 'utf8');
    const result = parseOcrOutput(raw);
    expect(result.status).toBe('skipped');
    expect(result.message).toBe('Review skipped: no items were selected.');
    expect(result.comments).toEqual([]);
    expect(result.summary?.comments).toBe(0);
    expect(result.summary?.filesReviewed).toBe(0);
  });

  it('accepts the real v1.14.11 skipped fixture', () => {
    const result = parseOcrOutput(readFileSync(latestSkippedFixturePath, 'utf8'));
    expect(result.status).toBe('skipped');
    expect(result.ocrVersion).toBe('v1.14.11');
    expect(result.coverage?.selected).toBe(0);
  });
});

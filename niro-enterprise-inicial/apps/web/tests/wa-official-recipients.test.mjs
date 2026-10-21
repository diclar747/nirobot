import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import ts from 'typescript';
const source = readFileSync(new URL('../src/lib/waOfficialRecipients.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { parseOfficialRecipients: parse } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
test('normalizes phone formatting and deduplicates using final variables', () => {
  const result = parse('+595 (981) 123-456, Ana\n595981123456, Juan', 1);
  assert.deepEqual(result.recipients, [{ phone: '595981123456', vars: ['Juan'] }]);
  assert.equal(result.duplicates, 1);
  assert.equal(result.invalid.length, 0);
});
test('rejects letters, invalid lengths, leading zero and incomplete variables', () => {
  assert.equal(parse('abc595981123456\n123\n0123456789\n1234567890123456', 0).invalid.length, 4);
  assert.equal(parse('595981123456, Ana\n595981123457, Ana,', 2).invalid.length, 2);
  assert.equal(parse('595981123456, Ana, extra', 1).invalid.length, 1);
});
test('accepts semicolon/tab separators and ignores blank lines', () => {
  const result = parse('\n595981123456; Ana; 20%\n595981123457\tJuan\t15%\n ', 2);
  assert.equal(result.invalid.length, 0);
  assert.equal(result.recipients.length, 2);
  assert.deepEqual(parse('', 0).recipients, []);
});

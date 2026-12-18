import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamLoopBreaker } from '../src/provider/streamLoopBreaker.js';

const base = 'I have the full picture. Time to update the meeting notes.';
const variants = ['Now ', 'Good. ', '', 'Well, ', '', 'Good. ', 'Now ', '', 'Okay, ', 'Now '];
const prose = variants.map((lead) => lead + base);
const paragraphs = (lines: string[]) => lines.join('\n\n');

function firstTrip(text: string, size = text.length) {
  const breaker = new StreamLoopBreaker();
  for (let i = 0; i < text.length; i += size) {
    const trip = breaker.observe({ type: 'thinking', delta: text.slice(i, i + size) });
    if (trip) return trip;
  }
  return null;
}

test('thinking trips on repeated short paragraphs before a full periodic window arrives', () => {
  const text = paragraphs(prose);
  assert.ok(text.length < 960);
  for (const size of [1, 5, 19, 64, 127, 256, text.length]) {
    const trip = firstTrip(text, size);
    assert.equal(trip?.channel, 'thinking', 'chunk size ' + size);
    assert.match(trip!.reason, /near-identical paragraphs/);
    assert.doesNotMatch(trip!.reason, /meeting notes/);
  }
});

test('paragraph clustering allows incidental prose and split CRLF separators', () => {
  const lines = [...prose];
  lines[0] = 'Here is some background.';
  lines[3] = 'One more short consideration.';
  const text = lines.join('\r\n \r\n') + '\r\n\r\nThe next paragraph is in progress';
  assert.equal(firstTrip(text)?.channel, 'thinking');
});

test('four alternating phrasings with the same numeric details form one cluster', () => {
  const middle = [
    'to plan the agenda for',
    'to plan before writing',
    'before writing',
    'to prepare',
  ];
  const leads = ['Now ', 'Good. Now ', 'Good — now ', ''];
  const lines = [0, 1, 3, 2, 1, 0, 2, 3, 1, 0].map(
    (n) => leads[n] + 'reviewing the meeting notes ' + middle[n] + ' the Q3 report.',
  );
  const text = paragraphs(lines);
  for (const size of [1, 19, 127, 256, text.length]) {
    assert.equal(firstTrip(text, size)?.channel, 'thinking', 'chunk size ' + size);
  }
});

test('shared openings and endings are insufficient when numbers or too many details vary', () => {
  const colors = ['red', 'blue', 'green', 'purple', 'yellow'];
  for (const values of [['Q3', 'Q4'], ['10', '11'], ['A5', 'B5'], colors]) {
    const lines = Array.from(
      { length: 10 },
      (_, i) =>
        'Reviewing the meeting notes for ' +
        values[i % values.length] +
        ' before writing the final report.',
    );
    assert.equal(firstTrip(paragraphs(lines), 1), null);
    assert.equal(firstTrip(paragraphs(lines)), null);
  }
});

test('early detection requires long whole paragraphs and several exact repeats', () => {
  const noExact = [
    'Okay. ',
    'Good. ',
    'Great. ',
    'Now ',
    'So ',
    'Yes. ',
    'Well, ',
    'Right. ',
    'Alright. ',
    'Finally, ',
  ];
  for (const text of [
    paragraphs(prose.slice(0, 7)),
    paragraphs(noExact.map((lead) => lead + base)),
    paragraphs(variants.map((lead) => lead + 'Ready for the next step.')),
    paragraphs(prose.flatMap((line, i) => [line, 'Different item ' + i + '.'])),
    prose.join('\n'),
    paragraphs(prose.slice(0, 7)) + '\n\n' + 'Unrelated details. '.repeat(15),
  ]) {
    assert.equal(firstTrip(text, 7), null);
    assert.equal(firstTrip(text), null);
  }
});

test('changing facts, list entries and code are not early reasoning loops', () => {
  const colors = ['red', 'blue', 'green', 'purple', 'yellow'];
  for (const lines of [
    prose.map((line, i) => i + 1 + '. ' + line),
    prose.map((line) => '- ' + line),
    prose.map((line) => '    ' + line),
    prose.map((line) => 'print("' + line + '")'),
    prose.map((line, i) => line.replace('notes', 'notes for day ' + (i + 1))),
    prose.map((line, i) => line.replace('meeting', colors[i % colors.length] + ' team')),
    prose.map((line, i) => line.replace('picture', colors[i % colors.length] + ' picture')),
    ['~~~text', ...prose, '~~~'],
  ]) {
    assert.equal(firstTrip(paragraphs(lines), 1), null);
    assert.equal(firstTrip(paragraphs(lines)), null);
  }
});

test('the early check leaves visible text and tool argument thresholds unchanged', () => {
  const breaker = new StreamLoopBreaker();
  const delta = paragraphs(prose);
  assert.equal(breaker.observe({ type: 'text', delta }), null);
  const tool = { type: 'tool_call_partial', id: 'demo', name: 'echo' } as const;
  assert.equal(breaker.observe({ ...tool, jsonDelta: delta }), null);
  assert.equal(breaker.observe({ ...tool, jsonDelta: '\\'.repeat(512) })?.channel, 'tool_args');
  assert.equal(breaker.observe({ type: 'text', delta: 'A'.repeat(2048) })?.channel, 'text');
});

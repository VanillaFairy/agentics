// test/fast/design-section.test.mjs — the one write the run makes into a spec the user wrote: a
// drafted Design part, read and replaced under its heading and nowhere else.
//
// Design: docs/DESIGN.md#reactions.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { designSection, withDesignSection } from '../../lib/spec.mjs'

const SPEC = [
  '# T', '', '## Intent', '', 'x', '', '## Design', '', 'Lead.', '', '### Storage', '', 'Rows in a file.', '', '#### Format', '', 'JSON.', '',
  '### API', '', '```', '### not a heading', '```', '', '## Plan', '', '- **a** — task', '',
].join('\n')

test('a Design part is its text under its heading down to the next heading at its level or above; the whole Design for Design', () => {
  assert.equal(designSection(SPEC, 'Storage'), 'Rows in a file.\n\n#### Format\n\nJSON.')
  assert.equal(designSection(SPEC, 'API'), '```\n### not a heading\n```')
  assert.match(designSection(SPEC, 'Design'), /^Lead\.\n\n### Storage[\s\S]*```$/)
  assert.equal(designSection(SPEC, 'Plan'), null, 'a part outside the Design is none')
  assert.equal(designSection(SPEC, 'Missing'), null)
})

test('a draft replaces only the text under its part\'s heading', () => {
  const out = withDesignSection(SPEC, 'Storage', 'Rows in SQLite.\n')
  assert.equal(out, SPEC.replace('Rows in a file.\n\n#### Format\n\nJSON.\n', 'Rows in SQLite.\n'))
  assert.equal(withDesignSection(SPEC, 'Missing', 'x'), null)
})

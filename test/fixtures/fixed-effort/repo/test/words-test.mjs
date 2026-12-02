import { test } from 'node:test'
import assert from 'node:assert/strict'

import { words } from '../src/words.mjs'

test('words splits on any run of white space', () => assert.deepEqual(words(' a  b\nc '), ['a', 'b', 'c']))

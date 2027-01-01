// Run with: node --test src/lib/__tests__/csv.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { csvField, csvRow } from "../csv.ts"

test("plain values stay as they are", () => {
  assert.equal(csvField("online"), "online")
  assert.equal(csvField(200), "200")
  assert.equal(csvField(0), "0")
  assert.equal(csvField(""), "")
  assert.equal(csvField(null), "")
  assert.equal(csvField(undefined), "")
})

test("commas, quotes and line breaks are quoted, and quotes are doubled", () => {
  assert.equal(csvField("Jan 1, 2027"), '"Jan 1, 2027"')
  assert.equal(csvField('My "main" site'), '"My ""main"" site"')
  assert.equal(csvField("line one\nline two"), '"line one\nline two"')
  assert.equal(csvField("line one\r\nline two"), '"line one\r\nline two"')
})

test("a log row keeps its eight columns", () => {
  assert.equal(
    csvRow(["online", 'A "b"', "https://a.com/?x=1,2", "Jan 1, 2027", "02:05:09", 200, 120, "N/A"]),
    'online,"A ""b""","https://a.com/?x=1,2","Jan 1, 2027",02:05:09,200,120,N/A',
  )
})

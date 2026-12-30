// Run with: node --test src/lib/__tests__/status-branding.test.ts
// Pins what the status page branding helpers do today, odd cases included.
import test from "node:test"
import assert from "node:assert/strict"

import { formatBytes, hasBrandingSet, normalizeBrandColor } from "../status-branding.ts"

type Page = Parameters<typeof hasBrandingSet>[0]
const page = (value: Record<string, unknown>) => value as unknown as Page

test("a hex colour gets a leading hash, its case is kept", () => {
  assert.equal(normalizeBrandColor("fff"), "#fff")
  assert.equal(normalizeBrandColor("#fff"), "#fff")
  assert.equal(normalizeBrandColor("A1B2C3"), "#A1B2C3")
  assert.equal(normalizeBrandColor("#a1b2c3"), "#a1b2c3")
  assert.equal(normalizeBrandColor("  0f0  "), "#0f0")
  assert.equal(normalizeBrandColor("\t#00ff00\n"), "#00ff00")
})

test("an empty or blank colour is null", () => {
  assert.equal(normalizeBrandColor(""), null)
  assert.equal(normalizeBrandColor("   "), null)
  assert.equal(normalizeBrandColor("\n\t"), null)
})

test("anything that is not 3 or 6 hex digits is returned trimmed and unchecked", () => {
  assert.equal(normalizeBrandColor("red"), "red")
  assert.equal(normalizeBrandColor(" rgb(1, 2, 3) "), "rgb(1, 2, 3)")
  assert.equal(normalizeBrandColor("ffff"), "ffff")
  assert.equal(normalizeBrandColor("#ffff"), "#ffff")
  assert.equal(normalizeBrandColor("#12345678"), "#12345678")
  assert.equal(normalizeBrandColor("12345"), "12345")
  assert.equal(normalizeBrandColor("ggg"), "ggg")
  assert.equal(normalizeBrandColor("##fff"), "##fff")
  assert.equal(normalizeBrandColor("#"), "#")
  assert.equal(normalizeBrandColor("ff f"), "ff f")
  assert.equal(normalizeBrandColor("not a colour"), "not a colour")
})

test("this one takes text only: null or undefined throws", () => {
  assert.throws(() => normalizeBrandColor(null as unknown as string), TypeError)
  assert.throws(() => normalizeBrandColor(undefined as unknown as string), TypeError)
})

test("bytes under 1024 are shown as B", () => {
  assert.equal(formatBytes(0), "0 B")
  assert.equal(formatBytes(1), "1 B")
  assert.equal(formatBytes(1023), "1023 B")
  assert.equal(formatBytes(0.5), "0.5 B")
})

test("under a megabyte is whole KB, rounded", () => {
  assert.equal(formatBytes(1024), "1 KB")
  assert.equal(formatBytes(1535), "1 KB")
  assert.equal(formatBytes(1536), "2 KB")
  assert.equal(formatBytes(150 * 1024), "150 KB")
  // Just under a megabyte rounds up to 1024 KB, not 1.0 MB.
  assert.equal(formatBytes(1024 * 1024 - 1), "1024 KB")
})

test("a megabyte and up is MB with one decimal, there is no GB", () => {
  assert.equal(formatBytes(1024 * 1024), "1.0 MB")
  assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB")
  assert.equal(formatBytes(1.96 * 1024 * 1024), "2.0 MB")
  assert.equal(formatBytes(5 * 1024 * 1024 * 1024), "5120.0 MB")
})

test("negative and broken byte counts", () => {
  assert.equal(formatBytes(-5), "-5 B")
  assert.equal(formatBytes(-5_000_000), "-5000000 B")
  assert.equal(formatBytes(NaN), "NaN MB")
  assert.equal(formatBytes(Infinity), "Infinity MB")
})

test("a page with no branding and no powered-by choice has no branding set", () => {
  assert.equal(hasBrandingSet(page({})), false)
  assert.equal(hasBrandingSet(page({ branding: undefined })), false)
  assert.equal(hasBrandingSet(page({ branding: null })), false)
  assert.equal(hasBrandingSet(page({ branding: {} })), false)
  assert.equal(hasBrandingSet(page({ branding: {}, showPoweredBy: true })), false)
  assert.equal(hasBrandingSet(page({ showPoweredBy: undefined })), false)
})

test("any one branding field counts", () => {
  for (const field of ["logoUrl", "faviconUrl", "brandColor", "accentColor", "font"]) {
    assert.equal(hasBrandingSet(page({ branding: { [field]: "x" } })), true, field)
  }
  assert.equal(hasBrandingSet(page({ branding: { logoUrl: "a", font: "inter" }, showPoweredBy: true })), true)
})

test("empty and null branding fields do not count, unknown fields do not count", () => {
  assert.equal(
    hasBrandingSet(page({ branding: { logoUrl: "", faviconUrl: null, brandColor: "", accentColor: undefined, font: "" } })),
    false,
  )
  assert.equal(hasBrandingSet(page({ branding: { somethingElse: "x" } })), false)
})

test("hiding the powered-by line counts as branding, only when it is exactly false", () => {
  assert.equal(hasBrandingSet(page({ showPoweredBy: false })), true)
  assert.equal(hasBrandingSet(page({ branding: {}, showPoweredBy: false })), true)
  assert.equal(hasBrandingSet(page({ showPoweredBy: null })), false)
  assert.equal(hasBrandingSet(page({ showPoweredBy: 0 })), false)
  assert.equal(hasBrandingSet(page({ showPoweredBy: "false" })), false)
})

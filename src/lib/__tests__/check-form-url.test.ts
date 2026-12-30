// Run with: node --test src/lib/__tests__/check-form-url.test.ts
//
// These tests pin what the check form does today, including the odd cases.
// A change here is a change in what users can type into the form.
import test from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_URL_PROTOCOL,
  buildFullUrl,
  normalizeProtocol,
  parseSocketTarget,
  parseStatusCodes,
  splitUrlProtocol,
} from "../check-form-url.ts"

test("the default protocol is https", () => {
  assert.equal(DEFAULT_URL_PROTOCOL, "https://")
})

// normalizeProtocol

test("normalizeProtocol accepts the seven known protocols in any case", () => {
  assert.equal(normalizeProtocol("http://"), "http://")
  assert.equal(normalizeProtocol("HTTPS://"), "https://")
  assert.equal(normalizeProtocol("Tcp://"), "tcp://")
  assert.equal(normalizeProtocol("udp://"), "udp://")
  assert.equal(normalizeProtocol("ping://"), "ping://")
  assert.equal(normalizeProtocol("WS://"), "ws://")
  assert.equal(normalizeProtocol("wss://"), "wss://")
})

test("normalizeProtocol returns null for nothing, unknown protocols and near misses", () => {
  assert.equal(normalizeProtocol(undefined), null)
  assert.equal(normalizeProtocol(null), null)
  assert.equal(normalizeProtocol(""), null)
  assert.equal(normalizeProtocol("ftp://"), null)
  assert.equal(normalizeProtocol("domain://"), null)
  assert.equal(normalizeProtocol("https"), null)
  // No trimming: a trailing space is a miss.
  assert.equal(normalizeProtocol("https:// "), null)
})

// splitUrlProtocol

test("splitUrlProtocol gives the fallback protocol and an empty rest for empty input", () => {
  for (const value of [undefined, null, "", "   "]) {
    assert.deepEqual(splitUrlProtocol(value), { protocol: "https://", rest: "" })
    assert.deepEqual(splitUrlProtocol(value, "tcp://"), { protocol: "tcp://", rest: "" })
  }
})

test("splitUrlProtocol keeps input without a protocol and uses the fallback", () => {
  assert.deepEqual(splitUrlProtocol("example.com"), { protocol: "https://", rest: "example.com" })
  assert.deepEqual(splitUrlProtocol("example.com", "tcp://"), { protocol: "tcp://", rest: "example.com" })
  assert.deepEqual(splitUrlProtocol("example.com:8080"), { protocol: "https://", rest: "example.com:8080" })
  assert.deepEqual(splitUrlProtocol("//example.com"), { protocol: "https://", rest: "//example.com" })
  assert.deepEqual(splitUrlProtocol("https:/x"), { protocol: "https://", rest: "https:/x" })
})

test("splitUrlProtocol splits each known protocol off, and the fallback is then ignored", () => {
  const cases: Array<[string, string, string]> = [
    ["tcp://h:80", "tcp://", "h:80"],
    ["udp://h:53", "udp://", "h:53"],
    ["ping://1.1.1.1", "ping://", "1.1.1.1"],
    ["ws://h/x", "ws://", "h/x"],
    ["http://example.com", "http://", "example.com"],
    ["https://example.com/a?b=1", "https://", "example.com/a?b=1"],
  ]
  for (const [value, protocol, rest] of cases) {
    assert.deepEqual(splitUrlProtocol(value), { protocol, rest })
    assert.deepEqual(splitUrlProtocol(value, "tcp://"), { protocol, rest })
  }
})

test("splitUrlProtocol trims the input, lowercases the protocol and leaves the rest as typed", () => {
  assert.deepEqual(splitUrlProtocol("  https://example.com/a  "), { protocol: "https://", rest: "example.com/a" })
  assert.deepEqual(splitUrlProtocol("HTTP://Example.com"), { protocol: "http://", rest: "Example.com" })
  assert.deepEqual(splitUrlProtocol("WSS://h"), { protocol: "wss://", rest: "h" })
})

test("splitUrlProtocol treats an unknown protocol as part of the address", () => {
  assert.deepEqual(splitUrlProtocol("ftp://h"), { protocol: "https://", rest: "ftp://h" })
  assert.deepEqual(splitUrlProtocol("domain://example.com"), { protocol: "https://", rest: "domain://example.com" })
  assert.deepEqual(splitUrlProtocol("domain://example.com", "tcp://"), { protocol: "tcp://", rest: "domain://example.com" })
})

test("splitUrlProtocol odd cases: bare protocol, doubled protocol, line break", () => {
  assert.deepEqual(splitUrlProtocol("https://"), { protocol: "https://", rest: "" })
  // Only the first protocol is split off.
  assert.deepEqual(splitUrlProtocol("https://https://x"), { protocol: "https://", rest: "https://x" })
  // The pattern does not match across a line break, so the protocol stays in the rest.
  assert.deepEqual(splitUrlProtocol("http://a\nb"), { protocol: "https://", rest: "http://a\nb" })
})

// buildFullUrl

test("buildFullUrl returns an empty string for empty input", () => {
  assert.equal(buildFullUrl("", "https://"), "")
  assert.equal(buildFullUrl("   ", "tcp://"), "")
})

test("buildFullUrl puts the protocol in front of a trimmed address", () => {
  assert.equal(buildFullUrl("example.com", "https://"), "https://example.com")
  assert.equal(buildFullUrl(" example.com ", "http://"), "http://example.com")
  assert.equal(buildFullUrl("h:80", "tcp://"), "tcp://h:80")
})

test("buildFullUrl keeps a known protocol that is already there, whatever protocol was passed", () => {
  assert.equal(buildFullUrl("http://example.com", "https://"), "http://example.com")
  assert.equal(buildFullUrl("ping://h", "tcp://"), "ping://h")
  assert.equal(buildFullUrl("wss://h", "ws://"), "wss://h")
  // The case of the typed protocol is kept.
  assert.equal(buildFullUrl("TCP://h:1", "https://"), "TCP://h:1")
})

test("buildFullUrl odd cases: unknown protocols get a second protocol, inner spaces stay", () => {
  assert.equal(buildFullUrl("ftp://h", "https://"), "https://ftp://h")
  assert.equal(buildFullUrl("a b", "https://"), "https://a b")
})

// parseSocketTarget

test("parseSocketTarget reads host and port from tcp and udp targets", () => {
  assert.deepEqual(parseSocketTarget("tcp://example.com:80"), { hostname: "example.com", port: 80 })
  assert.deepEqual(parseSocketTarget("udp://1.2.3.4:53"), { hostname: "1.2.3.4", port: 53 })
  assert.deepEqual(parseSocketTarget("tcp://example.com:65535"), { hostname: "example.com", port: 65535 })
})

test("parseSocketTarget keeps the brackets around an IPv6 host", () => {
  assert.deepEqual(parseSocketTarget("tcp://[::1]:8080"), { hostname: "[::1]", port: 8080 })
  assert.deepEqual(parseSocketTarget("tcp://[2001:db8::1]:443"), { hostname: "[2001:db8::1]", port: 443 })
})

test("parseSocketTarget returns null without a protocol, a host or a port", () => {
  assert.equal(parseSocketTarget(""), null)
  assert.equal(parseSocketTarget("tcp://example.com"), null)
  assert.equal(parseSocketTarget("example.com:80"), null)
  assert.equal(parseSocketTarget("localhost:5432"), null)
  assert.equal(parseSocketTarget("tcp://:80"), null)
})

test("parseSocketTarget returns null for bad ports", () => {
  assert.equal(parseSocketTarget("tcp://example.com:0"), null)
  assert.equal(parseSocketTarget("tcp://example.com:65536"), null)
  assert.equal(parseSocketTarget("tcp://example.com:abc"), null)
  assert.equal(parseSocketTarget("tcp://example.com:-1"), null)
})

test("parseSocketTarget returns null for a host with a space", () => {
  assert.equal(parseSocketTarget("tcp://exa mple.com:80"), null)
})

test("parseSocketTarget odd cases: path and login are dropped, host case is kept, leading zeros go", () => {
  assert.deepEqual(parseSocketTarget("tcp://EXAMPLE.com:22/path"), { hostname: "EXAMPLE.com", port: 22 })
  assert.deepEqual(parseSocketTarget("tcp://user:pw@h:22"), { hostname: "h", port: 22 })
  assert.deepEqual(parseSocketTarget("tcp://h:080"), { hostname: "h", port: 80 })
})

test("parseSocketTarget odd case: the default port of a web protocol counts as no port", () => {
  assert.equal(parseSocketTarget("https://example.com:443"), null)
  assert.equal(parseSocketTarget("http://example.com:80"), null)
  assert.equal(parseSocketTarget("ws://h:80"), null)
  assert.equal(parseSocketTarget("wss://h:443"), null)
  assert.equal(parseSocketTarget("ftp://h:21"), null)
  assert.deepEqual(parseSocketTarget("https://example.com:8443"), { hostname: "example.com", port: 8443 })
  assert.deepEqual(parseSocketTarget("http://example.com:8080"), { hostname: "example.com", port: 8080 })
  assert.deepEqual(parseSocketTarget("wss://h:9000"), { hostname: "h", port: 9000 })
})

// parseStatusCodes

test("parseStatusCodes returns nothing for empty input", () => {
  assert.deepEqual(parseStatusCodes(""), [])
  assert.deepEqual(parseStatusCodes("   "), [])
  assert.deepEqual(parseStatusCodes(",,"), [])
})

test("parseStatusCodes reads single codes and lists, with or without spaces", () => {
  assert.deepEqual(parseStatusCodes("200"), [200])
  assert.deepEqual(parseStatusCodes("200, 201, 204"), [200, 201, 204])
  assert.deepEqual(parseStatusCodes("200,201,204"), [200, 201, 204])
  assert.deepEqual(parseStatusCodes(",,200,,"), [200])
})

test("parseStatusCodes expands ranges, both ends included", () => {
  const all2xx = parseStatusCodes("200-299")
  assert.equal(all2xx.length, 100)
  assert.equal(all2xx[0], 200)
  assert.equal(all2xx[99], 299)
  assert.deepEqual(parseStatusCodes("200-202, 301-302, 400"), [200, 201, 202, 301, 302, 400])
  assert.deepEqual(parseStatusCodes(" 200 - 202 "), [200, 201, 202])
  assert.deepEqual(parseStatusCodes("100-100"), [100])
})

test("parseStatusCodes sorts the result and drops duplicates", () => {
  assert.deepEqual(parseStatusCodes("204,200,200"), [200, 204])
  assert.deepEqual(parseStatusCodes("400, 200-202, 201"), [200, 201, 202, 400])
})

test("parseStatusCodes only accepts 100 to 599", () => {
  assert.deepEqual(parseStatusCodes("100"), [100])
  assert.deepEqual(parseStatusCodes("599"), [599])
  assert.deepEqual(parseStatusCodes("99"), [])
  assert.deepEqual(parseStatusCodes("600"), [])
  assert.deepEqual(parseStatusCodes("-200"), [])
})

test("parseStatusCodes drops a whole range when one end is out of bounds or the ends are swapped", () => {
  assert.deepEqual(parseStatusCodes("99-101"), [])
  assert.deepEqual(parseStatusCodes("598-600"), [])
  assert.deepEqual(parseStatusCodes("299-200"), [])
})

test("parseStatusCodes drops garbage without an error", () => {
  assert.deepEqual(parseStatusCodes("abc"), [])
  assert.deepEqual(parseStatusCodes("abc200"), [])
  assert.deepEqual(parseStatusCodes("2xx"), [])
  assert.deepEqual(parseStatusCodes("2e2"), [])
  assert.deepEqual(parseStatusCodes("1e3"), [])
  assert.deepEqual(parseStatusCodes("abc, 200"), [200])
})

test("parseStatusCodes odd cases: a part that starts with a number is read up to the first other character", () => {
  assert.deepEqual(parseStatusCodes("200abc"), [200])
  assert.deepEqual(parseStatusCodes("200.5"), [200])
  assert.deepEqual(parseStatusCodes("0200"), [200])
  assert.deepEqual(parseStatusCodes("+200"), [200])
  // Only a comma separates codes: the second code is lost.
  assert.deepEqual(parseStatusCodes("200 201"), [200])
  assert.deepEqual(parseStatusCodes("200;201"), [200])
  // A broken range falls back to its first number.
  assert.deepEqual(parseStatusCodes("200-"), [200])
  assert.deepEqual(parseStatusCodes("200-201-202"), [200])
  assert.deepEqual(parseStatusCodes("200-299x"), [200])
  // A typographic dash (U+2013) is not a range sign.
  assert.deepEqual(parseStatusCodes("200 \u2013 204"), [200])
})

// Run with: node --test src/lib/__tests__/bulk-import.test.ts
import test from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

import { contentLooksLikeCSV, parseCSV, parsePlainText, parseUptimeRobotTemplate, readAddress, TEMPLATE_BY_TYPE, type CheckType } from "../bulk-import.ts"

// The server's own rules, not a copy: bulkAddChecks refuses a row on validateUrl.
// functions/src writes its imports without an extension, which plain node needs.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context)
      throw error
    }
  },
})
const serverRules = "../../../functions/src/config.ts"
const { CONFIG } = await import(serverRules)

/** The server refuses example.com itself, which every template uses. */
const serverSays = (check: { url: string; type?: string }) =>
  CONFIG.validateUrl(check.url.replace(/example\.com/g, "acme-shop.dev"), check.type)

const url = (raw: string, type: CheckType) => {
  const address = readAddress(raw, type)
  return "url" in address ? address.url : null
}
const problem = (raw: string, type: CheckType) => {
  const address = readAddress(raw, type)
  return "problem" in address ? address.problem : ""
}

test("every row of every template we hand out passes the server's rules", () => {
  for (const [type, template] of Object.entries(TEMPLATE_BY_TYPE)) {
    const { checks, leftOut } = parseCSV(template, type as CheckType)
    assert.equal(checks.length, template.trim().split("\n").length - 1, type)
    assert.deepEqual(leftOut, [])
    for (const check of checks) {
      assert.equal(check.type, type)
      assert.deepEqual(serverSays(check), { valid: true }, check.url)
    }
  }
})

test("the URLs tab gives each type its own address form", () => {
  const read = (content: string, type: CheckType) => parsePlainText(content, type).checks
  assert.deepEqual(read("db.example.com:5432\nredis.example.com:6379, Redis", "tcp"), [
    { url: "tcp://db.example.com:5432", type: "tcp", name: "db.example.com" },
    { url: "tcp://redis.example.com:6379", type: "tcp", name: "Redis" },
  ])
  assert.deepEqual(read("ntp.example.com:123\tNTP", "udp"), [{ url: "udp://ntp.example.com:123", type: "udp", name: "NTP" }])
  assert.deepEqual(read("# ours\nserver.example.com\n8.8.8.8, Google DNS", "ping"), [
    { url: "ping://server.example.com", type: "ping", name: "server.example.com" },
    { url: "ping://8.8.8.8", type: "ping", name: "Google DNS" },
  ])
  assert.deepEqual(read("ws.example.com/feed", "websocket"), [
    { url: "wss://ws.example.com/feed", type: "websocket", name: "ws.example.com" },
  ])
})

test("ports: kept, needed for TCP and UDP, dropped for ping", () => {
  // 80 and 443 are the ones a URL parser likes to swallow.
  for (const port of [1, 80, 443, 5432, 65535]) {
    assert.equal(url(`8.8.8.8:${port}`, "tcp"), `tcp://8.8.8.8:${port}`)
    assert.equal(url(`dns.example.com:${port}`, "udp"), `udp://dns.example.com:${port}`)
  }
  assert.match(problem("db.example.com", "tcp"), /port/)
  assert.match(problem("db.example.com:", "udp"), /port/)
  assert.match(problem("db.example.com:0", "tcp"), /port/)
  assert.match(problem("db.example.com:65536", "tcp"), /not a valid address/)
  assert.equal(url("https://db.example.com:8443/path", "tcp"), "tcp://db.example.com:8443")
  assert.equal(url("server.example.com:8080", "ping"), "ping://server.example.com")
  assert.equal(url("https://server.example.com/x", "ping"), "ping://server.example.com")
  assert.equal(url("ws.example.com:8443/feed?a=1", "websocket"), "wss://ws.example.com:8443/feed?a=1")
})

test("IPv6: UDP works, the probes that would report it as down are refused", () => {
  assert.equal(url("[2606:4700::1111]:53", "udp"), "udp://[2606:4700::1111]:53")
  assert.match(problem("2606:4700::1111", "udp"), /port/)
  assert.match(problem("[2606:4700::1111]", "udp"), /port/)
  for (const type of ["tcp", "ping", "websocket"] as const) {
    assert.match(problem("[2606:4700::1111]:443", type), /IPv6/, type)
  }
  assert.match(problem("2606:4700::1111", "ping"), /IPv6/)
  assert.equal(url("https://[2606:4700::1111]/", "website"), "https://[2606:4700::1111]/")
})

test("an address that names its own kind wins over the chosen type", () => {
  assert.deepEqual(readAddress("tcp://db.example.com:5432", "website"), { url: "tcp://db.example.com:5432", type: "tcp" })
  assert.deepEqual(readAddress("PING://server.example.com", "website"), { url: "ping://server.example.com", type: "ping" })
  assert.deepEqual(readAddress("ws://ws.example.com/feed", "rest_endpoint"), { url: "ws://ws.example.com/feed", type: "websocket" })
  assert.deepEqual(readAddress("http://ws.example.com/feed", "websocket"), { url: "ws://ws.example.com/feed", type: "websocket" })
  assert.match(problem("ftp://files.example.com", "website"), /not a web address/)
})

test("hosts the ping probe can't take are refused", () => {
  assert.match(problem("my_server.example.com", "ping"), /can't ping/)
  assert.equal(url("server.example.com.", "ping"), "ping://server.example.com")
  assert.match(problem("not a host", "ping"), /not a valid address/)
})

test("names and half addresses never become a host", () => {
  for (const type of ["ping", "tcp", "udp", "websocket"] as const) {
    assert.match(problem("Router:22", type), /full host name/, type)
  }
  // A URL parser would read this as 1.1.0.1.
  assert.match(problem("1.1.1", "ping"), /not a valid address/)
  assert.match(problem("1.1.1", "websocket"), /not a valid address/)
  assert.match(problem("wss://010.1.1.1/x", "websocket"), /not a valid address/)
  assert.match(problem("wss://me:secret@ws.example.com/feed", "websocket"), /log in/)
  // The name first, by mistake.
  assert.deepEqual(parsePlainText("Router,server.example.com", "ping").checks, [])
})

test("types an export can hold: known ones are read, the rest is left out with a reason", () => {
  const csv = [
    "name,url,type",
    "API,https://api.example.org/health,rest",
    "Mail,example.org,dns",
    "Job,heartbeat://abc123,heartbeat",
    "Expiry,domain://example.org,domain",
    "Model,https://llm.example.org,llm",
    "Odd,1.1.1.1,something",
  ].join("\n")
  const { checks, leftOut } = parseCSV(csv, "ping")
  assert.deepEqual(checks.map((c) => [c.type, c.url]), [
    ["rest_endpoint", "https://api.example.org/health"],
    ["ping", "ping://1.1.1.1"],
  ])
  assert.deepEqual(leftOut.map((row) => row.address), ["example.org", "heartbeat://abc123", "domain://example.org", "https://llm.example.org"])
})

test("semicolons and tabs are read like commas", () => {
  for (const separator of [",", ";", "\t"]) {
    const line = (...cells: string[]) => cells.join(separator)
    const csv = [line("name", "url", "check_frequency"), line("DB", "db.example.org:5432", "5"), line("", "ntp.example.org:123", "")].join("\r\n")
    assert.ok(contentLooksLikeCSV(csv))
    assert.deepEqual(parseCSV(csv, "tcp"), {
      checks: [
        { url: "tcp://db.example.org:5432", type: "tcp", name: "DB", checkFrequency: 5 },
        { url: "tcp://ntp.example.org:123", type: "tcp", name: "ntp.example.org" },
      ],
      leftOut: [],
    })
  }
  assert.ok(!contentLooksLikeCSV("https://example.com, My Site"))
  assert.equal(parseCSV("Site,https://example.org", "website").checks[0].name, "Site")
})

test("http as a type keeps the chosen kind of web check", () => {
  const read = (type: string, chosen: CheckType) =>
    parseCSV(`url,type,redirect_expected_target\nhttps://a.example.org,${type},b.example.org`, chosen).checks[0]
  for (const type of ["http", "https"]) {
    for (const chosen of ["website", "rest_endpoint", "redirect"] as const) assert.equal(read(type, chosen).type, chosen)
    assert.equal(read(type, "ping").type, "website")
  }
  assert.equal(read("http", "redirect").redirectValidation?.expectedTarget, "b.example.org")
})

test("an empty first header cell keeps the columns in place", () => {
  assert.deepEqual(parseCSV("\n\tname\turl\n1\tDB\tdb.example.org:5432\n\tNTP\tntp.example.org:123\n", "tcp").checks, [
    { url: "tcp://db.example.org:5432", type: "tcp", name: "DB" },
    { url: "tcp://ntp.example.org:123", type: "tcp", name: "NTP" },
  ])
})

test("a row with more cells than the header is left out, not shifted", () => {
  const { checks, leftOut } = parseCSV(
    'name;url;expected_status_codes;check_frequency\nA;https://a.example.org;200;301;5\nB;https://b.example.org;"200;301";5;;',
    "website",
  )
  assert.deepEqual(checks.map((c) => [c.name, c.expectedStatusCodes, c.checkFrequency]), [["B", [200, 301], 5]])
  assert.equal(leftOut[0].address, "https://a.example.org")
  assert.match(leftOut[0].reason, /more cells/)
})

test("without a header the reason says so", () => {
  for (const csv of ["https://example.org\nhttps://example.net", "https://curly.example.org"]) {
    const { checks, leftOut } = parseCSV(csv, "website")
    assert.equal(checks.length, 0)
    assert.match(leftOut[0].reason, /must hold the column names/)
  }
})

test("nothing disappears without a word", () => {
  assert.match(parseCSV("name,host,port\nDB,db.example.org,22", "tcp").leftOut[0].reason, /no "url" column/)
  const gap = parseCSV("name,url\nDB,\n,\n", "tcp")
  assert.equal(gap.checks.length, 0)
  assert.deepEqual(gap.leftOut.map((row) => row.address), ["DB"])

  const template = parseUptimeRobotTemplate(
    "Type;URL/IP;Port;Friendly Name\nPort;db.example.org;5432;DB\nPing;my_server.example.org;;Box\n;;;",
    300,
  )
  assert.deepEqual(template?.checks.map((c) => [c.url, c.name]), [["tcp://db.example.org:5432", "DB"]])
  assert.deepEqual(template?.leftOut.map((row) => row.address), ["my_server.example.org"])
  assert.equal(parseUptimeRobotTemplate("name,url\nA,example.org", 300), null)
})

test("a CSV row may name its type, and rows we leave out are told", () => {
  const csv = [
    "name,url,type,check_frequency",
    "Site,example.org,website,5",
    "DB,db.example.org:5432,tcp,5",
    "Box,1.1.1.1,PING,5",
    "Bad,db.example.org,tcp,5",
    ",ntp.example.org:123,udp,",
  ].join("\r\n")
  const { checks, leftOut } = parseCSV(csv, "website")
  assert.deepEqual(checks, [
    { url: "https://example.org", type: "website", name: "Site", checkFrequency: 5 },
    { url: "tcp://db.example.org:5432", type: "tcp", name: "DB", checkFrequency: 5 },
    { url: "ping://1.1.1.1", type: "ping", name: "Box", checkFrequency: 5 },
    { url: "udp://ntp.example.org:123", type: "udp", name: "ntp.example.org" },
  ])
  assert.equal(leftOut.length, 1)
  assert.equal(leftOut[0].address, "db.example.org")
})

test("websites, API checks and redirects are read as before", () => {
  assert.deepEqual(parsePlainText("https://example.com\nexample.org, My Website\nhttp://example.net:8080/a?b=1", "website"), {
    checks: [
      { url: "https://example.com", type: "website", name: "example.com" },
      { url: "https://example.org", type: "website", name: "My Website" },
      { url: "http://example.net:8080/a?b=1", type: "website", name: "example.net" },
    ],
    leftOut: [],
  })
  const [redirect] = parseCSV("url,redirect_expected_target,redirect_match_mode\nold.example.com,new.example.com,exact", "redirect").checks
  assert.deepEqual(redirect, {
    url: "https://old.example.com",
    type: "redirect",
    name: "old.example.com",
    redirectValidation: { expectedTarget: "new.example.com", matchMode: "exact" },
  })
  const api = parseCSV(TEMPLATE_BY_TYPE.rest_endpoint, "rest_endpoint").checks[1]
  assert.equal(api.httpMethod, "POST")
  assert.deepEqual(api.expectedStatusCodes, [201, 200])
  assert.deepEqual(api.requestHeaders, { Authorization: "Bearer TOKEN" })
  assert.ok(contentLooksLikeCSV("name,url\nA,example.com"))
})

test("a scheme written twice is refused, for its host would be \"https\"", () => {
  for (const raw of ["https://https://acme.com", "https://http://acme.com", "https:/acme.com", "https//acme.com"]) {
    assert.ok("problem" in readAddress(raw, "website"), raw)
  }
  assert.deepEqual(readAddress("https://httpbin.org", "website"), { url: "https://httpbin.org", type: "website" })
  assert.deepEqual(parsePlainText("https://https://acme.com\nacme.dk", "website").leftOut.map((row) => row.address), ["https://https://acme.com"])
})

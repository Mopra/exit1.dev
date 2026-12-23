// Run with: node --test src/lib/__tests__/uptimerobot-import.test.ts
// The monitors below are made up, in the documented MonitorDto shape.
import test from "node:test"
import assert from "node:assert/strict"

import {
  addressKey,
  defaultSelection,
  expandStatusCodes,
  importRoom,
  isUptimeRobotTemplate,
  planUptimeRobotImport,
  rowsFromTemplate,
  selectedRequests,
} from "../uptimerobot-import.ts"

let nextId = 800000000
const monitor = (over: Record<string, unknown> = {}) => ({
  id: nextId++,
  type: "HTTP",
  friendlyName: "Shop",
  url: "https://shop.example.com/",
  interval: 300,
  status: "UP",
  timeout: 30,
  httpMethodType: "HEAD",
  successHttpResponseCodes: ["2xx", "3xx"],
  followRedirections: true,
  authType: "NONE",
  customHttpHeaders: {},
  postValueData: null,
  postValueType: null,
  port: null,
  keywordType: null,
  keywordValue: "",
  responseTimeThreshold: 0,
  tags: [],
  config: null,
  ...over,
})
const plan = (monitors: unknown[], minIntervalSeconds = 300, existingUrls: string[] = []) =>
  planUptimeRobotImport(monitors, { minIntervalSeconds, existingUrls })
const one = (over: Record<string, unknown>, min?: number) => plan([monitor(over)], min)[0]

test("a plain website comes over with nothing lost", () => {
  const row = one({})
  assert.equal(row.blocked, undefined)
  assert.deepEqual(row.notes, [])
  assert.equal(row.request?.url, "https://shop.example.com/")
  assert.equal(row.request?.name, "Shop")
  assert.equal(row.request?.type, "website")
  assert.equal(row.request?.httpMethod, "GET")
  assert.equal(row.request?.checkFrequency, 5)
  assert.ok(row.request?.expectedStatusCodes?.includes(301))
  // Down at UptimeRobot must stay down here, though our own default lets 403 pass.
  assert.ok(!row.request?.expectedStatusCodes?.includes(403))
})

test("the interval is lifted to what the plan allows and never below", () => {
  const free = one({ interval: 60 })
  assert.deepEqual([free.theirSeconds, free.seconds, free.request?.checkFrequency], [60, 300, 5])
  assert.equal(one({ interval: 60 }, 60).request?.checkFrequency, 1)
  assert.equal(one({ interval: 30 }, 15).request?.checkFrequency, 0.5)
  assert.equal(one({ interval: 2678400 }).seconds, 86400)
  const unknown = one({ interval: undefined })
  assert.deepEqual([unknown.theirSeconds, unknown.seconds], [null, 300])
})

test("status codes: ranges, single codes and nonsense", () => {
  assert.deepEqual(expandStatusCodes(["200", "404"]), [200, 404])
  assert.ok(expandStatusCodes(["4xx"]).every((c) => c >= 400 && c < 500))
  assert.deepEqual(expandStatusCodes(undefined), expandStatusCodes(["2xx", "3xx"]))
  assert.deepEqual(expandStatusCodes(["zzz", "999"]), expandStatusCodes([]))
})

test("a site that redirects is not reported down because only 200 was accepted", () => {
  const follows = one({ successHttpResponseCodes: ["200"] })
  assert.ok(follows.request?.expectedStatusCodes?.includes(301))
  assert.equal(follows.notes.length, 1)
  const stays = one({ successHttpResponseCodes: ["200"], followRedirections: false })
  assert.deepEqual(stays.request?.expectedStatusCodes, [200])
  assert.deepEqual(stays.notes, [])
})

test("keyword and JSON rules are left out and said, never half copied", () => {
  const keyword = one({ type: "KEYWORD", keywordType: "ALERT_NOT_EXISTS", keywordValue: "Welcome" })
  assert.equal(keyword.request?.type, "website")
  assert.equal(keyword.request?.responseValidation, undefined)
  assert.match(keyword.notes[0], /"Welcome"/)
  const api = one({ type: "API", httpMethodType: "GET", config: { apiAssertions: { logic: "AND", checks: [] } } })
  assert.equal(api.request?.type, "rest_endpoint")
  assert.equal(api.request?.responseValidation, undefined)
  assert.equal(api.notes.length, 1)
})

test("host based types get our address form", () => {
  assert.equal(one({ type: "PING", url: "8.8.8.8" }).request?.url, "ping://8.8.8.8")
  assert.equal(one({ type: "PING", url: "https://server.example.com/x" }).request?.url, "ping://server.example.com")
  assert.equal(one({ type: "PORT", url: "db.example.com", port: 5432 }).request?.url, "tcp://db.example.com:5432")
  assert.equal(one({ type: "UDP", url: "2001:db8::1", port: 53 }).request?.url, "udp://[2001:db8::1]:53")
  // Our TCP and ping probes would report these as down.
  assert.match(one({ type: "PORT", url: "2001:db8::1", port: 22 }).blocked ?? "", /IPv6/)
  assert.match(one({ type: "PING", url: "2001:db8::1" }).blocked ?? "", /IPv6/)
  assert.equal(one({ type: "UDP", url: "ntp.example.com", port: 123 }).request?.url, "udp://ntp.example.com:123")
  assert.ok(one({ type: "PORT", url: "db.example.com", port: null }).blocked)
  assert.ok(one({ type: "PORT", url: "db.example.com", port: 22, portAlertCondition: "OPEN" }).blocked)
  assert.ok(one({ type: "PING", url: null }).blocked)
})

test("types and settings we can't honour are blocked with a reason", () => {
  for (const type of ["DNS", "HEARTBEAT", "VISUAL_COMPARISON", "THIRD_PARTY_SERVICE", "SOMETHING_NEW", undefined]) {
    const row = one({ type })
    assert.ok(row.blocked, String(type))
    assert.equal(row.request, undefined)
  }
  assert.ok(one({ authType: "DIGEST" }).blocked)
  assert.ok(one({ authType: "HTTP_BASIC", httpUsername: "me" }).blocked)
  assert.ok(one({ httpMethodType: "OPTIONS" }).blocked)
  assert.ok(one({ httpMethodType: "POST", postValueType: "KEY_VALUE", postValueData: { a: "1" } }).blocked)
  assert.ok(one({ httpMethodType: "POST", postValueType: "RAW_JSON", postValueData: "a=1" }).blocked)
  assert.ok(one({ url: "ftp://example.com" }).blocked)
})

test("JSON posts, headers and basic login come over", () => {
  const row = one({
    httpMethodType: "POST",
    postValueType: "RAW_JSON",
    postValueData: { ping: true },
    customHttpHeaders: { "X-Site": "a", "X-Number": 7, authorization: "old" },
    authType: "HTTP_BASIC",
    httpUsername: "mé",
    httpPassword: "p",
  })
  assert.equal(row.request?.type, "rest_endpoint")
  assert.equal(row.request?.httpMethod, "POST")
  assert.equal(row.request?.requestBody, '{"ping":true}')
  assert.deepEqual(row.request?.requestHeaders, {
    "X-Site": "a",
    "X-Number": "7",
    Authorization: `Basic ${Buffer.from("mé:p").toString("base64")}`,
  })
  assert.equal(row.notes.length, 2)
  // A GET never carries a leftover body.
  assert.equal(one({ httpMethodType: "GET", postValueData: "x" }).request?.requestBody, undefined)
})

test("one check per address, and the running monitor wins over the paused one", () => {
  const rows = plan(
    [
      monitor({ status: "PAUSED", friendlyName: "Old" }),
      monitor({ friendlyName: "Live", url: "https://SHOP.example.com" }),
      monitor({ friendlyName: "Known", url: "https://known.example.com" }),
      monitor({ type: "PING", url: "shop.example.com" }),
    ],
    300,
    ["https://known.example.com/"],
  )
  assert.deepEqual(rows.map((r) => Boolean(r.request)), [false, true, false, true])
  assert.match(rows[2].blocked ?? "", /already have/)
})

test("addressKey treats the same address as the server does", () => {
  assert.equal(addressKey("https://Example.com:443/a/"), addressKey("https://example.com/a"))
  assert.notEqual(addressKey("http://example.com"), addressKey("https://example.com"))
  assert.notEqual(addressKey("https://example.com/?a=1"), addressKey("https://example.com/?a=2"))
})

test("only what fits is ticked, paused monitors are not", () => {
  const rows = plan([
    monitor({ url: "https://a.example.com", status: "PAUSED" }),
    monitor({ type: "HEARTBEAT", url: null }),
    ...Array.from({ length: 60 }, (_, i) => monitor({ url: `https://s${i}.example.com` })),
  ])
  const room = importRoom(50, 8)
  assert.equal(room, 42)
  const selected = defaultSelection(rows, room)
  assert.equal(selected.size, 42)
  assert.ok(!selected.has(rows[0].key))
  assert.equal(selectedRequests(rows, selected)[0].url, "https://s0.example.com")
  assert.equal(importRoom(50, 60), 0)
  assert.equal(importRoom(1000, 0), 500)
})

test("odd data gives a blocked row or a clean name, never a crash", () => {
  for (const raw of [null, 7, "x", [], {}]) assert.ok(plan([raw])[0].blocked)
  assert.equal(one({ friendlyName: "Two\nlines\u0007" }).request?.name, "https://shop.example.com/")
  assert.equal(one({ friendlyName: "Two\nlines" }).request?.name, "Two lines")
  assert.equal(one({ friendlyName: "x".repeat(300) }).request?.name?.length, 200)
})

test("a setting we can't read blocks the row, it is never taken as the default", () => {
  // Their spec gives these fields no type, so a number or a new name can turn up.
  for (const over of [
    { authType: 1 },
    { authType: "OAUTH" },
    { httpMethodType: 2 },
    { type: "PORT", url: "db.example.com", port: 22, portAlertCondition: 1 },
    { type: "PORT", url: "db.example.com", port: 22, portAlertCondition: "SLOW" },
    { successHttpResponseCodes: ["200", "success"] },
    { successHttpResponseCodes: "200" },
    { customHttpHeaders: "X-Token: a" },
    { customHttpHeaders: { "X-Token": { value: "a" } } },
    { httpMethodType: "POST", postValueType: "KEY_VALUE", postValueData: 5 },
  ]) {
    const row = one(over)
    assert.ok(row.blocked, JSON.stringify(over))
    assert.equal(row.request, undefined)
  }
  // Left out is their documented default, and that is fine.
  for (const over of [
    { authType: null, httpMethodType: null, successHttpResponseCodes: null, customHttpHeaders: null },
    { customHttpHeaders: [] },
    { type: "PORT", url: "db.example.com", port: 22, portAlertCondition: null },
    { successHttpResponseCodes: [200] },
  ]) assert.equal(one(over).blocked, undefined, JSON.stringify(over))
  assert.equal(one({ httpMethodType: "POST", postValueType: "RAW_JSON", postValueData: 5 }).request?.requestBody, "5")
})

test("a monitor with an unknown status is not ticked, and gives way to a running one", () => {
  for (const status of [0, "ARCHIVED", undefined]) {
    const rows = plan([monitor({ status }), monitor({ status, url: "https://other.example.com" }), monitor({ status: "DOWN" })])
    assert.deepEqual(rows.map((r) => Boolean(r.request)), [false, true, true])
    assert.match(rows[1].notes[0], /did not say/)
    assert.deepEqual([...defaultSelection(rows, 10)], [rows[2].key])
  }
})

test("their Bulk Upload template: seconds stay seconds, and every type gets its address", () => {
  const columns = ["type", "url_ip", "interval", "friendly_name", "keyword_type", "keyword_value", "port", "tags"]
  assert.ok(isUptimeRobotTemplate(columns))
  assert.ok(!isUptimeRobotTemplate(["name", "url", "interval"]))
  const rows = rowsFromTemplate(columns, [
    ["HTTP", "https://a.example.com", "600", "Site A", "", "", "", "x;y"],
    ["", "b.example.com", "", "", "", "", "", ""],
    ["Ping", "8.8.8.8", "60", "DNS", "", "", "", ""],
    ["Port", "db.example.com", "300", "Database", "", "", "5432", ""],
    ["Keyword", "https://k.example.com", "300", "Shop", "exists", "Buy", "", "\r"],
    ["Port", "db.example.com", "300", "No port", "", "", "", ""],
    [""],
  ], 300)
  assert.equal(rows.length, 6)
  assert.match(rows[5].blocked ?? "", /port/)
  assert.deepEqual(rows.flatMap((r) => r.request ?? []).map((r) => [r.type, r.url, r.checkFrequency, r.name]), [
    ["website", "https://a.example.com", 10, "Site A"],
    ["website", "https://b.example.com", 5, "https://b.example.com"],
    ["ping", "ping://8.8.8.8", 5, "DNS"],
    ["tcp", "tcp://db.example.com:5432", 5, "Database"],
    ["website", "https://k.example.com", 5, "Shop"],
  ])
})

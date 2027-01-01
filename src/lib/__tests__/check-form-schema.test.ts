// Run with: node --test src/lib/__tests__/check-form-schema.test.ts
//
// These tests pin what the check form accepts today, including the odd cases.
// The schema has no rule that depends on the check type: the type specific
// checks (URL, port, slug) live in the form's submit handler, not here.
import test from "node:test"
import assert from "node:assert/strict"

import {
  EMPTY_JSON_ASSERTION,
  JSON_PATH_OPERATORS,
  JSON_PATH_OPERATOR_LABELS,
  NUMERIC_JSON_PATH_OPERATORS,
  asksBodyOfHead,
  formSchema,
  isNumericText,
  splitCommaList,
  toFormJsonAssertions,
  toResponseValidation,
} from "../check-form-schema.ts"
import type { CheckFormData } from "../check-form-schema.ts"
import type { ResponseValidation } from "../../types.ts"

const BASE = { name: "My check", url: "example.com", type: "website", checkFrequency: 300 }

const accepts = (extra: Record<string, unknown>) => formSchema.safeParse({ ...BASE, ...extra }).success

// The paths of the fields the schema complains about, for example "jsonAssertions.0.expectedValue".
const issuePaths = (extra: Record<string, unknown>): string[] => {
  const result = formSchema.safeParse({ ...BASE, ...extra })
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."))
}

const issueMessages = (extra: Record<string, unknown>): string[] => {
  const result = formSchema.safeParse({ ...BASE, ...extra })
  return result.success ? [] : result.error.issues.map((issue) => issue.message)
}

const formData = (extra: Record<string, unknown>): CheckFormData => formSchema.parse({ ...BASE, ...extra })

// Constants

test("there are eight JSON path operators, each with a label", () => {
  assert.deepEqual([...JSON_PATH_OPERATORS], [
    "equals",
    "not_equals",
    "contains",
    "exists",
    "greater_than",
    "greater_or_equal",
    "less_than",
    "less_or_equal",
  ])
  assert.deepEqual(JSON_PATH_OPERATOR_LABELS, {
    equals: "equals",
    not_equals: "not equals",
    contains: "contains",
    exists: "exists",
    greater_than: ">",
    greater_or_equal: ">=",
    less_than: "<",
    less_or_equal: "<=",
  })
})

test("the four comparison operators are the numeric ones", () => {
  assert.deepEqual([...NUMERIC_JSON_PATH_OPERATORS].sort(), [
    "greater_or_equal",
    "greater_than",
    "less_or_equal",
    "less_than",
  ])
})

test("the empty assertion row is an empty path that equals an empty text", () => {
  assert.deepEqual(EMPTY_JSON_ASSERTION, { path: "", operator: "equals", expectedValue: "" })
})

// isNumericText

test("isNumericText accepts numbers with spaces around them", () => {
  for (const value of ["5", " 5 ", "-1.5", "0"]) assert.equal(isNumericText(value), true, value)
})

test("isNumericText rejects empty text, words, units, a decimal comma and the infinite values", () => {
  for (const value of ["", " ", "abc", "5px", "1,5", "Infinity", "NaN"]) assert.equal(isNumericText(value), false, value)
})

test("isNumericText odd cases: exponent and hex notation count as numbers", () => {
  assert.equal(isNumericText("1e3"), true)
  assert.equal(isNumericText("0x10"), true)
})

// formSchema: the four required fields

test("the four required fields alone are enough, and nothing is filled in for the rest", () => {
  const result = formSchema.safeParse(BASE)
  assert.equal(result.success, true)
  assert.deepEqual(result.data, BASE)
})

test("a missing required field is rejected", () => {
  assert.deepEqual(issuePaths({ name: undefined }), ["name"])
  assert.deepEqual(issuePaths({ url: undefined }), ["url"])
  assert.deepEqual(issuePaths({ type: undefined }), ["type"])
  assert.deepEqual(issuePaths({ checkFrequency: undefined }), ["checkFrequency"])
})

test("an empty name is rejected with the form's own message", () => {
  assert.deepEqual(issueMessages({ name: "" }), ["Display name is required"])
})

test("odd case: a name of only spaces is accepted", () => {
  assert.equal(accepts({ name: " " }), true)
})

test("the URL may be empty: the schema does not look at it", () => {
  assert.equal(accepts({ url: "" }), true)
  assert.equal(accepts({ url: "not a url at all" }), true)
})

test("unknown fields are dropped, not rejected", () => {
  const result = formSchema.safeParse({ ...BASE, somethingElse: 1 })
  assert.equal(result.success, true)
  assert.deepEqual(result.data, BASE)
})

// formSchema: each check type

test("a website check with its usual fields is accepted", () => {
  assert.equal(accepts({
    type: "website",
    httpMethod: "GET",
    expectedStatusCodes: "200-299",
    containsText: "Welcome",
    containsTextMode: "all",
    notContainsText: "Error",
    responseTimeLimit: 5000,
    cacheControlNoCache: true,
    ignoreSslErrors: false,
    maxRedirects: 0,
  }), true)
})

test("an API check with headers, body and JSON assertions is accepted", () => {
  assert.equal(accepts({
    type: "rest_endpoint",
    httpMethod: "POST",
    expectedStatusCodes: "200, 201",
    requestHeaders: "Authorization: Bearer x",
    requestBody: "{\"a\":1}",
    jsonAssertions: [
      { path: "$.status", operator: "equals", expectedValue: "ok" },
      { path: "$.count", operator: "greater_than", expectedValue: "0" },
    ],
    jsonAssertionsMode: "any",
  }), true)
})

test("an LLM check is accepted", () => {
  assert.equal(accepts({ type: "llm", httpMethod: "POST", requestBody: "{}", expectedStatusCodes: "200" }), true)
})

test("a redirect check is accepted, with either match mode and 0 to 10 redirects", () => {
  assert.equal(accepts({ type: "redirect", redirectExpectedTarget: "example.org", redirectMatchMode: "contains", maxRedirects: 10 }), true)
  assert.equal(accepts({ type: "redirect", redirectExpectedTarget: "https://example.org/", redirectMatchMode: "exact", maxRedirects: 0 }), true)
  assert.deepEqual(issuePaths({ type: "redirect", redirectMatchMode: "regex" }), ["redirectMatchMode"])
})

test("TCP and UDP checks are accepted, the port is not checked here", () => {
  assert.equal(accepts({ type: "tcp", url: "example.com:5432" }), true)
  assert.equal(accepts({ type: "udp", url: "example.com:53" }), true)
  assert.equal(accepts({ type: "tcp", url: "example.com" }), true)
  assert.equal(accepts({ type: "udp", url: "example.com:99999" }), true)
})

test("a ping check is accepted with 1 to 5 packets", () => {
  assert.equal(accepts({ type: "ping", url: "1.1.1.1", pingPackets: 1 }), true)
  assert.equal(accepts({ type: "ping", url: "1.1.1.1", pingPackets: 5 }), true)
  assert.deepEqual(issuePaths({ type: "ping", pingPackets: 0 }), ["pingPackets"])
  assert.deepEqual(issuePaths({ type: "ping", pingPackets: 6 }), ["pingPackets"])
})

test("a WebSocket check is accepted", () => {
  assert.equal(accepts({ type: "websocket", url: "example.com/socket" }), true)
})

test("a DNS check is accepted with the seven record types, and with none", () => {
  assert.equal(accepts({ type: "dns", dnsRecordTypes: ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SOA"] }), true)
  assert.equal(accepts({ type: "dns", dnsRecordTypes: [] }), true)
  assert.deepEqual(issuePaths({ type: "dns", dnsRecordTypes: ["A", "PTR"] }), ["dnsRecordTypes.1"])
})

test("a heartbeat check is accepted with an empty URL", () => {
  assert.equal(accepts({ type: "heartbeat", url: "" }), true)
})

test("a domain check is accepted", () => {
  assert.equal(accepts({ type: "domain", url: "example.com" }), true)
})

test("a type the form does not offer is rejected", () => {
  for (const type of ["api", "rest", "http", "", "Website"]) {
    assert.deepEqual(issuePaths({ type }), ["type"], type)
  }
})

test("the schema does not tie fields to a type: a ping check may carry HTTP fields", () => {
  assert.equal(accepts({ type: "ping", httpMethod: "POST", expectedStatusCodes: "200", dnsRecordTypes: ["MX"] }), true)
})

// formSchema: numeric fields at their edges

test("the interval is a number of at least 15 seconds, with no upper limit", () => {
  assert.equal(accepts({ checkFrequency: 15 }), true)
  assert.equal(accepts({ checkFrequency: 1_000_000_000 }), true)
  assert.deepEqual(issuePaths({ checkFrequency: 14 }), ["checkFrequency"])
  assert.deepEqual(issuePaths({ checkFrequency: 14.99 }), ["checkFrequency"])
  assert.deepEqual(issuePaths({ checkFrequency: "300" }), ["checkFrequency"])
  assert.deepEqual(issuePaths({ checkFrequency: Number.NaN }), ["checkFrequency"])
  assert.deepEqual(issuePaths({ checkFrequency: Number.POSITIVE_INFINITY }), ["checkFrequency"])
})

test("odd case: the interval may be a fraction and need not be one of the offered steps", () => {
  assert.equal(accepts({ checkFrequency: 15.5 }), true)
  assert.equal(accepts({ checkFrequency: 301 }), true)
})

test("down confirmation attempts are 1 to 99, or an empty field", () => {
  assert.equal(accepts({ downConfirmationAttempts: 1 }), true)
  assert.equal(accepts({ downConfirmationAttempts: 99 }), true)
  assert.equal(accepts({ downConfirmationAttempts: "" }), true)
  assert.equal(accepts({ downConfirmationAttempts: undefined }), true)
  assert.deepEqual(issuePaths({ downConfirmationAttempts: 0 }), ["downConfirmationAttempts"])
  assert.deepEqual(issuePaths({ downConfirmationAttempts: 100 }), ["downConfirmationAttempts"])
  assert.deepEqual(issuePaths({ downConfirmationAttempts: "4" }), ["downConfirmationAttempts"])
  assert.deepEqual(issuePaths({ downConfirmationAttempts: null }), ["downConfirmationAttempts"])
})

test("the response time limit is 1 to 30000, or an empty field", () => {
  assert.equal(accepts({ responseTimeLimit: 1 }), true)
  assert.equal(accepts({ responseTimeLimit: 30000 }), true)
  assert.equal(accepts({ responseTimeLimit: "" }), true)
  assert.equal(accepts({ responseTimeLimit: undefined }), true)
  assert.deepEqual(issuePaths({ responseTimeLimit: 0 }), ["responseTimeLimit"])
  assert.deepEqual(issuePaths({ responseTimeLimit: 30001 }), ["responseTimeLimit"])
  assert.deepEqual(issuePaths({ responseTimeLimit: "500" }), ["responseTimeLimit"])
  assert.deepEqual(issuePaths({ responseTimeLimit: null }), ["responseTimeLimit"])
})

test("max redirects are 0 to 10, or an empty field", () => {
  assert.equal(accepts({ maxRedirects: 0 }), true)
  assert.equal(accepts({ maxRedirects: 10 }), true)
  assert.equal(accepts({ maxRedirects: "" }), true)
  assert.deepEqual(issuePaths({ maxRedirects: -1 }), ["maxRedirects"])
  assert.deepEqual(issuePaths({ maxRedirects: 11 }), ["maxRedirects"])
})

test("ping packets may be an empty field", () => {
  assert.equal(accepts({ pingPackets: "" }), true)
})

test("odd case: the ranged number fields accept fractions", () => {
  assert.equal(accepts({ downConfirmationAttempts: 1.5 }), true)
  assert.equal(accepts({ maxRedirects: 2.5 }), true)
  assert.equal(accepts({ pingPackets: 2.5 }), true)
  assert.equal(accepts({ responseTimeLimit: 1.5 }), true)
})

test("severity is exactly 1, 2, 3, 4 or 5", () => {
  for (const severity of [1, 2, 3, 4, 5]) assert.equal(accepts({ severity }), true, String(severity))
  for (const severity of [0, 6, 3.5, "3", null]) {
    assert.deepEqual(issuePaths({ severity }), ["severity"], String(severity))
  }
})

// formSchema: choice fields

test("the HTTP method is one of six, in capitals", () => {
  for (const httpMethod of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    assert.equal(accepts({ httpMethod }), true, httpMethod)
  }
  assert.deepEqual(issuePaths({ httpMethod: "get" }), ["httpMethod"])
  assert.deepEqual(issuePaths({ httpMethod: "OPTIONS" }), ["httpMethod"])
})

test("the region is one of the two VPS regions, the old cloud regions are rejected", () => {
  assert.equal(accepts({ checkRegionOverride: "vps-eu-1" }), true)
  assert.equal(accepts({ checkRegionOverride: "vps-us-1" }), true)
  assert.deepEqual(issuePaths({ checkRegionOverride: "us-central1" }), ["checkRegionOverride"])
})

test("the match modes are all or any", () => {
  assert.equal(accepts({ containsTextMode: "any", jsonAssertionsMode: "all" }), true)
  assert.deepEqual(issuePaths({ containsTextMode: "none" }), ["containsTextMode"])
  assert.deepEqual(issuePaths({ jsonAssertionsMode: "none" }), ["jsonAssertionsMode"])
})

test("the time zone and the public slug are free text", () => {
  assert.equal(accepts({ timezone: "_utc", public: true, publicSlug: "Not A Slug!" }), true)
  assert.equal(accepts({ timezone: "Mars/Olympus" }), true)
})

// formSchema: JSON assertions

test("an empty assertion row is accepted", () => {
  assert.equal(accepts({ jsonAssertions: [EMPTY_JSON_ASSERTION] }), true)
})

test("a numeric operator needs a number, and says so on the value field", () => {
  const row = (operator: string, expectedValue: string) => ({ jsonAssertions: [{ path: "$.a", operator, expectedValue }] })
  assert.equal(accepts(row("greater_than", " 5.5 ")), true)
  assert.equal(accepts(row("less_or_equal", "-1")), true)
  assert.deepEqual(issuePaths(row("greater_than", "abc")), ["jsonAssertions.0.expectedValue"])
  assert.deepEqual(issueMessages(row("greater_than", "abc")), ["Enter a number"])
  assert.deepEqual(issuePaths(row("greater_or_equal", "")), ["jsonAssertions.0.expectedValue"])
  assert.deepEqual(issuePaths(row("less_than", "5px")), ["jsonAssertions.0.expectedValue"])
  assert.deepEqual(issuePaths(row("less_or_equal", "")), ["jsonAssertions.0.expectedValue"])
})

test("the other operators take any text", () => {
  for (const operator of ["equals", "not_equals", "contains", "exists"]) {
    assert.equal(accepts({ jsonAssertions: [{ path: "$.a", operator, expectedValue: "abc" }] }), true, operator)
    assert.equal(accepts({ jsonAssertions: [{ path: "$.a", operator, expectedValue: "" }] }), true, operator)
  }
})

test("a row without a path is never checked for a number", () => {
  assert.equal(accepts({ jsonAssertions: [{ path: "  ", operator: "greater_than", expectedValue: "abc" }] }), true)
})

test("the error points at the row that is wrong", () => {
  assert.deepEqual(issuePaths({
    jsonAssertions: [
      { path: "$.a", operator: "equals", expectedValue: "1" },
      { path: "$.b", operator: "less_than", expectedValue: "x" },
    ],
  }), ["jsonAssertions.1.expectedValue"])
})

test("an unknown operator and a row without a value field are rejected", () => {
  assert.deepEqual(issuePaths({ jsonAssertions: [{ path: "$.a", operator: "matches", expectedValue: "x" }] }), ["jsonAssertions.0.operator"])
  assert.deepEqual(issuePaths({ jsonAssertions: [{ path: "$.a", operator: "exists" }] }), ["jsonAssertions.0.expectedValue"])
})

test("at most 20 assertion rows", () => {
  const rows = (count: number) => ({ jsonAssertions: Array.from({ length: count }, () => ({ ...EMPTY_JSON_ASSERTION })) })
  assert.equal(accepts(rows(20)), true)
  assert.deepEqual(issuePaths(rows(21)), ["jsonAssertions"])
})

// splitCommaList

test("splitCommaList trims the parts and drops the empty ones", () => {
  assert.deepEqual(splitCommaList(undefined), [])
  assert.deepEqual(splitCommaList(""), [])
  assert.deepEqual(splitCommaList(","), [])
  assert.deepEqual(splitCommaList("a"), ["a"])
  assert.deepEqual(splitCommaList(" a , b ,, c "), ["a", "b", "c"])
})

test("splitCommaList keeps duplicates", () => {
  assert.deepEqual(splitCommaList("a,a"), ["a", "a"])
})

// toFormJsonAssertions

test("no stored validation gives the one empty row, the shared object itself", () => {
  assert.deepEqual(toFormJsonAssertions(undefined), [{ path: "", operator: "equals", expectedValue: "" }])
  assert.deepEqual(toFormJsonAssertions({}), [{ path: "", operator: "equals", expectedValue: "" }])
  assert.equal(toFormJsonAssertions(undefined)[0], EMPTY_JSON_ASSERTION)
})

test("the legacy single assertion becomes one row, and a missing operator means equals", () => {
  assert.deepEqual(toFormJsonAssertions({ jsonPath: "$.a" }), [{ path: "$.a", operator: "equals", expectedValue: "" }])
  assert.deepEqual(
    toFormJsonAssertions({ jsonPath: "$.a", jsonPathOperator: "greater_than", expectedValue: 5 }),
    [{ path: "$.a", operator: "greater_than", expectedValue: "5" }],
  )
})

test("stored values that are not text are shown as JSON, null and missing as empty", () => {
  const shown = (expectedValue: unknown) => toFormJsonAssertions({ jsonPath: "$.a", expectedValue })[0].expectedValue
  assert.equal(shown("text"), "text")
  assert.equal(shown(5), "5")
  assert.equal(shown(true), "true")
  assert.equal(shown({ x: 1 }), "{\"x\":1}")
  assert.equal(shown([1, 2]), "[1,2]")
  assert.equal(shown(null), "")
  assert.equal(shown(undefined), "")
})

test("the assertion list wins over the legacy single assertion", () => {
  assert.deepEqual(
    toFormJsonAssertions({
      jsonPath: "$.legacy",
      jsonAssertions: [{ path: "$.x" }, { path: "$.y", operator: "exists" }],
    }),
    [
      { path: "$.x", operator: "equals", expectedValue: "" },
      { path: "$.y", operator: "exists", expectedValue: "" },
    ],
  )
})

test("an empty assertion list falls back to the legacy single assertion", () => {
  assert.deepEqual(
    toFormJsonAssertions({ jsonAssertions: [], jsonPath: "$.l", expectedValue: "v" }),
    [{ path: "$.l", operator: "equals", expectedValue: "v" }],
  )
})

// toResponseValidation

test("an empty form stores an empty validation", () => {
  assert.deepEqual(toResponseValidation(formData({})), {})
  assert.deepEqual(toResponseValidation(formData({ containsText: "", notContainsText: " , ", jsonAssertions: [EMPTY_JSON_ASSERTION] })), {})
})

test("contains text is split on commas, and the any mode is only stored for two or more texts", () => {
  assert.deepEqual(toResponseValidation(formData({ containsText: " a , b ", containsTextMode: "any" })), { containsText: ["a", "b"], containsTextMode: "any" })
  assert.deepEqual(toResponseValidation(formData({ containsText: "a", containsTextMode: "any" })), { containsText: ["a"] })
  assert.deepEqual(toResponseValidation(formData({ containsText: "a,b", containsTextMode: "all" })), { containsText: ["a", "b"] })
  assert.deepEqual(toResponseValidation(formData({ containsText: "a,b" })), { containsText: ["a", "b"] })
})

test("not contains text is split on commas and never gets a mode", () => {
  assert.deepEqual(toResponseValidation(formData({ notContainsText: "x, y", containsTextMode: "any" })), { notContainsText: ["x", "y"] })
})

test("one assertion is stored in the legacy single fields, with the path trimmed and the value as typed", () => {
  assert.deepEqual(
    toResponseValidation(formData({ jsonAssertions: [{ path: " $.a ", operator: "equals", expectedValue: " v " }], jsonAssertionsMode: "any" })),
    { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: " v " },
  )
  assert.deepEqual(
    toResponseValidation(formData({ jsonAssertions: [{ path: "$.a", operator: "equals", expectedValue: "" }] })),
    { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: "" },
  )
})

test("exists stores no value, numeric operators store a real number", () => {
  assert.deepEqual(
    toResponseValidation(formData({ jsonAssertions: [{ path: "$.a", operator: "exists", expectedValue: "ignored" }] })),
    { jsonPath: "$.a", jsonPathOperator: "exists" },
  )
  assert.deepEqual(
    toResponseValidation(formData({ jsonAssertions: [{ path: "$.a", operator: "greater_than", expectedValue: " 5.5 " }] })),
    { jsonPath: "$.a", jsonPathOperator: "greater_than", expectedValue: 5.5 },
  )
})

test("two or more assertions go to the list, rows without a path are dropped, the mode defaults to all", () => {
  assert.deepEqual(
    toResponseValidation(formData({
      jsonAssertions: [
        { path: "$.a", operator: "equals", expectedValue: "1" },
        { path: "", operator: "equals", expectedValue: "" },
        { path: "$.b", operator: "exists", expectedValue: "" },
      ],
    })),
    {
      jsonAssertions: [
        { path: "$.a", operator: "equals", expectedValue: "1" },
        { path: "$.b", operator: "exists" },
      ],
      jsonAssertionsMode: "all",
    },
  )
  assert.deepEqual(
    toResponseValidation(formData({
      jsonAssertions: [
        { path: "$.a", operator: "equals", expectedValue: "1" },
        { path: "$.b", operator: "less_or_equal", expectedValue: "2" },
      ],
      jsonAssertionsMode: "any",
    })),
    {
      jsonAssertions: [
        { path: "$.a", operator: "equals", expectedValue: "1" },
        { path: "$.b", operator: "less_or_equal", expectedValue: 2 },
      ],
      jsonAssertionsMode: "any",
    },
  )
})

test("odd case: without the schema in front, a numeric operator with text stores NaN", () => {
  const data = { ...formData({}), jsonAssertions: [{ path: "$.a", operator: "less_than" as const, expectedValue: "abc" }] }
  const stored = toResponseValidation(data)
  assert.equal(stored.jsonPath, "$.a")
  assert.equal(Number.isNaN(stored.expectedValue), true)
})

// Round trip

test("stored validation survives the trip into the form and back", () => {
  const roundTrip = (stored: ResponseValidation): ResponseValidation =>
    toResponseValidation(formData({
      jsonAssertions: toFormJsonAssertions(stored),
      jsonAssertionsMode: stored.jsonAssertionsMode ?? "all",
    }))

  const single: ResponseValidation = { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: "ok" }
  assert.deepEqual(roundTrip(single), single)

  const numeric: ResponseValidation = { jsonPath: "$.n", jsonPathOperator: "greater_or_equal", expectedValue: 10 }
  assert.deepEqual(roundTrip(numeric), numeric)

  const exists: ResponseValidation = { jsonPath: "$.a", jsonPathOperator: "exists" }
  assert.deepEqual(roundTrip(exists), exists)

  const list: ResponseValidation = {
    jsonAssertions: [
      { path: "$.a", operator: "contains", expectedValue: "x" },
      { path: "$.b", operator: "less_than", expectedValue: 3 },
      { path: "$.c", operator: "exists" },
    ],
    jsonAssertionsMode: "any",
  }
  assert.deepEqual(roundTrip(list), list)

  assert.deepEqual(roundTrip({}), {})
})

test("odd cases in the round trip: a missing operator becomes equals, values that are not text come back as text", () => {
  const roundTrip = (stored: ResponseValidation): ResponseValidation =>
    toResponseValidation(formData({ jsonAssertions: toFormJsonAssertions(stored) }))

  assert.deepEqual(roundTrip({ jsonPath: "$.a" }), { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: "" })
  assert.deepEqual(roundTrip({ jsonPath: "$.a", expectedValue: 5 }), { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: "5" })
  assert.deepEqual(roundTrip({ jsonPath: "$.a", expectedValue: true }), { jsonPath: "$.a", jsonPathOperator: "equals", expectedValue: "true" })
  // A stored list of one is written back to the legacy single fields.
  assert.deepEqual(
    roundTrip({ jsonAssertions: [{ path: "$.x", operator: "contains", expectedValue: "ab" }], jsonAssertionsMode: "any" }),
    { jsonPath: "$.x", jsonPathOperator: "contains", expectedValue: "ab" },
  )
})

test("HEAD together with a text or JSON rule is spotted", () => {
  const rules = (extra: Partial<CheckFormData>) => toResponseValidation({ ...BASE, ...extra } as CheckFormData)
  assert.equal(asksBodyOfHead("HEAD", rules({ containsText: "ok" })), true)
  assert.equal(asksBodyOfHead("HEAD", rules({ notContainsText: "error" })), true)
  assert.equal(asksBodyOfHead("HEAD", rules({ jsonAssertions: [{ path: "$.a", operator: "exists", expectedValue: "" }] })), true)
  assert.equal(asksBodyOfHead("HEAD", rules({})), false)
  assert.equal(asksBodyOfHead("HEAD", undefined), false)
  assert.equal(asksBodyOfHead("GET", rules({ containsText: "ok" })), false)
})
